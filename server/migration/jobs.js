// Задания переезда из ОМА и постоянная карта «id в ОМА → id в CRM».
// Токен ОМА живёт только в migration_jobs.token и стирается при конце, отмене и через 24 часа без «Перенести»
// (для paused_auth и failed_export — через 24 часа после остановки).
// Токен читает только jobToken: getJob, activeJob, resumeAfterRestart и уборка выбирают столбцы без него (JOB_COLUMNS).
// Стёртый токен не остаётся в файлах базы: основное подключение пишет с secure_delete=FAST (server/db.js: освобождённое
// место страницы зануляется), а после стирания журнал WAL со старыми копиями страницы сбрасывается в базу и обрезается
// (dropWal, без ожидания: занято — копии перезапишутся следующими записями).
// Папка задания — <dataDir>/migrations/<целый номер> (jobDir), удаляется removeJobDir.
import fs from 'node:fs';
import path from 'node:path';

export class MigrationBusyError extends Error {
  constructor() {
    super('Переезд уже идёт: дождитесь конца или отмените его');
    this.name = 'MigrationBusyError';
  }
}

export const LIVE_STATUSES = ['connected', 'exporting', 'planned', 'loading', 'paused_auth'];
const STALE_MS = 24 * 3600 * 1000;
// все столбцы задания, кроме token
const JOB_COLUMNS = `id, owner_id, account_url, account_name, status, settings_json, progress_json, report_json, error,
  created_at, exported_at, finished_at, seen_at, updated_at`;
const JSON_FIELDS = new Set(['settings_json', 'progress_json', 'report_json']);
const PATCHABLE = new Set([
  'account_url',
  'account_name',
  'settings_json',
  'progress_json',
  'report_json',
  'error',
  'exported_at',
  'finished_at',
  'seen_at',
]);
const KIND_TABLE = {
  user: ['users', false],
  stage: ['stages', false],
  field: ['custom_fields', false],
  company: ['companies', true],
  contact: ['contacts', true],
  deal: ['deals', true],
  note: ['notes', false],
  task: ['tasks', true],
};

// failed_export — выгрузка остановилась не из-за токена (сбой ОМА, срок, поток чтения или плана): папка и токен
// остаются, startExport продолжает с диска; отмена или уборка через 24 часа стирают их. Не живое и не конечное.
const STATUSES = [
  'connected',
  'exporting',
  'planned',
  'loading',
  'done',
  'paused_auth',
  'failed',
  'failed_export',
  'cancelled',
];
const JOBS_FIELDS =
  'id, owner_id, account_url, account_name, token, status, settings_json, progress_json, report_json, error, created_at, exported_at, finished_at, seen_at, updated_at';
const jobsTable = name => `CREATE TABLE IF NOT EXISTS ${name} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER,
      account_url TEXT NOT NULL DEFAULT '',
      account_name TEXT NOT NULL DEFAULT '',
      token TEXT,
      status TEXT NOT NULL DEFAULT 'connected' CHECK(status IN (${STATUSES.map(x => `'${x}'`).join(',')})),
      settings_json TEXT NOT NULL DEFAULT '{}',
      progress_json TEXT NOT NULL DEFAULT '{}',
      report_json TEXT NOT NULL DEFAULT '{}',
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      exported_at TEXT,
      finished_at TEXT,
      seen_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`;

