// Маршруты: файлы и вложения
import { int, value, fail, db, customTables, can, uploadDir, event, entityEvent, viewableImage } from '../core.js';
import express from 'express';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ImageBusyError, makePreview, previewName } from '../image-clean.js';
import { cleanUpload, insertAttachment, storeUpload, uploadName, UploadError } from '../upload-store.js';
import { need, signedIn } from '../access/route-access.js';
import { dealScopeSql, entityListSql, seeRecord, visibilityOf } from '../access/policy.js';
import { present, presentAllWith, searchNameSql, searchNothing, searchTermsFor } from '../access/present.js';

// запись, к которой привязан файл, видна сотруднику: живая и в пределах видимости роли (сделка, контакт, компания)
const FILE_OWNERS = new Set(['deal', 'contact', 'company']);
const visible = (req, type, id) => FILE_OWNERS.has(type) && seeRecord(req, type, id);
// вложение для просмотра и скачивания: запись видна и роль видит файлы; иначе — как несуществующее
// часть строки для LIKE: «%» и «_» в запросе — сами знаки, а не «что угодно»
const likePart = text => `%${text.replace(/[\\%_]/g, char => '\\' + char)}%`;
const shownFile = (req, file) =>
  !!file && visible(req, file.entity_type, file.entity_id) && present(req, 'attachment', file) !== null;
