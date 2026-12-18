// today CRM: еженедельное сжатие PNG в JPEG («не хочу забивать место на сервере»; «это именно
// скрипт в CRM, и будет доступен всем пользователям open source системы»). Встроено в сервер, без внешнего cron.
// Раз в неделю ночью (по умолчанию в ночь на воскресенье, 02:00 по Москве — до обслуживания в 03:00 и копий в 03:50)
// переводит вложения PNG (почти все — скриншоты) в JPEG 85% того же разрешения; на переносе из amo это дало −57%.
// - PNG с прозрачностью не трогаем; JPEG берём, только если он меньше.
// - По одному файлу, с паузой: пользователи не ждут, картинки разбирает поток с пределом памяти (image-clean.js).
// - Новый файл и превью пишутся рядом, строка вложения меняется (имя .jpg, тип, размер, файл) в транзакции, старый
//   файл и его превью удаляются только после этого; при ошибке всё остаётся как было. Задачи, примечания и письма
//   ссылаются на вложение по номеру, поэтому им ничего менять не нужно.
// - Итог прогона и настройки — в app_settings, их показывает «Настройки → Обслуживание».
import { randomBytes } from 'node:crypto';
import { isWriting } from './write-state.js';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseJson } from '../src/json.js';
import { pngToJpeg, previewName } from './image-clean.js';

export const DEFAULTS = { enabled: true, day: 0, hour: 2 }; // day: 0 — воскресенье … 6 — суббота; час по Москве
const MSK = 3 * 3600000;
let running = false;
export const isCompressing = () => running;

export function compressSettings(db) {
  const saved = parseJson(db.prepare("SELECT value FROM app_settings WHERE key='png_compress'").get()?.value, null);
  return { ...DEFAULTS, ...(saved || {}) };
}

// часы 0–3: ночь до обслуживания (03:00) и копий базы (03:50–04:30); null — сохранено, строка — ошибка
export function saveCompressSettings(db, { enabled, day, hour }) {
  if (typeof enabled !== 'boolean') return 'Укажите, включено ли сжатие';
  if (!Number.isInteger(day) || day < 0 || day > 6) return 'Укажите день недели';
  if (!Number.isInteger(hour) || hour < 0 || hour > 3) return 'Укажите час с 0 до 3 ночи';
  db.prepare("INSERT OR REPLACE INTO app_settings (key,value) VALUES ('png_compress',?)").run(
    JSON.stringify({ enabled, day, hour }),
  );
  return null;
}

export function lastCompress(db) {
  return parseJson(db.prepare("SELECT value FROM app_settings WHERE key='png_compress_last'").get()?.value, null);
}

// ближайший заданный день недели и час по Москве (UTC+3, без летнего времени)
export function nextCompressAt({ day, hour }, now = new Date()) {
  const msk = new Date(now.getTime() + MSK);
  const next = new Date(Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate(), hour) - MSK);
  next.setUTCDate(next.getUTCDate() + ((day - msk.getUTCDay() + 7) % 7));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 7);
  return next;
}

const pause = ms => new Promise(done => setTimeout(done, ms));
const jpgName = name => (/\.png$/i.test(name) ? name.replace(/\.png$/i, '.jpg') : `${name}.jpg`);

export async function compressPngs(db, uploadDir, { pauseMs = 300, convert = pngToJpeg } = {}) {
  if (running) return { busy: true };
  running = true;
  const started = new Date();
  const summary = { files: 0, saved_bytes: 0, skipped_alpha: 0, skipped_bigger: 0, failed: 0 };
  try {
    const rows = db
      .prepare("SELECT id,filename,stored_name,byte_size FROM attachments WHERE mime_type='image/png'")
      .all();
    for (const row of rows) {
      const oldPath = resolve(uploadDir, row.stored_name);
      let written = [];
      try {
        const source = readFileSync(oldPath);
        const out = await convert(source);
        if (out.skip === 'alpha') {
          summary.skipped_alpha++;
          continue;
        }
        if (out.buffer.length >= source.length) {
          summary.skipped_bigger++;
          continue;
        }
        const stored = `${randomBytes(16).toString('hex')}.jpg`;
        writeFileSync(resolve(uploadDir, stored), out.buffer, { flag: 'wx', mode: 0o600 });
        written.push(stored);
        if (out.preview) {
          writeFileSync(resolve(uploadDir, previewName(stored)), out.preview, { flag: 'wx', mode: 0o600 });
          written.push(previewName(stored));
        }
        const changed = db
          .prepare(
            "UPDATE attachments SET filename=?,mime_type='image/jpeg',byte_size=?,stored_name=? WHERE id=? AND stored_name=?",
          )
          .run(jpgName(row.filename), out.buffer.length, stored, row.id, row.stored_name).changes;
        if (!changed) throw new Error('вложение изменилось или удалено');
        written = [];
        for (const name of [row.stored_name, previewName(row.stored_name)])
          try {
            unlinkSync(resolve(uploadDir, name));
          } catch {
            // превью могло не быть
          }
        summary.files++;
        summary.saved_bytes += source.length - out.buffer.length;
      } catch {
        summary.failed++;
        for (const name of written)
          try {
            unlinkSync(resolve(uploadDir, name));
          } catch {
            // новый файл уже убран
          }
      }
      if (pauseMs) await pause(pauseMs);
    }
  } finally {
    running = false;
  }
  const result = { at: started.toISOString(), ms: Date.now() - started.getTime(), ...summary };
  db.prepare("INSERT OR REPLACE INTO app_settings (key,value) VALUES ('png_compress_last',?)").run(
    JSON.stringify(result),
  );
  return result;
}

// свой таймер в процессе CRM: раз в неделю в заданный день и час; настройки читаются заново перед каждым запуском
let replanner = null;
// настройки поменяли в «Обслуживании» — таймер пересчитывает следующий запуск
export const replanCompress = () => replanner?.();
export function scheduleCompress(db, uploadDir, log = console) {
  let timer = null;
  const plan = () => {
    clearTimeout(timer);
    const settings = compressSettings(db);
    timer = setTimeout(
      async () => {
        if (compressSettings(db).enabled && !isWriting())
          try {
            log.log?.(`сжатие PNG: ${JSON.stringify(await compressPngs(db, uploadDir))}`);
          } catch (error) {
            log.error?.('сжатие PNG не прошло:', error);
          }
        plan();
      },
      Math.min(nextCompressAt(settings).getTime() - Date.now(), 2 ** 31 - 1),
    );
    timer.unref?.();
  };
  plan();
  replanner = plan;
  return { replan: plan };
}