// Таблица из базы до статуса failed_export: ограничение CHECK в SQLite не меняется, таблица пересобирается целиком.
function upgradeStatusCheck(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='migration_jobs'").pluck().get();
  if (!sql || sql.includes("'failed_export'")) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`ALTER TABLE migration_jobs RENAME TO migration_jobs_old;
      ${jobsTable('migration_jobs')}
      INSERT INTO migration_jobs (${JOBS_FIELDS}) SELECT ${JOBS_FIELDS} FROM migration_jobs_old;
      DROP TABLE migration_jobs_old;`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function createMigrationTables(db) {
  db.exec(`
    ${jobsTable('migration_jobs')}
    CREATE TABLE IF NOT EXISTS migration_map (
      kind TEXT NOT NULL CHECK(kind IN ('user','stage','field','company','contact','deal','note','task')),
      src_id TEXT NOT NULL,
      crm_id INTEGER NOT NULL,
      job_id INTEGER,
      merged INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      PRIMARY KEY (kind, src_id)
    );
    CREATE TABLE IF NOT EXISTS migration_merges (
      job_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      crm_id INTEGER NOT NULL,
      src_ids_json TEXT NOT NULL DEFAULT '[]',
      reason TEXT,
      added_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_migration_merges_job ON migration_merges(job_id);
    -- записи ОМА, склеенные в одну карточку CRM в этом задании (load-people.js, MERGE_SRC_SQL): без индекса запрос
    -- перебирал все строки вида (8,8 мс на 150 000 контактов на машине разработчика, ×13 на боевом) на каждую склеенную карточку
    CREATE INDEX IF NOT EXISTS idx_migration_map_crm ON migration_map(kind, crm_id, job_id);
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('migration_jobs') WHERE name='updated_at'").get()) {
    db.exec('ALTER TABLE migration_jobs ADD COLUMN updated_at TEXT');
  }
  upgradeStatusCheck(db);
  // исполнитель заданий (server/migration/runner.js) запускает server/index.js после этой функции
}

/** Папка задания: только целый положительный номер, путь внутри <dataDir>/migrations. */
export function jobDir(dataDir, jobId) {
  const id = typeof jobId === 'string' && /^\d+$/.test(jobId) ? Number(jobId) : jobId;
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Неверный номер задания переезда');
  return path.join(path.resolve(dataDir), 'migrations', String(id));
}

/** Удаляет папку задания со всей выгрузкой (конец, отмена, ошибка, уборка по сроку). */
export function removeJobDir(dataDir, jobId) {
  fs.rmSync(jobDir(dataDir, jobId), { recursive: true, force: true });
}

const placeholders = list => list.map(() => '?').join(',');

export function createJob(db, { ownerId = null, accountUrl, accountName = '', token }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const live = db
      .prepare(`SELECT id FROM migration_jobs WHERE status IN (${placeholders(LIVE_STATUSES)}) LIMIT 1`)
      .get(...LIVE_STATUSES);
    if (live) throw new MigrationBusyError();
    const id = Number(
      db
        .prepare('INSERT INTO migration_jobs (owner_id,account_url,account_name,token) VALUES (?,?,?,?)')
        .run(ownerId, accountUrl, accountName, token).lastInsertRowid,
    );
    db.exec('COMMIT');
    return id;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const getJob = (db, id) => db.prepare(`SELECT ${JOB_COLUMNS} FROM migration_jobs WHERE id=?`).get(id);

export const activeJob = db =>
  db
    .prepare(
      `SELECT ${JOB_COLUMNS} FROM migration_jobs WHERE status IN (${placeholders(LIVE_STATUSES)}) ORDER BY id DESC LIMIT 1`,
    )
    .get(...LIVE_STATUSES);

export function updateJob(db, id, patch) {
  if ('status' in patch) throw new Error('Статус меняется только через setStatus');
  const keys = Object.keys(patch).filter(k => PATCHABLE.has(k));
  if (!keys.length) return;
  const vals = keys.map(k => {
    const v = patch[k];
    return JSON_FIELDS.has(k) && typeof v !== 'string' ? JSON.stringify(v) : v;
  });
  db.prepare(
    `UPDATE migration_jobs SET ${keys.map(k => `${k}=?`).join(',')}, updated_at=datetime('now') WHERE id=?`,
  ).run(...vals, id);
}

const TERMINAL = new Set(['done', 'failed', 'cancelled']);

// WAL после стирания токена: страницы с прежней копией строки задания переписываются в базу, файл WAL обрезается.
// busy_timeout на время вызова 0: читатели или писатель в других потоках — вызов сразу уходит (busy), основной поток
// не ждёт. Внутри транзакции не вызывается: стирание ещё может откатиться.
export function dropWal(db) {
  if (db.inTransaction || db.memory) return false;
  const before = db.pragma('busy_timeout', { simple: true });
  try {
    db.pragma('busy_timeout = 0');
    const [row] = db.pragma('wal_checkpoint(TRUNCATE)');
    return row?.busy === 0;
  } catch {
    return false;
  } finally {
    db.pragma(`busy_timeout = ${before}`);
  }
}

export function setStatus(db, id, from, to) {
  const wipe = TERMINAL.has(to) ? ', token=NULL' : '';
  const fin = TERMINAL.has(to) ? ", finished_at=COALESCE(finished_at,datetime('now'))" : '';
  const r = db
    .prepare(
      `UPDATE migration_jobs SET status=?, updated_at=datetime('now')${wipe}${fin} WHERE id=? AND status IN (${placeholders(from)})`,
    )
    .run(to, id, ...from);
  if (r.changes > 0 && wipe) dropWal(db);
  return r.changes > 0;
}

/** Повтор выгрузки после failed_export: только если другого живого задания нет. → true, если задание снова exporting. */
export function retryExport(db, id) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const live = db
      .prepare(`SELECT id FROM migration_jobs WHERE id<>? AND status IN (${placeholders(LIVE_STATUSES)}) LIMIT 1`)
      .get(id, ...LIVE_STATUSES);
    const ok = !live && setStatus(db, id, ['failed_export'], 'exporting');
    db.exec('COMMIT');
    return ok;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const jobToken = (db, id) => db.prepare('SELECT token FROM migration_jobs WHERE id=?').pluck().get(id) ?? null;

export function wipeToken(db, id) {
  const r = db.prepare('UPDATE migration_jobs SET token=NULL WHERE id=? AND token IS NOT NULL').run(id);
  if (r.changes > 0) dropWal(db);
  return r;
}

/** Новый токен — только заданию в одном из статусов from (после 401 от ОМА: paused_auth). → true, если записан. */
export function saveToken(db, id, token, from) {
  const r = db
    .prepare(
      `UPDATE migration_jobs SET token=?, updated_at=datetime('now') WHERE id=? AND status IN (${placeholders(from)})`,
    )
    .run(token, id, ...from);
  return r.changes > 0;
}

export function publicJob(job) {
  if (!job) return job;
  const { token: _token, ...rest } = job;
  return rest;
}

function sqlTime(s) {
  return s ? Date.parse(`${s.replace(' ', 'T')}Z`) : NaN;
}

// `hooks.afterSelect` — шов для теста гонки: вызывается между выборкой и отменой.
export function purgeStale(db, now, dataDir, hooks = {}) {
  const rows = db
    .prepare(
      `SELECT ${JOB_COLUMNS} FROM migration_jobs WHERE status IN ('connected','planned','paused_auth','failed_export')`,
    )
    .all();
  hooks.afterSelect?.(rows);
  const purged = [];
  for (const j of rows) {
    const stopped = j.status === 'paused_auth' || j.status === 'failed_export';
    const since = sqlTime(stopped ? j.updated_at || j.created_at : j.exported_at || j.created_at);
    if (!(now - since > STALE_MS)) continue;
    const r = db
      .prepare(
        `UPDATE migration_jobs SET status='cancelled', token=NULL, updated_at=datetime('now'),
           finished_at=COALESCE(finished_at,datetime('now')) WHERE id=? AND status=?`,
      )
      .run(j.id, j.status);
    if (!r.changes) continue;
    if (dataDir) removeJobDir(dataDir, j.id);
    purged.push(j.id);
  }
  if (purged.length) dropWal(db);
  return purged;
}

export const resumeAfterRestart = db =>
  db.prepare(`SELECT ${JOB_COLUMNS} FROM migration_jobs WHERE status IN ('exporting','loading') ORDER BY id`).all();

export function mapGet(db, kind, srcId) {
  return db.prepare('SELECT crm_id FROM migration_map WHERE kind=? AND src_id=?').pluck().get(kind, String(srcId));
}

function crmRowAlive(db, kind, crmId) {
  const [table, soft] = KIND_TABLE[kind];
  const sql = `SELECT ${soft ? 'deleted_at' : 'id'} AS v FROM ${table} WHERE id=?`;
  const row = db.prepare(sql).get(crmId);
  if (!row) return false;
  return soft ? row.v == null : true;
}

// Прежняя связь живёт, пока запись CRM существует (для сделок, контактов, компаний, задач — и не в корзине).
// Тогда новая связь её не затирает и mapSet возвращает false.
export function mapSet(db, kind, srcId, crmId, { jobId = null, merged = 0, reason = null } = {}) {
  if (!KIND_TABLE[kind]) throw new Error(`Неизвестный вид записи: ${kind}`);
  const old = mapGet(db, kind, srcId);
  if (old !== undefined && old !== crmId && crmRowAlive(db, kind, old)) return false;
  db.prepare(
    `INSERT INTO migration_map (kind,src_id,crm_id,job_id,merged,reason) VALUES (?,?,?,?,?,?)
     ON CONFLICT(kind,src_id) DO UPDATE SET crm_id=excluded.crm_id, job_id=excluded.job_id,
       merged=excluded.merged, reason=excluded.reason`,
  ).run(kind, String(srcId), crmId, jobId, merged ? 1 : 0, reason);
  return true;
}
