// today CRM: вложения письма от почтового мостика (
// «Вложения»). POST /api/v1/messages/:id/files — сырой файл (application/octet-stream, до 15 МБ, как у файлов сделки),
// имя — заголовок X-File-Name (encodeURIComponent), тип — X-File-Type. Проверки — те же, что у загрузки файла сделки
// (server/upload-store.js): имя без пути и управляющих символов, PNG и JPEG пересохраняются, HTML и скрипты —
// application/octet-stream. Файл ложится вложением сделки письма (attachments, entity_type 'deal'), его номер —
// в attachments_json письма: виден в ленте, в окне чата и во вкладке «Файлы». Ключ — тот же ключ подключения
// comms:write; письмо — только своего подключения почты (чужое и несуществующее — 404). Письмо во «Входящих» (сделки
// ещё нет) — 409: файлу некуда лечь, он остаётся в ящике. Повтор того же файла — тот же номер, 200: отпечаток сырого
// файла с именем (sha256) лежит в meta_json письма (raw_files: отпечаток → номер), сверка по нему, потому что PNG и JPEG
// хранятся пересохранёнными и их размер другой. Файл без отпечатка (лёг раньше них) — по имени и размеру.
// У письма не больше MAX_MAIL_FILES файлов
import { createHash } from 'node:crypto';
import express from 'express';
import { db } from '../core.js';
import { fail, positiveId } from '../integrations/http.js';
import { parseJsonList } from '../../src/json.js';
import { cleanUpload, insertAttachment, storeUpload, uploadName, UploadError } from '../upload-store.js';
import { collectComms } from './live.js';

export const MAX_MAIL_FILES = 20;
export const MAIL_FILE_LIMIT = '15mb';
// большие тела в памяти: файл до 15 МБ целиком в памяти, ведро ключа пускает 30 запросов сразу —
// до 450 МБ при 512 МБ сервера. Тел больше BIG_BODY_BYTES одновременно — не больше BIG_BODIES_MAX на весь маршрут,
// лишним 429 с Retry-After (мостик почты ждёт и повторяет). Размер — по Content-Length до чтения тела; без него тело
// считается большим
export const BIG_BODY_BYTES = 1024 * 1024;
export const BIG_BODIES_MAX = 3;
export const BIG_BODY_RETRY_SEC = 2;
let bigBodies = 0;
function bigBodySlot(req, res, next) {
  const length = Number(req.get('content-length'));
  if (Number.isFinite(length) && length <= BIG_BODY_BYTES) return next();
  if (bigBodies >= BIG_BODIES_MAX) {
    // тело дочитывается вхолостую: ответ до конца загрузки рвал бы соединение у клиента
    req.resume();
    res.set('Retry-After', String(BIG_BODY_RETRY_SEC));
    return fail(res, 429, 'Сервер принимает другие большие файлы, повторите позже');
  }
  bigBodies += 1;
  let held = true;
  const free = () => {
    if (held) bigBodies -= 1;
    held = false;
  };
  res.on('finish', free);
  res.on('close', free);
  next();
}
// письмо подключения — по первичному ключу; письмо сделки в корзине не найдено: файлу некуда лечь (раньше сделку в корзине не видела и повторная проверка после очистки картинки)
export const MAIL_ROW_SQL = `SELECT c.id,c.deal_id,c.inbox_lead_id,c.attachments_json,c.meta_json FROM deal_communications c
  LEFT JOIN deals d ON d.id=c.deal_id
  WHERE c.id=@id AND c.integration_id=@link AND c.kind='email' AND (c.deal_id IS NULL OR d.deleted_at IS NULL)`;
const FILES_SQL =
  'SELECT id,filename,byte_size,mime_type FROM attachments WHERE id IN (SELECT value FROM json_each(?))';
// хранится пересохранённым: размер сырого файла с хранимым не совпадает
const RECODED = /^image\/(png|jpeg)$/;
const RAW_FILE_SQL = `UPDATE deal_communications
  SET meta_json=json_set(coalesce(meta_json,'{}'),'$.raw_files.' || json_quote(@key),CAST(@file AS INTEGER)) WHERE id=@id`;