export default function registerFilesRoutes(app) {
  app.get('/api/files', need('section.files', 'see.files'), (req, res) => {
    const page = Math.max(1, int(req.query.page) || 1),
      size = [25, 50, 100].includes(Number(req.query.page_size)) ? Number(req.query.page_size) : 50,
      asked = value(req.query.q, 100),
      // название записи может быть телефоном (контакт без имени): слова с цифрами и почты из запроса выброшены
      terms = searchTermsFor(visibilityOf(req), asked),
      q = terms.toLowerCase();
    const kind = value(req.query.kind, 20) || 'all';
    if (searchNothing(asked, terms)) return res.json({ items: [], total: 0, page, page_size: size, pages: 1 });
    if (!['all', 'deal', 'contact', 'company'].includes(kind)) return fail(res, 400, 'Неизвестный тип файла');
    // файл виден, когда видна его запись (сделка, контакт, компания) — условия политики, параметры у них общие
    const deal = dealScopeSql(req, 'd'),
      contact = entityListSql(req, 'contact', 'c'),
      company = entityListSql(req, 'company', 'co');
    const from = `FROM attachments a LEFT JOIN users u ON u.id=a.user_id LEFT JOIN deals d ON a.entity_type='deal' AND d.id=a.entity_id LEFT JOIN contacts c ON a.entity_type='contact' AND c.id=a.entity_id LEFT JOIN companies co ON a.entity_type='company' AND co.id=a.entity_id WHERE ((a.entity_type='deal' AND d.deleted_at IS NULL AND d.id IS NOT NULL AND ${deal.sql}) OR (a.entity_type='contact' AND c.deleted_at IS NULL AND c.id IS NOT NULL AND ${contact.sql}) OR (a.entity_type='company' AND co.deleted_at IS NULL AND co.id IS NOT NULL AND ${company.sql})) AND (@kind='all' OR a.entity_type=@kind) AND (lower(a.filename) LIKE @q ESCAPE '\\' OR lower(COALESCE(d.name,${searchNameSql(req, 'c.name')},${searchNameSql(req, 'co.name')},'')) LIKE @q ESCAPE '\\')`;
    const params = { ...deal.params, ...contact.params, ...company.params, kind, q: likePart(q) },
      total = db.prepare(`SELECT COUNT(*) n ${from}`).get(params).n;
    const items = db
      .prepare(
        `SELECT a.id,a.filename,a.mime_type,a.byte_size,a.created_at,a.entity_type,a.entity_id,u.name author,COALESCE(d.name,c.name,co.name) entity_name ${from} ORDER BY a.id DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...params, limit: size, offset: (page - 1) * size });
    // название записи — по видимости роли (контакт без имени назван телефоном)
    res.json({
      items: presentAllWith(visibilityOf(req), 'attachment', items),
      total,
      page,
      page_size: size,
      pages: Math.max(1, Math.ceil(total / size)),
    });
  });
  app.get('/api/file-targets', need('section.files', 'see.files'), (req, res) => {
    const kind = value(req.query.kind, 20),
      asked = value(req.query.q, 100),
      terms = searchTermsFor(visibilityOf(req), asked),
      q = terms.toLowerCase();
    if (!['deal', 'contact', 'company'].includes(kind)) return fail(res, 400, 'Неизвестный тип записи');
    if (searchNothing(asked, terms)) return res.json([]);
    const table = customTables[kind];
    // к чему прикрепить файл — только видимые записи
    const scope = kind === 'deal' ? dealScopeSql(req, 'e') : entityListSql(req, kind, 'e');
    const rows = db
      .prepare(
        `SELECT e.id,e.name FROM ${table} e WHERE e.deleted_at IS NULL AND ${scope.sql} AND lower(${kind === 'deal' ? 'e.name' : searchNameSql(req, 'e.name')}) LIKE @q ESCAPE '\\' ORDER BY e.id DESC LIMIT 30`,
      )
      .all({ ...scope.params, q: likePart(q) });
    res.json(presentAllWith(visibilityOf(req), kind, rows));
  });
  app.post(
    '/api/attachments/:entity_type/:entity_id',
    need('files.upload'),
    express.raw({ type: 'application/octet-stream', limit: '15mb' }),
    async (req, res) => {
      const type = req.params.entity_type,
        entityId = int(req.params.entity_id);
      // невидимая запись — как несуществующая; право править запись — после видимости
      if (!customTables[type] || !visible(req, type, entityId)) return fail(res, 404, 'Запись не найдена');
      if (!can(req, type === 'deal' ? 'deals.edit' : 'contacts.edit'))
        return fail(res, 403, 'Нет прав на это действие');
      if (!Buffer.isBuffer(req.body) || !req.body.length) return fail(res, 400, 'Выберите непустой файл');
      const filename = uploadName(req.get('x-file-name'));
      if (!filename) return fail(res, 400, 'Неверное имя файла');
      // картинка — по содержимому файла, а не по словам браузера (server/upload-store.js)
      let clean;
      try {
        clean = await cleanUpload(req.body, value(req.get('x-file-type'), 120));
      } catch (error) {
        if (!(error instanceof UploadError)) throw error;
        if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
        return fail(res, error.status, error.message);
      }
      const id = storeUpload(clean, stored => {
        const fileId = insertAttachment({
          type,
          id: entityId,
          userId: req.user.id,
          filename,
          mime: clean.mime,
          size: clean.body.length,
          stored,
        });
        // после await другой запрос мог переставить автора и источник: свои берём из req
        const via = req.via ?? null;
        if (type === 'deal') event(entityId, req.user.id, `Прикреплён файл «${filename}»`, via);
        else entityEvent(type, entityId, req.user.id, `Прикреплён файл «${filename}»`, via);
        return fileId;
      });
      res.status(201).json({ id, filename, byte_size: clean.body.length });
    },
  );
  app.get('/api/attachments/:id/view', signedIn, (req, res) => {
    const file = db.prepare('SELECT * FROM attachments WHERE id=?').get(int(req.params.id));
    if (!shownFile(req, file)) return fail(res, 404, 'Файл не найден');
    if (!viewableImage.test(file.mime_type)) return fail(res, 415, 'Это не картинка для просмотра');
    res.set({
      'Content-Type': file.mime_type,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=3600',
    });
    res.sendFile(resolve(uploadDir, file.stored_name));
  });
  // превью картинки для ленты: JPEG по длинной стороне 320 вместо фото в мегабайты. Права — как
  // у просмотра; у прежних вложений превью делается при первом показе и сохраняется рядом с файлом
  app.get('/api/attachments/:id/preview', signedIn, async (req, res) => {
    const file = db.prepare('SELECT * FROM attachments WHERE id=?').get(int(req.params.id));
    if (!shownFile(req, file)) return fail(res, 404, 'Файл не найден');
    if (!viewableImage.test(file.mime_type)) return fail(res, 415, 'Это не картинка для просмотра');
    const path = resolve(uploadDir, previewName(file.stored_name));
    if (!existsSync(path))
      try {
        writeFileSync(path, await makePreview(readFileSync(resolve(uploadDir, file.stored_name))), { mode: 0o600 });
      } catch (error) {
        if (error instanceof ImageBusyError) {
          res.set('Retry-After', '5');
          return fail(res, 429, error.message);
        }
        return fail(res, 404, 'Файл не найден');
      }
    res.set({
      'Content-Type': 'image/jpeg',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=3600',
    });
    res.sendFile(path);
  });
  app.get('/api/attachments/:id/download', signedIn, (req, res) => {
    const file = db.prepare('SELECT * FROM attachments WHERE id=?').get(int(req.params.id));
    if (!shownFile(req, file)) return fail(res, 404, 'Файл не найден');
    if (!can(req, file.entity_type === 'deal' ? 'deals.export' : 'contacts.export'))
      return fail(res, 403, 'Нет прав на это действие');
    res.download(resolve(uploadDir, file.stored_name), file.filename);
  });
}
