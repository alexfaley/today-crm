// today CRM: файлы превью фото от клиента (server/comms/recording.js) и их уборка (финальная проверка, M2).
// Имя — <запись>-<n>-<отпечаток>.jpg в <UPLOAD_DIR>/comms-previews/, отпечаток — 12 знаков sha256 адреса файла у сервиса.
// Номер записи без AUTOINCREMENT после удаления последней строки может достаться новой записи: с отпечатком адреса
// старое превью чужого клиента новой записи не подойдёт. Ночная уборка (server/maintenance.js) стирает превью записей,
// которых больше нет, и превью, чей адрес у записи сменился. Модуль без core.js: его зовёт обслуживание
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseJsonList } from '../../src/json.js';

const DAY = 86400000;
// записей за один запрос к базе при уборке
const SWEEP_BATCH = 500;

export const previewDir = folder => resolve(folder, 'comms-previews');
export const previewFingerprint = url => createHash('sha256').update(String(url)).digest('hex').slice(0, 12);
export const previewFileName = (id, n, url) => `${id}-${n}-${previewFingerprint(url)}.jpg`;
const PREVIEW_FILE = /^(\d+)-(\d+)-([0-9a-f]{12})\.jpg$/;

// файлы сервиса записей пачки — по первичному ключу
export const PREVIEW_ROWS_SQL = `SELECT c.id,c.external_files_json FROM json_each(@ids) j
  JOIN deal_communications c ON c.id=j.value`;

// превью записей, которых нет, и превью прежнего адреса — удалить; чужие имена (оборванная запись .tmp) старше суток —
// тоже. Возвращает число удалённых файлов
export function sweepCommsPreviews(db, uploadDir, now = Date.now()) {
  const dir = previewDir(uploadDir);
  if (!existsSync(dir)) return 0;
  let removed = 0;
  const drop = name => {
    try {
      unlinkSync(join(dir, name));
      removed += 1;
    } catch {
      // файла уже нет
    }
  };
  const byId = new Map();
  for (const name of readdirSync(dir)) {
    const match = PREVIEW_FILE.exec(name);
    if (!match) {
      if (now - statSync(join(dir, name)).mtimeMs > DAY) drop(name);
      continue;
    }
    const id = Number(match[1]);
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push({ name, n: Number(match[2]), print: match[3] });
  }
  const ids = [...byId.keys()];
  const rows = db.prepare(PREVIEW_ROWS_SQL);
  for (let start = 0; start < ids.length; start += SWEEP_BATCH) {
    const batch = ids.slice(start, start + SWEEP_BATCH);
    const files = new Map(
      rows.all({ ids: JSON.stringify(batch) }).map(row => [row.id, parseJsonList(row.external_files_json)]),
    );
    for (const id of batch)
      for (const file of byId.get(id)) {
        const url = files.get(id)?.[file.n]?.url;
        if (!url || previewFingerprint(url) !== file.print) drop(file.name);
      }
  }
  return removed;
}
