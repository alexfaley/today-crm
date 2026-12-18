// Маршруты: свой скин сотрудника («загрузить скин» в настройках). Скин видит только
// тот, кто его загрузил. Скин — только данные (src/skins/skin-check.js), картинки сервер раскладывает в пиксели
// и сохраняет заново (server/image-clean.js): от присланного файла не остаётся ничего, кроме пикселей.
// Картинки лежат в uploads/skins/<сотрудник>/ (подпапка: ночная уборка сирот смотрит только верх uploads/).
import express from 'express';
import { randomBytes } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { db, fail, uploadDir } from '../core.js';
import { signedIn } from '../access/route-access.js';
import { BROWSER_ONLY, keyRequest } from '../access/policy.js';
import { cleanImage, ImageBusyError } from '../image-clean.js';
import { BODY_MAX, isBundleError, readSkinBundle } from '../skin-bundle.js';
import { isBackdropName, isImageName } from '../../src/skins/skin-check.js';

const dirOf = userId => resolve(uploadDir, 'skins', String(userId));
const rowOf = userId => db.prepare('SELECT skin_json, files_json FROM user_skins WHERE user_id=?').get(userId);
const filesOf = row => (row ? JSON.parse(row.files_json) : {});
// стереть файлы картинок; не нашлось — уже стёрты
const removeFiles = (userId, stored) => {
  for (const name of stored)
    try {
      unlinkSync(resolve(dirOf(userId), name));
    } catch {
      // файла уже нет
    }
};
export const hasCustomSkin = userId => !!db.prepare('SELECT 1 FROM user_skins WHERE user_id=?').get(userId);
// у сотрудника одна загрузка за раз: пересборка картинок идёт в общей очереди с вложениями (server/image-clean.js)
const uploading = new Set();
// менять свой скин — только из браузера: по ключу API и MCP скин только читается
const browserOnly = (req, res, next) => (keyRequest(req) ? fail(res, 403, BROWSER_ONLY) : next());
const busy = (req, res, next) => {
  if (!uploading.has(req.user.id)) return next();
  res.set('Retry-After', '5');
  fail(res, 429, 'Скин ещё загружается');
};

export default function registerSkinsRoutes(app) {
  // свой скин: { skin } — проверенный скин или null
  app.get('/api/me/custom-skin', signedIn, (req, res) => {
    const row = rowOf(req.user.id);
    res.json({ skin: row ? JSON.parse(row.skin_json) : null });
  });

  // загрузка: тело — набор из skin-bundle.js; прежний свой скин заменяется целиком
  app.put(
    '/api/me/custom-skin',
    signedIn,
    browserOnly,
    busy,
    express.raw({ type: 'application/octet-stream', limit: BODY_MAX }),
    async (req, res) => {
      let bundle;
      try {
        bundle = readSkinBundle(req.body);
      } catch (error) {
        if (isBundleError(error)) return fail(res, 400, error.message);
        throw error;
      }
      const userId = req.user.id;
      if (uploading.has(userId)) return fail(res, 429, 'Скин ещё загружается');
      uploading.add(userId);
      try {
        await saveSkin(res, userId, bundle);
      } finally {
        uploading.delete(userId);
      }
    },
  );

  // удалить свой скин; если он был включён — сотрудник возвращается к своей теме
  app.delete('/api/me/custom-skin', signedIn, browserOnly, (req, res) => {
    const userId = req.user.id;
    const old = db.transaction(() => {
      const previous = filesOf(rowOf(userId));
      db.prepare('DELETE FROM user_skins WHERE user_id=?').run(userId);
      db.prepare("UPDATE users SET skin='' WHERE id=? AND skin='custom'").run(userId);
      return previous;
    })();
    removeFiles(userId, Object.values(old));
    res.json({ skin: null });
  });

  // картинка своего скина: только своя, только по имени из скина; отдаётся как картинка без права что-то исполнять
  app.get('/api/me/custom-skin/files/:name', signedIn, (req, res) => {
    const name = req.params.name;
    if (!(isImageName(name) || isBackdropName(name))) return fail(res, 404, 'Файл не найден');
    const file = filesOf(rowOf(req.user.id))[name];
    if (!file) return fail(res, 404, 'Файл не найден');
    res.set({
      'Content-Type': isImageName(name) ? 'image/png' : 'image/jpeg',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-cache',
    });
    // скин заменили между чтением строки и отдачей — файла уже нет: 404, без ошибки сервера
    res.sendFile(resolve(dirOf(req.user.id), file), error => {
      if (error && !res.headersSent) fail(res, 404, 'Файл не найден');
    });
  });
}

// пересохранить картинки, записать скин, стереть прежние файлы; при любой ошибке новые файлы стираются
async function saveSkin(res, userId, bundle) {
  const stored = {};
  try {
    mkdirSync(dirOf(userId), { recursive: true, mode: 0o700 });
    for (const [name, buffer] of bundle.files) {
      // от присланного файла остаются только пиксели: вписанный HTML, скрипт, метаданные не переживут пересборку
      const clean = await cleanImage(buffer);
      // PNG остаётся PNG, JPEG — JPEG: адрес и тип файла определяет имя в скине
      if (clean.mime !== (isImageName(name) ? 'image/png' : 'image/jpeg'))
        throw new Error('Картинка повреждена или слишком большая');
      const file = randomBytes(16).toString('hex');
      writeFileSync(resolve(dirOf(userId), file), clean.buffer, { flag: 'wx', mode: 0o600 });
      stored[name] = file;
    }
  } catch (error) {
    removeFiles(userId, Object.values(stored));
    if (error instanceof ImageBusyError) {
      res.set('Retry-After', '5');
      return fail(res, 429, error.message);
    }
    return fail(res, 400, 'Картинка скина повреждена или слишком большая');
  }
  // прежний скин читается в той же записи, что и замена: два параллельных запроса не оставят лишних файлов
  let old;
  try {
    old = db.transaction(() => {
      const previous = filesOf(rowOf(userId));
      db.prepare(
        `INSERT INTO user_skins (user_id, skin_json, files_json, updated_at) VALUES (?,?,?,CURRENT_TIMESTAMP)
         ON CONFLICT(user_id) DO UPDATE SET skin_json=excluded.skin_json, files_json=excluded.files_json,
         updated_at=excluded.updated_at`,
      ).run(userId, JSON.stringify(bundle.skin), JSON.stringify(stored));
      return previous;
    })();
  } catch (error) {
    // база не приняла запись (занята, перезапуск) — новые файлы не должны остаться на диске
    removeFiles(userId, Object.values(stored));
    throw error;
  }
  removeFiles(userId, Object.values(old));
  res.json({ skin: bundle.skin });
}
