// today CRM обслуживает себя сама. Ночная задача внутри сервера, в 03:00
// по Москве, до копий базы в 04:00; без cron на сервере.
//
// - Корзина: всё, что лежит в корзине (сделки, контакты, компании, задачи), удаляется навсегда через 100 дней после
//   попадания туда — со своими задачами, примечаниями, лентой, историей, своими полями и файлами. За 10 дней до этого
//   администраторы видят уведомление в «Настройках» (и красную цифру на пункте меню) и могут восстановить или удалить
//   сразу. В копиях базы удалённое остаётся ещё 7 дней.
// - Файлы-сироты: файлы в папке загрузок без записи в базе (оборвалась загрузка, сбой при удалении) — старше суток
//   уходят в карантин (.quarantine), через 30 дней в карантине удаляются. Превью фото переписки удалённых записей
//   (comms-previews) удаляются сразу.
// - База: PRAGMA optimize и сброс журнала записи (wal_checkpoint), чтобы он не разрастался.
// - Итог прогона — в app_settings (maintenance_last), его показывает «Настройки → Обслуживание».
//
// Отметки срабатывания триггеров (stage_trigger_runs) не чистим: по ним триггер «простоя» не срабатывает дважды
// для сделки, которая давно стоит на этапе.
import { parseJson } from '../src/json.js';
import { isWriting } from './write-state.js';
import { previewName } from './image-clean.js';
import { sweepCommsPreviews } from './comms/preview-files.js';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  statfsSync,
  unlinkSync,
  utimesSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const TRASH_DAYS = 100;
export const WARN_DAYS = 10;
const QUARANTINE_DAYS = 30;
const DAY = 86400000;

// что лежит в корзине — те же условия, что у списков корзины (объединённые дубли — не корзина)
const KINDS = {
  deal: { table: 'deals', where: 'deleted_at IS NOT NULL', label: 'Сделка' },
  contact: { table: 'contacts', where: 'deleted_at IS NOT NULL AND merged_into IS NULL', label: 'Контакт' },
  company: { table: 'companies', where: 'deleted_at IS NOT NULL AND merged_into IS NULL', label: 'Компания' },
  task: { table: 'tasks', where: 'deleted_at IS NOT NULL', label: 'Задача' },
};

// когда правило 100 дней начало действовать (первый запуск этой версии): запись, которая к тому времени уже лежала
// в корзине дольше 100 дней, удаляется не сразу, а через 10 дней после включения — уведомление успевает показаться
export function trashPolicySince(db) {
  db.prepare("INSERT OR IGNORE INTO app_settings (key,value) VALUES ('trash_policy_since',?)").run(
    new Date().toISOString(),
  );
  return db.prepare("SELECT value FROM app_settings WHERE key='trash_policy_since'").get().value;
}

// записи корзины, которые удалятся в ближайшие days дней (days=0 — срок уже вышел)
export function trashExpiring(db, days = WARN_DAYS) {
  const since = trashPolicySince(db);
  const out = [];
  for (const [kind, { table, where, label }] of Object.entries(KINDS)) {
    const name = kind === 'task' ? 'title' : 'name';
    for (const row of db
      .prepare(
        `SELECT * FROM (SELECT id,${name} name,deleted_at,
           max(julianday(deleted_at)+${TRASH_DAYS}, julianday(@since)+${WARN_DAYS}) purge_jd FROM ${table} WHERE ${where})
         WHERE purge_jd <= julianday('now') + @days ORDER BY deleted_at,id`,
      )
      .iterate({ since, days })) {
      const purgeAt = new Date((row.purge_jd - 2440587.5) * DAY);
      out.push({
        kind,
        kind_label: label,
        id: row.id,
        name: row.name,
        deleted_at: row.deleted_at,
        purge_at: purgeAt.toISOString(),
        days_left: Math.max(0, Math.ceil((purgeAt.getTime() - Date.now()) / DAY)),
      });
    }
  }
  return out.sort((a, b) => a.purge_at.localeCompare(b.purge_at));
}

