import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-jobs-'));
const { createDb } = await import('../server/db.js');
const jobs = await import('../server/migration/jobs.js');

function fresh() {
  const db = createDb(path.join(fs.mkdtempSync(path.join(tmp, 'db-')), 'x.db'));
  jobs.createMigrationTables(db);
  return db;
}
const TOKEN = 'SECRET-amo-token-123';
const mk = (db, extra = {}) =>
  jobs.createJob(db, { ownerId: null, accountUrl: 'https://a.amocrm.ru', accountName: 'A', token: TOKEN, ...extra });

test('второе живое задание даёт MigrationBusyError, после cancelled можно', () => {
  const db = fresh();
  const id = mk(db);
  assert.throws(() => mk(db), jobs.MigrationBusyError);
  assert.equal(jobs.activeJob(db).id, id);
  assert.equal(jobs.setStatus(db, id, ['connected'], 'cancelled'), true);
  assert.equal(jobs.activeJob(db), undefined);
  assert.ok(mk(db));
});

test('publicJob без токена и без его строки в JSON', () => {
  const db = fresh();
  const id = mk(db);
  const pub = jobs.publicJob(jobs.getJob(db, id));
  assert.equal('token' in pub, false);
  assert.equal(JSON.stringify(pub).includes(TOKEN), false);
  assert.equal(jobs.jobToken(db, id), TOKEN);
  jobs.wipeToken(db, id);
  assert.equal(jobs.jobToken(db, id), null);
});