// отпечаток сырого файла письма с его именем
const rawKey = (filename, body) => createHash('sha256').update(filename).update('\0').update(body).digest('hex');
const rawFiles = meta => {
  try {
    const files = JSON.parse(meta || '{}')?.raw_files;
    return files && typeof files === 'object' ? files : {};
  } catch {
    return {};
  }
};
const LINK_FILE_SQL = `UPDATE deal_communications SET attachments_json=json_insert(attachments_json,'$[#]',CAST(@file AS INTEGER))
  WHERE id=@id`;

export function registerMailFiles(app, { requireKey, rule, linkOf }) {
  app.post(
    '/api/v1/messages/:id/files',
    requireKey('comms:write'),
    rule,
    linkOf,
    bigBodySlot,
    express.raw({ type: () => true, limit: MAIL_FILE_LIMIT }),
    async (req, res) => {
      const link = req.commsLink;
      const id = positiveId(req.params.id);
      const find = () => (id ? db.prepare(MAIL_ROW_SQL).get({ id, link: link.id }) : null);
      let mail = find();
      if (!mail || link.kind !== 'mail') return fail(res, 404, 'Письмо не найдено');
      if (mail.deal_id == null)
        return fail(res, 409, 'Письмо во «Входящих»: файл ляжет в сделку только после принятия заявки');
      if (!Buffer.isBuffer(req.body) || !req.body.length) return fail(res, 400, 'Пустой файл');
      const filename = uploadName(req.get('x-file-name'));
      if (!filename) return fail(res, 400, 'Неверное имя файла');
      const key = rawKey(filename, req.body);
      // файл с тем же отпечатком, если он ещё у письма. Файл, легший до отпечатков (повтор
      // старого письма задвоил бы его), сверяется по имени и размеру, у пересохранённых картинок — по имени: сырых
      // байтов у них уже нет, досчитать отпечаток задним числом нельзя. Совпавшему файлу отпечаток дописывается
      const same = () => {
        const prints = rawFiles(mail.meta_json);
        const knownId = Number(prints[key]);
        const files = db.prepare(FILES_SQL).all(mail.attachments_json);
        if (knownId) return files.find(file => file.id === knownId) ?? null;
        const printed = new Set(Object.values(prints).map(Number));
        const legacy = files.find(
          file =>
            !printed.has(file.id) &&
            file.filename === filename &&
            (file.byte_size === req.body.length || RECODED.test(file.mime_type)),
        );
        if (legacy) db.prepare(RAW_FILE_SQL).run({ id: mail.id, key, file: legacy.id });
        return legacy ?? null;
      };
      const known = same();
      if (known) return res.json({ id: known.id, filename, byte_size: known.byte_size });
      if (parseJsonList(mail.attachments_json).length >= MAX_MAIL_FILES)
        return fail(res, 400, `У письма не больше ${MAX_MAIL_FILES} файлов`);
      let clean;
      try {
        clean = await cleanUpload(req.body, String(req.get('x-file-type') || '').trim());
      } catch (error) {
        if (!(error instanceof UploadError)) throw error;
        if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
        return fail(res, error.status, error.message);
      }
      // пока картинка чистилась, письмо могло уйти (сделку убрали в корзину, заявку отклонили) — проверяем ещё раз
      // тем же запросом, что в начале
      mail = find();
      if (!mail?.deal_id) return fail(res, 404, 'Письмо не найдено');
      // тот же файл мог прийти параллельным запросом, пока этот чистился
      const raced = same();
      if (raced) return res.json({ id: raced.id, filename, byte_size: raced.byte_size });
      const live = collectComms();
      const fileId = storeUpload(clean, stored =>
        db.transaction(() => {
          const fileId = insertAttachment({
            type: 'deal',
            id: mail.deal_id,
            userId: null,
            filename,
            mime: clean.mime,
            size: clean.body.length,
            stored,
          });
          db.prepare(LINK_FILE_SQL).run({ id: mail.id, file: fileId });
          db.prepare(RAW_FILE_SQL).run({ id: mail.id, key, file: fileId });
          live.collect({ what: 'status', communication_id: mail.id, deal_id: mail.deal_id });
          return fileId;
        })(),
      );
      live.publish();
      res.status(201).json({ id: fileId, filename, byte_size: clean.body.length });
    },
  );
}