// удалить записи корзины навсегда; запись не в корзине не трогается. Возвращает число удалённых по видам.
export function purgeTrash(db, uploadDir, items) {
  const counts = { deal: 0, contact: 0, company: 0, task: 0 };
  const files = [];
  // контакт или компания уходит навсегда — вместе с дублями, которые в него объединили (и их дублями): иначе у дублей
  // обнулится ссылка и они всплывут в корзине
  const withMerged = (kind, id) =>
    kind === 'contact' || kind === 'company'
      ? db
          .prepare(
            `WITH RECURSIVE m(id) AS (SELECT ? UNION SELECT x.id FROM ${KINDS[kind].table} x JOIN m ON x.merged_into=m.id
             WHERE x.deleted_at IS NOT NULL) SELECT id FROM m`,
          )
          .pluck()
          .all(id)
      : [id];
  db.transaction(() => {
    for (const { kind, id: rootId } of items) {
      const spec = KINDS[kind];
      if (!spec || !Number.isSafeInteger(Number(rootId))) continue;
      if (!db.prepare(`SELECT 1 FROM ${spec.table} WHERE id=? AND ${spec.where}`).get(rootId)) continue;
      for (const id of withMerged(kind, Number(rootId)).reverse()) purgeOne(kind, id);
      counts[kind] += 1;
    }
  })();
  // одна запись: свои поля, файлы, лента и заметки контакта или компании, затем сама запись; задачи, примечания,
  // переписка, лента, история этапов и полей сделки удаляются вместе с ней (внешние ключи)
  function purgeOne(kind, id) {
    if (kind !== 'task') {
      db.prepare(
        'DELETE FROM custom_field_values WHERE entity_id=? AND field_id IN (SELECT id FROM custom_fields WHERE entity_type=?)',
      ).run(id, kind);
      for (const file of db
        .prepare('SELECT stored_name FROM attachments WHERE entity_type=? AND entity_id=?')
        .all(kind, id))
        files.push(file.stored_name, previewName(file.stored_name));
      db.prepare('DELETE FROM attachments WHERE entity_type=? AND entity_id=?').run(kind, id);
    }
    if (kind === 'contact' || kind === 'company') {
      db.prepare('DELETE FROM entity_notes WHERE entity_type=? AND entity_id=?').run(kind, id);
      db.prepare('DELETE FROM entity_activity WHERE entity_type=? AND entity_id=?').run(kind, id);
    }
    db.prepare(`DELETE FROM ${KINDS[kind].table} WHERE id=?`).run(id);
  }
  // файлы — после записи в базу: если удаление сорвалось, файл останется и станет сиротой, его уберёт ночная задача
  for (const name of files)
    try {
      unlinkSync(resolve(uploadDir, name));
    } catch {
      // файла уже нет
    }
  return counts;
}

// файлы без записи в базе: старше суток — в карантин; в карантине дольше 30 дней — удалить
export function sweepOrphanFiles(db, uploadDir, now = Date.now()) {
  const quarantine = join(uploadDir, '.quarantine');
  // превью картинки (server/image-clean.js previewName) живёт рядом с файлом и сиротой не считается
  const known = new Set(
    db
      .prepare('SELECT stored_name FROM attachments')
      .pluck()
      .all()
      .flatMap(n => [n, previewName(n)]),
  );
  let quarantined = 0,
    removed = 0;
  if (!existsSync(uploadDir)) return { quarantined, removed };
  for (const name of readdirSync(uploadDir)) {
    if (name.startsWith('.') || known.has(name)) continue;
    const path = join(uploadDir, name);
    const stat = statSync(path);
    if (!stat.isFile() || now - stat.mtimeMs < DAY) continue;
    mkdirSync(quarantine, { recursive: true });
    const target = join(quarantine, name);
    renameSync(path, target);
    utimesSync(target, new Date(now), new Date(now));
    quarantined += 1;
  }
  if (existsSync(quarantine))
    for (const name of readdirSync(quarantine)) {
      const path = join(quarantine, name);
      if (known.has(name)) {
        renameSync(path, join(uploadDir, name)); // запись нашлась (восстановили из копии) — вернуть
        continue;
      }
      if (now - statSync(path).mtimeMs > QUARANTINE_DAYS * DAY) {
        unlinkSync(path);
        removed += 1;
      }
    }
  // превью фото от клиента (папка comms-previews): записи нет или адрес файла сменился — превью стирается сразу,
  // его можно посчитать заново (server/comms/preview-files.js)
  removed += sweepCommsPreviews(db, uploadDir, now);
  return { quarantined, removed };
}

// картинки своих скинов (server/routes/skins.js) лежат в uploads/skins/<сотрудник>/: файл, которого нет в его скине,
// и папка сотрудника без скина — остаток сбоя посреди загрузки. Старше суток — стираются: скин загружают заново
export function sweepSkinFiles(db, uploadDir, now = Date.now()) {
  const root = join(uploadDir, 'skins');
  let removed = 0;
  if (!existsSync(root)) return removed;
  const filesOf = db.prepare('SELECT files_json FROM user_skins WHERE user_id=?').pluck();
  for (const folder of readdirSync(root)) {
    const dir = join(root, folder);
    if (!/^\d+$/.test(folder) || !statSync(dir).isDirectory()) continue;
    const row = filesOf.get(Number(folder));
    const known = new Set(Object.values(row ? parseJson(row, {}) : {}));
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (known.has(name) || now - statSync(path).mtimeMs < DAY) continue;
      unlinkSync(path);
      removed += 1;
    }
    if (!row && !readdirSync(dir).length) rmdirSync(dir);
  }
  return removed;
}