test('purgeStale: через 24 ч + 1 с отменяет, стирает токен и папку; через 23 ч не трогает', () => {
  const db = fresh();
  const dataDir = fs.mkdtempSync(path.join(tmp, 'data-'));
  const id = mk(db);
  const dir = path.join(dataDir, 'migrations', String(id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.json'), '{}');
  const t0 = Date.parse(jobs.getJob(db, id).created_at.replace(' ', 'T') + 'Z');
  jobs.purgeStale(db, t0 + 23 * 3600e3, dataDir);
  assert.equal(jobs.getJob(db, id).status, 'connected');
  assert.equal(jobs.jobToken(db, id), TOKEN);
  assert.ok(fs.existsSync(dir));
  jobs.purgeStale(db, t0 + 24 * 3600e3 + 1000, dataDir);
  const j = jobs.getJob(db, id);
  assert.equal(j.status, 'cancelled');
  assert.equal(jobs.jobToken(db, id), null);
  assert.equal(fs.existsSync(dir), false);
});

test('setStatus из неподходящего статуса — false, статус прежний', () => {
  const db = fresh();
  const id = mk(db);
  jobs.setStatus(db, id, ['connected'], 'loading');
  assert.equal(jobs.setStatus(db, id, ['exporting'], 'planned'), false);
  assert.equal(jobs.getJob(db, id).status, 'loading');
  assert.deepEqual(
    jobs.resumeAfterRestart(db).map(j => j.id),
    [id],
  );
});

test('updateJob пишет JSON-поля; mapSet не затирает живую запись', () => {
  const db = fresh();
  const id = mk(db);
  jobs.updateJob(db, id, { settings_json: { loose: true }, error: 'x' });
  assert.deepEqual(JSON.parse(jobs.getJob(db, id).settings_json), { loose: true });
  const stage = db.prepare('SELECT id FROM stages LIMIT 1').pluck().get();
  const dealId = Number(db.prepare("INSERT INTO deals (name,stage_id) VALUES ('d',?)").run(stage).lastInsertRowid);
  const dealId2 = Number(db.prepare("INSERT INTO deals (name,stage_id) VALUES ('d2',?)").run(stage).lastInsertRowid);
  assert.equal(jobs.mapGet(db, 'deal', '77'), undefined);
  jobs.mapSet(db, 'deal', '77', dealId, { jobId: id });
  assert.equal(jobs.mapGet(db, 'deal', '77'), dealId);
  jobs.mapSet(db, 'deal', '77', dealId2, { jobId: id + 1 });
  assert.equal(jobs.mapGet(db, 'deal', '77'), dealId);
  db.prepare("UPDATE deals SET deleted_at=datetime('now') WHERE id=?").run(dealId);
  jobs.mapSet(db, 'deal', '77', dealId2, { jobId: id + 1, merged: 1, reason: 'r' });
  assert.equal(jobs.mapGet(db, 'deal', '77'), dealId2);
});

function jobWithDir(db) {
  const dataDir = fs.mkdtempSync(path.join(tmp, 'data-'));
  const id = mk(db);
  const dir = path.join(dataDir, 'migrations', String(id));
  fs.mkdirSync(dir, { recursive: true });
  return { id, dir, dataDir };
}
const created = (db, id) => Date.parse(jobs.getJob(db, id).created_at.replace(' ', 'T') + 'Z');

test('purgeStale: paused_auth считается от updated_at', () => {
  const db = fresh();
  const { id, dir, dataDir } = jobWithDir(db);
  jobs.setStatus(db, id, ['connected'], 'paused_auth');
  const t0 = Date.parse(jobs.getJob(db, id).updated_at.replace(' ', 'T') + 'Z');
  jobs.purgeStale(db, t0 + 23 * 3600e3, dataDir);
  assert.equal(jobs.getJob(db, id).status, 'paused_auth');
  assert.ok(fs.existsSync(dir));
  jobs.purgeStale(db, t0 + 24 * 3600e3 + 1000, dataDir);
  assert.equal(jobs.getJob(db, id).status, 'cancelled');
  assert.equal(jobs.jobToken(db, id), null);
  assert.equal(fs.existsSync(dir), false);
});

test('purgeStale: задание, ушедшее в loading между выборкой и отменой, не трогается', () => {
  const db = fresh();
  const { id, dir, dataDir } = jobWithDir(db);
  jobs.setStatus(db, id, ['connected'], 'planned');
  const t0 = created(db, id);
  const purged = jobs.purgeStale(db, t0 + 25 * 3600e3, dataDir, {
    afterSelect: () => jobs.setStatus(db, id, ['planned'], 'loading'),
  });
  assert.deepEqual(purged, []);
  assert.equal(jobs.getJob(db, id).status, 'loading');
  assert.equal(jobs.jobToken(db, id), TOKEN);
  assert.ok(fs.existsSync(dir));
});

test('updateJob со status бросает, статус не меняется', () => {
  const db = fresh();
  const id = mk(db);
  assert.throws(() => jobs.updateJob(db, id, { status: 'done' }));
  assert.equal(jobs.getJob(db, id).status, 'connected');
});

test('getJob, activeJob, resumeAfterRestart не читают токен: его читает только jobToken', () => {
  const db = fresh();
  const id = mk(db);
  for (const row of [jobs.getJob(db, id), jobs.activeJob(db)]) {
    assert.equal('token' in row, false);
    assert.equal(JSON.stringify(row).includes(TOKEN), false);
    assert.equal(row.id, id);
    assert.equal(row.account_url, 'https://a.amocrm.ru');
  }
  jobs.setStatus(db, id, ['connected'], 'exporting');
  const resumed = jobs.resumeAfterRestart(db);
  assert.deepEqual(
    resumed.map(j => j.id),
    [id],
  );
  assert.equal('token' in resumed[0], false);
  assert.equal(jobs.jobToken(db, id), TOKEN);
});

test('saveToken пишет новый токен только в paused_auth', () => {
  const db = fresh();
  const id = mk(db);
  assert.equal(jobs.saveToken(db, id, 'new-token', ['paused_auth']), false);
  assert.equal(jobs.jobToken(db, id), TOKEN);
  jobs.setStatus(db, id, ['connected'], 'paused_auth');
  assert.equal(jobs.saveToken(db, id, 'new-token', ['paused_auth']), true);
  assert.equal(jobs.jobToken(db, id), 'new-token');
});

test('removeJobDir: папка задания по целому номеру, чужой путь не удаляется', () => {
  const dataDir = fs.mkdtempSync(path.join(tmp, 'data-'));
  const dir = path.join(dataDir, 'migrations', '7');
  fs.mkdirSync(path.join(dir, 'p1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'p1', 'leads.json'), '[]');
  const outside = path.join(dataDir, 'keep');
  fs.mkdirSync(outside);
  assert.equal(jobs.jobDir(dataDir, 7), dir);
  for (const bad of ['../keep', '7/../../keep', 0, -1, 1.5, '', null, undefined, NaN, '7a']) {
    assert.throws(() => jobs.removeJobDir(dataDir, bad), /номер задания/, String(bad));
  }
  assert.ok(fs.existsSync(outside));
  jobs.removeJobDir(dataDir, 7);
  assert.equal(fs.existsSync(dir), false);
  jobs.removeJobDir(dataDir, 7); // второй раз — без ошибки
});

test('M2: failed_export не живое, держит токен и папку; purgeStale через 24 ч от updated_at стирает их', () => {
  const db = fresh();
  const { id, dir, dataDir } = jobWithDir(db);
  jobs.setStatus(db, id, ['connected'], 'exporting');
  assert.equal(jobs.setStatus(db, id, ['exporting'], 'failed_export'), true);
  assert.equal(jobs.jobToken(db, id), TOKEN, 'токен остаётся для повтора');
  assert.equal(jobs.getJob(db, id).finished_at, null);
  assert.equal(jobs.LIVE_STATUSES.includes('failed_export'), false);
  assert.equal(jobs.activeJob(db), undefined);
  const t0 = Date.parse(jobs.getJob(db, id).updated_at.replace(' ', 'T') + 'Z');
  jobs.purgeStale(db, t0 + 23 * 3600e3, dataDir);
  assert.equal(jobs.getJob(db, id).status, 'failed_export');
  assert.ok(fs.existsSync(dir));
  jobs.purgeStale(db, t0 + 24 * 3600e3 + 1000, dataDir);
  assert.equal(jobs.getJob(db, id).status, 'cancelled');
  assert.equal(jobs.jobToken(db, id), null);
  assert.equal(fs.existsSync(dir), false);
});

test('M2: таблица со старым ограничением статусов пересобирается и принимает failed_export, данные целы', () => {
  const db = createDb(path.join(fs.mkdtempSync(path.join(tmp, 'db-')), 'x.db'));
  db.exec(`CREATE TABLE migration_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER, account_url TEXT NOT NULL DEFAULT '',
      account_name TEXT NOT NULL DEFAULT '', token TEXT,
      status TEXT NOT NULL DEFAULT 'connected' CHECK(status IN
        ('connected','exporting','planned','loading','done','paused_auth','failed','cancelled')),
      settings_json TEXT NOT NULL DEFAULT '{}', progress_json TEXT NOT NULL DEFAULT '{}',
      report_json TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')), exported_at TEXT, finished_at TEXT, seen_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO migration_jobs (id, account_url, token, status, progress_json) VALUES (7, 'https://a.amocrm.ru', 'T', 'exporting', '{"x":1}');`);
  jobs.createMigrationTables(db);
  jobs.createMigrationTables(db);
  assert.equal(jobs.setStatus(db, 7, ['exporting'], 'failed_export'), true);
  const j = jobs.getJob(db, 7);
  assert.equal(j.status, 'failed_export');
  assert.equal(j.progress_json, '{"x":1}');
  assert.equal(jobs.jobToken(db, 7), 'T');
  assert.ok(mk(db) > 7, 'счётчик номеров не сброшен');
});

// final-review M3: стёртый токен не лежит в файлах базы — ни в освобождённом месте страницы, ни в старых кадрах WAL
const bytesOnDisk = db =>
  [db.name, `${db.name}-wal`]
    .filter(f => fs.existsSync(f))
    .map(f => fs.readFileSync(f).toString('latin1'))
    .join('');

for (const [what, wipe] of [
  ['wipeToken', (db, id) => jobs.wipeToken(db, id)],
  ['setStatus → cancelled', (db, id) => jobs.setStatus(db, id, ['exporting'], 'cancelled')],
  ['purgeStale', db => jobs.purgeStale(db, Date.now() + 48 * 3600e3, null)],
]) {
  test(`M3: ${what} — токена нет в файле базы и в WAL`, () => {
    const db = fresh();
    assert.equal(db.pragma('secure_delete', { simple: true }), 2, 'secure_delete=FAST на подключении CRM');
    // прежние задания рядом на той же странице: без secure_delete копия строки с токеном остаётся в свободном месте
    for (let k = 0; k < 2; k++) jobs.setStatus(db, mk(db, { token: 'other' }), ['connected'], 'cancelled');
    const id = mk(db);
    jobs.setStatus(db, id, ['connected'], 'exporting');
    // ход выгрузки переписывает строку задания, пока токен в ней; потом строка сжимается
    for (let i = 0; i < 5; i++) jobs.updateJob(db, id, { progress_json: { step: i, pad: 'x'.repeat(300 + i) } });
    jobs.updateJob(db, id, { progress_json: {} });
    if (what === 'purgeStale') jobs.setStatus(db, id, ['exporting'], 'failed_export');
    assert.ok(bytesOnDisk(db).includes(TOKEN), 'до стирания токен на диске есть (проверка видит его)');
    wipe(db, id);
    assert.equal(jobs.jobToken(db, id), null);
    assert.equal(bytesOnDisk(db).includes(TOKEN), false);
    db.close();
  });
}

test('M3: dropWal внутри транзакции ничего не делает; занятая база — сразу false, без ожидания', () => {
  const db = fresh();
  db.exec('BEGIN');
  assert.equal(jobs.dropWal(db), false);
  db.exec('COMMIT');
  const Database = db.constructor;
  const reader = new Database(db.name);
  reader.exec('BEGIN');
  reader.prepare('SELECT COUNT(*) FROM migration_jobs').get();
  mk(db);
  db.pragma('busy_timeout = 5000');
  const t = Date.now();
  assert.equal(jobs.dropWal(db), false);
  assert.ok(Date.now() - t < 1000, 'основной поток не ждёт читателя');
  assert.equal(db.pragma('busy_timeout', { simple: true }), 5000, 'busy_timeout вернулся');
  reader.exec('COMMIT');
  reader.close();
  assert.equal(jobs.dropWal(db), true);
  db.close();
});