const folderBytes = dir => {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const name of readdirSync(dir)) {
    const stat = statSync(join(dir, name));
    total += stat.isDirectory() ? folderBytes(join(dir, name)) : stat.size;
  }
  return total;
};
export function storageSizes(db, uploadDir) {
  const page = db.pragma('page_size', { simple: true }),
    pages = db.pragma('page_count', { simple: true });
  return { db_bytes: page * pages, uploads_bytes: folderBytes(uploadDir), ...diskSpace(db) };
}

// диск сервера, где лежит база (шкала «занято N из M ГБ» в «Обслуживании»); без сторонних пакетов
export function diskSpace(db) {
  try {
    const fs = statfsSync(dirname(resolve(db.name)));
    // У компании отдельная файловая система. Резерв ext4 доступен только root.
    if (process.env.TODAY_CRM_COMPANY_DISK === '1') {
      const limit = 1024 ** 3;
      return { company_disk: true, disk_total: limit, disk_free: Math.min(limit, fs.bavail * fs.bsize) };
    }
    return { disk_total: fs.blocks * fs.bsize, disk_free: fs.bavail * fs.bsize };
  } catch {
    return { disk_total: 0, disk_free: 0 };
  }
}

// порог заполнения: 0 — ниже 70%, дальше 70, 80, 90, 95, 100 (с 90% — красная цифра у «Настроек»)
export const DISK_LEVELS = [100, 95, 90, 80, 70];
export function diskLevel({ disk_total: total, disk_free: free }) {
  if (!total) return 0;
  const used = ((total - free) / total) * 100;
  return DISK_LEVELS.find(level => used >= level) || 0;
}

// уведомление администраторам (красная цифра у «Настроек»): с 90% заполнения; null — диск в порядке
export function diskNotice(space) {
  const level = diskLevel(space);
  if (level < 90) return null;
  const used = Math.min(100, ((space.disk_total - space.disk_free) / space.disk_total) * 100);
  if (space.company_disk) {
    const mb = Math.floor(space.disk_free / 1024 ** 2);
    return {
      id: 'disk',
      count: 1,
      level,
      title: level === 100 ? 'Хранилище компании заполнено' : `Хранилище компании заполнено на ${Math.floor(used)}%`,
      text: `Лимит компании — 1 ГБ. Осталось ${mb} МБ. Удалите ненужные файлы или сожмите картинки в разделе «Обслуживание».`,
    };
  }
  const free = (space.disk_free / 1024 ** 3).toFixed(1).replace('.', ',');
  return {
    id: 'disk',
    count: 1,
    level,
    title: level === 100 ? 'Диск сервера заполнен' : `Диск сервера занят на ${Math.round(used)}%`,
    text:
      level === 100
        ? 'CRM не сможет сохранять новые записи и файлы. Освободите место на сервере или увеличьте диск.'
        : `Свободно ${free} ГБ. Освободите место: удалите лишние файлы, очистите корзину или увеличьте диск. Подробно — в «Обслуживании».`,
  };
}

export function runMaintenance(db, uploadDir) {
  const started = new Date();
  const expired = trashExpiring(db, 0);
  const purged = purgeTrash(db, uploadDir, expired);
  const files = { ...sweepOrphanFiles(db, uploadDir), skins: sweepSkinFiles(db, uploadDir) };
  // время в CRM храним 400 дней: хватает на годовые сравнения
  const presence = db
    .prepare('DELETE FROM user_presence WHERE minute<?')
    .run(new Date(Date.now() - 400 * DAY).toISOString().slice(0, 16).replace('T', ' ')).changes;
  db.pragma('optimize');
  db.pragma('wal_checkpoint(TRUNCATE)');
  const summary = {
    at: started.toISOString(),
    ms: Date.now() - started.getTime(),
    purged,
    files,
    presence,
    ...storageSizes(db, uploadDir),
  };
  db.prepare("INSERT OR REPLACE INTO app_settings (key,value) VALUES ('maintenance_last',?)").run(
    JSON.stringify(summary),
  );
  return summary;
}

export function lastMaintenance(db) {
  return parseJson(db.prepare("SELECT value FROM app_settings WHERE key='maintenance_last'").get()?.value, null);
}

// ближайшие 03:00 по Москве (UTC+3, без перехода на летнее время)
export function nextRunAt(now = new Date()) {
  const next = new Date(now);
  next.setUTCHours(0, 0, 0, 0); // 03:00 МСК = 00:00 UTC
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

export function scheduleMaintenance(db, uploadDir, log = console) {
  const plan = () => {
    const timer = setTimeout(() => {
      try {
        if (isWriting()) throw new Error('идёт загрузка таблицы, обслуживание пропущено до завтра');
        const summary = runMaintenance(db, uploadDir);
        log.log?.(`обслуживание: ${JSON.stringify(summary)}`);
      } catch (error) {
        log.error?.('обслуживание не прошло:', error);
      }
      plan();
    }, nextRunAt().getTime() - Date.now());
    timer.unref?.();
  };
  plan();
}
