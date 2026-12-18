// Переезд из ОМА: исполнитель задания (server/migration/runner.js) и поток записи (server/migration-worker.js).
// Выгрузка → план → перенос воронок по одной транзакции → сверка → отчёт → уборка; падение потока, перезапуск, токен
// посреди выгрузки, отмена и общий срок выгрузки, ворота записи и уведомление владельцу.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from '../server/db.js';
import {
  createJob,
  createMigrationTables,
  getJob,
  jobDir,
  jobToken,
  setStatus,
  updateJob,
} from '../server/migration/jobs.js';
import { createAmoClient } from '../server/migration/amo-client.js';
import { FILES_VERSION, exportPipeline } from '../server/migration/amo-export.js';
import { exportDir, startMigrationRunner } from '../server/migration/runner.js';
import { isWriting } from '../server/write-state.js';
import { writerState } from '../server/writer-lock.js';
import { FAKE_BASE, FAKE_TOKEN, fakeAmoFetch, fakeLookup, roomyStatfs } from './fixtures/amo/fake-amo.mjs';

process.env.NODE_ENV = 'test';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'amo');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'today-crm-mig-runner-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const SETTINGS = {
  pipelines: [
    { id: 1, name: 'Продажи', archive: false },
    { id: 2, name: 'Партнёры', archive: true },
  ],
  loose: true,
  files: 'all',
  users: {},
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
// ждать условия не дольше ms: зависший тест падает, а не висит
async function until(check, what, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await wait(5);
  }
}

function fresh() {
  const dataDir = fs.mkdtempSync(path.join(root, 'data-'));
  const db = createDb(path.join(dataDir, 'crm.db'));
  createMigrationTables(db);
  const ownerId = Number(
    db
      .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Владелец','owner@example.test','x:y',1)")
      .run().lastInsertRowid,
  );
  return { db, dataDir, ownerId, uploadDir: path.join(dataDir, 'uploads') };
}

function newJob(env, settings = SETTINGS) {
  const id = createJob(env.db, {
    ownerId: env.ownerId,
    accountUrl: FAKE_BASE,
    accountName: 'Тестовое агентство',
    token: FAKE_TOKEN,
  });
  updateJob(env.db, id, { settings_json: settings });
  return id;
}

// поддельная ОМА на весь тест: один счётчик запросов на все клиенты задания
// down(path) → true: ответ 500 (сбой ОМА); methods — метод и адрес каждого запроса к ОМА
function fakeAmo(opts = {}, { delayMs = 0, down = null } = {}) {
  const counter = {};
  const methods = [];
  const real = fakeAmoFetch(FIX, { counter, ...opts });
  const fake = (url, init) => {
    methods.push({ method: url?.method ?? init?.method ?? 'GET', url: String(url?.url ?? url) });
    if (down?.(new URL(String(url)).pathname)) {
      counter.outage = (counter.outage ?? 0) + 1;
      return new Response('down', { status: 500 });
    }
    return real(url, init);
  };
  const fetchImpl = delayMs
    ? async (url, init) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(init.signal.reason);
          });
        });
        return fake(url, init);
      }
    : fake;
  // фабрика получает от исполнителя fetchImpl и sleep с отменой; подделка подменяет fetch и DNS, паузы — нулевые,
  // но с той же отменой
  const factory = o =>
    createAmoClient({
      ...o,
      fetchImpl: (url, init) => fetchImpl(url, { ...init, signal: o.signal }),
      lookup: fakeLookup,
      sleep: () => o.sleep(0),
    });
  return { counter, factory, methods };
}

const runners = [];
function runner(env, extra = {}) {
  const r = startMigrationRunner({
    db: env.db,
    dataDir: env.dataDir,
    uploadDir: env.uploadDir,
    clientFactory: extra.factory ?? fakeAmo().factory,
    pauseMs: 0,
    // место на диске — подделка: тест не зависит от свободного места на машине
    statfs: roomyStatfs,
    ...extra,
  });
  runners.push(r);
  return r;
}
after(() => runners.forEach(r => r.stop()));

const json = (env, id, field) => JSON.parse(getJob(env.db, id)[field]);
const count = (db, table) => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
const TABLES = [
  'pipelines',
  'stages',
  'deals',
  'contacts',
  'companies',
  'notes',
  'entity_notes',
  'deal_communications',
  'attachments',
  'tasks',
  'deal_stage_history',
  'migration_map',
  'migration_merges',
];
const snapshot = db => Object.fromEntries(TABLES.map(t => [t, count(db, t)]));

async function fullPass(env, extra = {}) {
  const r = runner(env, extra);
  const id = newJob(env, extra.settings);
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  await r.startLoad(id);
  return { r, id };
}

test('полный проход: выгрузка → план → перенос → сверка → отчёт; токен стёрт, папки нет', async () => {
  const env = fresh();
  const { counter, factory } = fakeAmo();
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  let job = getJob(env.db, id);
  assert.equal(job.status, 'planned', job.error);
  assert.ok(job.exported_at);
  const plan = json(env, id, 'progress_json').plan;
  assert.equal(plan.counts.deals, 6);
  assert.equal(plan.unmappedUsers.length, 3);
  assert.ok(fs.existsSync(exportDir(env.dataDir, id, 1)));
  assert.ok(fs.existsSync(exportDir(env.dataDir, id, 'loose')));
  assert.ok(counter.downloads > 0);

  await r.startLoad(id);
  job = getJob(env.db, id);
  assert.equal(job.status, 'done', job.error);
  assert.equal(jobToken(env.db, id), null);
  assert.ok(job.finished_at);
  assert.equal(fs.existsSync(jobDir(env.dataDir, id)), false);
  assert.equal(isWriting(), false);

  const pipes = env.db.prepare('SELECT name,archived_at FROM pipelines ORDER BY id').all();
  assert.deepEqual(
    pipes.map(p => [p.name, p.archived_at !== null]),
    [
      ['Продажи', false],
      ['Партнёры', true],
    ],
  );

  const report = json(env, id, 'report_json');
  assert.equal(report.pipelines.length, 2);
  for (const p of [...report.pipelines, report.loose]) {
    assert.equal(p.state, 'done', p.error);
    assert.ok(p.counts);
    assert.ok(Array.isArray(p.skipped));
    assert.equal(typeof p.skippedCount, 'object');
    assert.ok(p.verify.rows.length > 0);
    assert.deepEqual(
      p.verify.rows.filter(row => !row.ok),
      [],
    );
  }
  assert.equal(
    report.pipelines[0].pipelineId,
    env.db.prepare("SELECT id FROM pipelines WHERE name='Продажи'").pluck().get(),
  );
  assert.equal(report.pipelines[0].counts.deals, 4);
  assert.equal(report.pipelines[1].counts.deals, 2);
  assert.ok(report.pipelines[0].verify.sample.length > 0);
  assert.deepEqual(
    report.unmappedUsers.map(u => u.srcId),
    ['1', '2', '3'],
  );
  assert.equal(report.totals.deals, 6);
  assert.ok(report.totals.contacts > 0);
  assert.equal(report.ok, true);
  assert.match(report.notice, /^Перенесено /);
  // токена нет ни в одном поле задания
  assert.equal(JSON.stringify(getJob(env.db, id)).includes(FAKE_TOKEN), false);
  assert.equal(JSON.stringify(env.db.prepare('SELECT * FROM migration_jobs').all()).includes(FAKE_TOKEN), false);
});

test('поток падает на второй воронке, сервер «перезапущен»: новый исполнитель продолжает со второй, дублей нет', async () => {
  const clean = fresh();
  await fullPass(clean);
  const expected = snapshot(clean.db);

  const env = fresh();
  // halt — как падение всего процесса: исполнитель ничего не пишет после смерти потока
  const r1 = runner(env, {
    hooks: { worker: { exitOn: '2' }, afterWorker: (key, outcome) => (outcome.lost ? 'halt' : undefined) },
  });
  const id = newJob(env);
  await r1.startExport(id);
  await r1.startLoad(id);
  r1.stop();
  assert.equal(getJob(env.db, id).status, 'loading');
  const progress = json(env, id, 'progress_json');
  assert.equal(progress.pipelines['1'].state, 'done');
  assert.ok(progress.pipelines['1'].pipelineId);
  assert.ok(progress.pipelines['1'].counts);
  assert.notEqual(progress.pipelines['2'].state, 'done');
  assert.equal(env.db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='Продажи'").pluck().get(), 1);
  assert.equal(env.db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='Партнёры'").pluck().get(), 0);
  assert.equal(isWriting(), false);
  // выгрузка перенесённой воронки стёрта, остальное ждёт
  assert.equal(fs.existsSync(exportDir(env.dataDir, id, 1)), false);
  assert.ok(fs.existsSync(exportDir(env.dataDir, id, 2)));

  const r2 = runner(env); // при старте — resumeAfterRestart
  await r2.idle();
  const job = getJob(env.db, id);
  assert.equal(job.status, 'done', job.error);
  assert.deepEqual(snapshot(env.db), expected);
  const report = json(env, id, 'report_json');
  assert.deepEqual(
    report.pipelines.map(p => p.state),
    ['done', 'done'],
  );
  assert.equal(fs.existsSync(jobDir(env.dataDir, id)), false);
});

test('поток упал без перезапуска сервера: воронка с ошибкой, остальные переносятся, задание заканчивается', async () => {
  const env = fresh();
  const r = runner(env, { hooks: { worker: { exitOn: '1' } } });
  const id = newJob(env);
  await r.startExport(id);
  await r.startLoad(id);
  const job = getJob(env.db, id);
  assert.equal(job.status, 'done', job.error);
  assert.equal(jobToken(env.db, id), null);
  const report = json(env, id, 'report_json');
  assert.equal(report.pipelines[0].state, 'error');
  assert.match(report.pipelines[0].error, /из этой воронки ничего не записано/i);
  assert.equal(report.pipelines[1].state, 'done');
  assert.equal(report.loose.state, 'done');
  assert.equal(report.ok, false);
  assert.equal(report.totals.failed, 1);
  assert.equal(env.db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='Продажи'").pluck().get(), 0);
  assert.equal(fs.existsSync(jobDir(env.dataDir, id)), false);
  assert.equal(isWriting(), false);
});

test('ошибка в транзакции воронки: откат целиком, текст ошибки в отчёте', async () => {
  const env = fresh();
  const r = runner(env, { hooks: { worker: { throwOn: '2' } } });
  const id = newJob(env);
  await r.startExport(id);
  await r.startLoad(id);
  const report = json(env, id, 'report_json');
  assert.equal(report.pipelines[1].state, 'error');
  assert.match(report.pipelines[1].error, /тестовая ошибка/);
  assert.equal(env.db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='Партнёры'").pluck().get(), 0);
  assert.equal(
    env.db.prepare("SELECT COUNT(*) FROM migration_map WHERE kind='stage' AND src_id LIKE '2:%'").pluck().get(),
    0,
  );
});

test('AmoAuthError посреди выгрузки → paused_auth; setToken → выгрузка с места, файлы второй раз не качаются', async () => {
  const clean = fresh();
  const cleanAmo = fakeAmo();
  await fullPass(clean, { factory: cleanAmo.factory });

  const env = fresh();
  let failing = true;
  const { counter, factory } = fakeAmo({ authFail: p => failing && p === '/api/v4/leads/pipelines/2' });
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  let job = getJob(env.db, id);
  assert.equal(job.status, 'paused_auth');
  assert.match(job.error, /токен/);
  assert.equal(job.error.includes(FAKE_TOKEN), false);
  assert.ok(counter.downloads > 0, 'файлы первой воронки скачаны до паузы');
  assert.equal(json(env, id, 'progress_json').pipelines['1'].state, 'exported');

  failing = false;
  assert.equal(await r.setToken(id, ''), false);
  await r.setToken(id, FAKE_TOKEN);
  job = getJob(env.db, id);
  assert.equal(job.status, 'planned', job.error);
  assert.equal(job.error, '');
  assert.equal(counter.downloads, cleanAmo.counter.downloads, 'каждый файл скачан один раз');
  assert.equal(counter.byPath['/api/v4/leads/pipelines/1'], 1, 'готовая воронка второй раз не выгружалась');

  await r.startLoad(id);
  job = getJob(env.db, id);
  assert.equal(job.status, 'done', job.error);
  assert.equal(jobToken(env.db, id), null);
  assert.deepEqual(snapshot(env.db), snapshot(clean.db));
});

test('отмена во время выгрузки останавливает её между запросами: папки и токена нет', async () => {
  const env = fresh();
  const { counter, factory } = fakeAmo({}, { delayMs: 15 });
  const r = runner(env, { factory });
  const id = newJob(env);
  const run = r.startExport(id);
  await until(() => counter.total >= 5, 'пять запросов');
  const before = Date.now();
  assert.equal(r.cancel(id), true);
  await run;
  assert.ok(Date.now() - before < 1000, 'отмена не ждёт конца выгрузки');
  const seen = counter.total;
  await wait(100);
  assert.equal(counter.total, seen, 'после отмены запросов нет');
  assert.ok(seen <= 7, `запросов после отмены не больше одного-двух: ${seen}`);
  assert.equal(getJob(env.db, id).status, 'cancelled');
  assert.equal(jobToken(env.db, id), null);
  assert.equal(fs.existsSync(jobDir(env.dataDir, id)), false);
});

test('выгрузка дольше общего срока → failed_export с понятным текстом; выгрузка и токен остаются до отмены', async () => {
  const env = fresh();
  const { factory } = fakeAmo({}, { delayMs: 20 });
  const r = runner(env, { factory, exportLimitMs: 150 });
  const id = newJob(env);
  await r.startExport(id);
  const job = getJob(env.db, id);
  assert.equal(job.status, 'failed_export');
  assert.match(job.error, /срок/);
  assert.equal(jobToken(env.db, id), FAKE_TOKEN);
  assert.ok(fs.existsSync(jobDir(env.dataDir, id)), 'выгрузка на диске');
  assert.equal(r.cancel(id), true);
  assert.equal(getJob(env.db, id).status, 'cancelled');
  assert.equal(jobToken(env.db, id), null);
  assert.equal(fs.existsSync(jobDir(env.dataDir, id)), false);
});

test('отмена во время переноса: текущая воронка дописывается, следующие нет, задание отменено', async () => {
  const env = fresh();
  const r = runner(env, { hooks: { worker: { sleepMs: 400, sleepOn: '1' } } });
  const id = newJob(env);
  await r.startExport(id);
  const run = r.startLoad(id);
  await until(() => isWriting(), 'isWriting()');
  assert.equal(r.cancel(id), true);
  await run;
  const job = getJob(env.db, id);
  assert.equal(job.status, 'cancelled');
  assert.equal(jobToken(env.db, id), null);
  assert.equal(env.db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='Продажи'").pluck().get(), 1);
  assert.equal(env.db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='Партнёры'").pluck().get(), 0);
  const report = json(env, id, 'report_json');
  assert.equal(report.cancelled, true);
  assert.equal(report.pipelines[0].state, 'done');
  assert.equal(fs.existsSync(jobDir(env.dataDir, id)), false);
  assert.equal(isWriting(), false);
});

test('имя занято: targetName из настроек, без него — подсказка плана', async () => {
  const env = fresh();
  env.db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Продажи',5),('Партнёры',6)").run();
  const settings = {
    ...SETTINGS,
    loose: false,
    pipelines: [
      { id: 1, name: 'Продажи', archive: false },
      { id: 2, name: 'Партнёры', archive: false, targetName: 'Партнёры из ОМА' },
    ],
  };
  const { id } = await fullPass(env, { settings });
  assert.equal(getJob(env.db, id).status, 'done');
  const names = env.db.prepare('SELECT name FROM pipelines ORDER BY id').pluck().all();
  assert.deepEqual(names.slice(-2), ['Продажи (ОМА)', 'Партнёры из ОМА']);
  const report = json(env, id, 'report_json');
  assert.equal(report.loose, null);
  // в отчёте — имя, под которым воронка правда легла (подсказка плана тоже)
  assert.deepEqual(
    report.pipelines.map(p => p.targetName),
    ['Продажи (ОМА)', 'Партнёры из ОМА'],
  );
});

// ── доработка 1 ──

const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'));
const writeJson = (dir, name, data) => fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data));
const phoneField = value => ({
  field_id: 511,
  field_code: 'PHONE',
  field_name: 'Телефон',
  values: [{ value, enum_code: 'WORK' }],
});
const emailField = value => ({
  field_id: 512,
  field_code: 'EMAIL',
  field_name: 'Email',
  values: [{ value, enum_code: 'WORK' }],
});
function setContact(dir, id, fields) {
  const list = readJson(dir, 'contacts');
  const c = list.find(x => x.id === id);
  assert.ok(c, `контакт ${id} в ${dir}`);
  c.custom_fields_values = fields;
  c._embedded = { companies: [] };
  writeJson(dir, 'contacts', list);
}

test('план считает склейки в порядке настроек [2, 1] — те же, что записал перенос', async () => {
  const env = fresh();
  const settings = { ...SETTINGS, loose: false, pipelines: [SETTINGS.pipelines[1], SETTINGS.pipelines[0]] };
  const r = runner(env);
  const id = newJob(env, settings);
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  // A (воронка 1) — телефон, C (воронка 1) — почта, B (воронка 2) — оба. Порядок 1, 2: A и C разные, B склеится с A.
  // Порядок 2, 1: B первым, к нему приходят и A, и C — склейка из трёх записей
  const p1 = exportDir(env.dataDir, id, 1);
  const p2 = exportDir(env.dataDir, id, 2);
  setContact(p1, 11, [phoneField('+7 (911) 555-00-01')]);
  setContact(p1, 12, [emailField('triple@example.test')]);
  setContact(p2, 14, [phoneField('+7 (911) 555-00-01'), emailField('triple@example.test')]);
  await r.startExport(id); // план заново по исправленной выгрузке
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  const planned = json(env, id, 'progress_json')
    .plan.merges.map(m => [m.kind, m.srcIds.join(',')])
    .sort();
  await r.startLoad(id);
  assert.equal(getJob(env.db, id).status, 'done', getJob(env.db, id).error);
  const loaded = env.db
    .prepare('SELECT kind,src_ids_json FROM migration_merges WHERE job_id=?')
    .all(id)
    .map(m => [m.kind, JSON.parse(m.src_ids_json).join(',')])
    .sort();
  assert.ok(
    loaded.some(([kind, ids]) => kind === 'contact' && ids === '11,12,14'),
    JSON.stringify(loaded),
  );
  assert.deepEqual(planned, loaded);
});

test('второе задание по уже перенесённым воронкам — в те же воронки, ничего нового, в уведомлении 0', async () => {
  const env = fresh();
  await fullPass(env);
  const before = snapshot(env.db);
  const names = env.db.prepare('SELECT id,name,archived_at FROM pipelines ORDER BY id').all();
  const r = runner(env);
  const id = newJob(env);
  await r.startExport(id);
  assert.deepEqual(json(env, id, 'progress_json').plan.nameConflicts, [], 'перенесённая воронка — не конфликт имён');
  await r.startLoad(id);
  const job = getJob(env.db, id);
  assert.equal(job.status, 'done', job.error);
  const after = snapshot(env.db);
  for (const t of ['pipelines', 'stages', 'deals', 'contacts', 'companies', 'notes', 'tasks', 'deal_stage_history'])
    assert.equal(after[t], before[t], t);
  assert.deepEqual(env.db.prepare('SELECT id,name,archived_at FROM pipelines ORDER BY id').all(), names);
  const report = json(env, id, 'report_json');
  assert.equal(report.totals.deals, 0);
  assert.equal(report.totals.dealsReused, 6);
  assert.deepEqual(
    report.pipelines.map(p => [p.state, p.dealsReused]),
    [
      ['done', 4],
      ['done', 2],
    ],
  );
  assert.match(report.notice, /^Перенесено 0 сделок/);
});

// загрузка таблиц на той же базе (как в tests/import-pool.test.js)
async function importSetup(env) {
  const { usePolicyDb, importGrant } = await import('../server/access/policy.js');
  const { addRows, createPlan, getPlan } = await import('../server/import/plans.js');
  const { createImportPool } = await import('../server/import-pool.js');
  usePolicyDb(env.db);
  const role = env.db.prepare("SELECT id FROM roles WHERE kind='owner'").pluck().get();
  const admin = Number(
    env.db
      .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Агент','agent@example.test','x',?)")
      .run(role).lastInsertRowid,
  );
  const pid = Number(env.db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Пул',9)").run().lastInsertRowid);
  env.db
    .prepare("INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,'База','#aaa',0,'active')")
    .run(pid);
  const settings = { pipeline: 'Пул', deal_name: '{Название}', stage: { column: 'Этап', map: {}, default: 'База' } };
  const planId = createPlan(env.db, admin, 'new_deals', settings);
  addRows(
    env.db,
    planId,
    admin,
    Array.from({ length: 50 }, (_, i) => ({ Название: `Загрузка ${i}`, Этап: '' })),
  );
  const job = {
    kind: 'new_deals',
    planId,
    settings,
    grant: importGrant({ user: { id: admin }, via: 'mcp' }),
    columns: JSON.parse(getPlan(env.db, planId, admin).columns_json),
    rowsCount: 50,
    apply: true,
  };
  const pool = createImportPool({ db: env.db, pauseMs: 0 });
  const status = () => env.db.prepare('SELECT status FROM import_plans WHERE id=?').pluck().get(planId);
  return { pool, job, status };
}

test('гонка A: применение загрузки ждёт транзакцию воронки и проходит после, воронка готова', async () => {
  const env = fresh();
  const imp = await importSetup(env);
  const r = runner(env, { importPool: imp.pool, hooks: { worker: { sleepMs: 700, sleepOn: '1' } } });
  const id = newJob(env, { ...SETTINGS, loose: false, pipelines: [SETTINGS.pipelines[0]] });
  await r.startExport(id);
  const run = r.startLoad(id);
  await until(() => r.writing(), 'переезд пишет');
  const applied = imp.pool.run(imp.job);
  await wait(200);
  assert.notEqual(imp.status(), 'applying', 'применение не начинается, пока пишет переезд');
  assert.equal(r.writing(), true);
  await run;
  const result = await applied;
  assert.equal(result.committed, true);
  assert.equal(imp.status(), 'applied');
  assert.equal(getJob(env.db, id).status, 'done', getJob(env.db, id).error);
  assert.equal(json(env, id, 'report_json').pipelines[0].state, 'done');
  assert.equal(isWriting(), false);
});

test('гонка B: воронка ждёт применение загрузки (даже без importPool у исполнителя) и ложится после', async () => {
  const env = fresh();
  const imp = await importSetup(env);
  const r = runner(env); // без importPool: исключает только общий замок писателя
  const id = newJob(env, { ...SETTINGS, loose: false, pipelines: [SETTINGS.pipelines[0]] });
  await r.startExport(id);
  const applied = imp.pool.run({ ...imp.job, test: { sleepMs: 700 } });
  await until(() => imp.status() === 'applying', 'применение');
  const run = r.startLoad(id);
  await wait(200);
  assert.equal(r.writing(), false, 'поток переезда не стартует, пока пишет загрузка');
  assert.equal((await applied).committed, true);
  await run;
  assert.equal(getJob(env.db, id).status, 'done', getJob(env.db, id).error);
  assert.equal(json(env, id, 'report_json').pipelines[0].state, 'done');
  assert.equal(isWriting(), false);
});

test('«database is locked» в воронке — один повтор, воронка ложится', async () => {
  const env = fresh();
  const r = runner(env, { hooks: { worker: { lockedOnce: '1' } } });
  const id = newJob(env, { ...SETTINGS, loose: false });
  await r.startExport(id);
  await r.startLoad(id);
  const report = json(env, id, 'report_json');
  assert.deepEqual(
    report.pipelines.map(p => p.state),
    ['done', 'done'],
  );
});

test('отмена во время расчёта плана останавливает поток сразу', async () => {
  const env = fresh();
  const r = runner(env, { hooks: { worker: { planSleepMs: 5000 } } });
  const id = newJob(env);
  const run = r.startExport(id);
  await until(() => json(env, id, 'progress_json').phase === 'plan', 'расчёт плана');
  await wait(50);
  const before = Date.now();
  assert.equal(r.cancel(id), true);
  await run;
  assert.ok(Date.now() - before < 1000, `отмена ждала ${Date.now() - before} мс`);
  assert.equal(getJob(env.db, id).status, 'cancelled');
  assert.equal(fs.existsSync(jobDir(env.dataDir, id)), false);
});

// ── доработка 2 ──

test('N1: расчёт загрузки (без замка) закончился посреди воронки — isWriting() остаётся true до конца воронки', async () => {
  const env = fresh();
  const imp = await importSetup(env);
  const r = runner(env, { importPool: imp.pool, hooks: { worker: { sleepMs: 1200, sleepOn: '1' } } });
  const id = newJob(env, { ...SETTINGS, loose: false, pipelines: [SETTINGS.pipelines[0]] });
  await r.startExport(id);
  const run = r.startLoad(id);
  await until(() => r.writing(), 'переезд пишет');
  const computed = await imp.pool.run({ ...imp.job, apply: false });
  assert.ok(computed.summary);
  assert.equal(r.writing(), true, 'воронка ещё пишет');
  assert.equal(isWriting(), true, 'флаг ворот не сброшен расчётом');
  assert.equal(writerState().holder, 'migration');
  await run;
  assert.equal(getJob(env.db, id).status, 'done', getJob(env.db, id).error);
  assert.equal(isWriting(), false);
  assert.equal(writerState().holder, null);
});

test('отмена, пока перенос ждёт замок писателя: воронка не переносится, задание отменено сразу после замка', async () => {
  const env = fresh();
  const imp = await importSetup(env);
  const r = runner(env); // без importPool: ждёт именно замок писателя
  const id = newJob(env, { ...SETTINGS, loose: false, pipelines: [SETTINGS.pipelines[0]] });
  await r.startExport(id);
  const applied = imp.pool.run({ ...imp.job, test: { sleepMs: 700 } });
  await until(() => imp.status() === 'applying', 'применение');
  const run = r.startLoad(id);
  await until(() => writerState().waiting === 1, 'переезд ждёт замок');
  assert.equal(r.cancel(id), true);
  assert.equal((await applied).committed, true);
  await run;
  assert.equal(getJob(env.db, id).status, 'cancelled');
  assert.equal(env.db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='Продажи'").pluck().get(), 0);
  assert.notEqual(json(env, id, 'report_json').pipelines[0].state, 'loading');
  assert.equal(writerState().holder, null);
  assert.equal(isWriting(), false);
});

test('замок писателя отпускается, даже если слушатель «idle» бросил ошибку', async () => {
  const env = fresh();
  const r = runner(env);
  r.onIdle(() => {
    throw new Error('слушатель упал');
  });
  const id = newJob(env, { ...SETTINGS, loose: false, pipelines: [SETTINGS.pipelines[0]] });
  await r.startExport(id);
  await r.startLoad(id);
  assert.equal(writerState().holder, null, 'замок не утёк');
  assert.equal(writerState().waiting, 0);
  assert.equal(isWriting(), false);
});

test('план не уложился — текст про план, а не про перенос воронки', async () => {
  const env = fresh();
  const r = runner(env, { pipelineLimitMs: 300, hooks: { worker: { planSleepMs: 2000 } } });
  const id = newJob(env);
  await r.startExport(id);
  const job = getJob(env.db, id);
  assert.equal(job.status, 'failed_export');
  assert.match(job.error, /План переезда не построился/);
  assert.doesNotMatch(job.error, /воронки не записано|Перенос воронки/);
});

test('ворота записи: POST /api/deals ждёт транзакцию воронки и проходит после; уведомление до seen_at', async () => {
  const { startServer } = await import('./access-helpers.mjs');
  const t = await startServer('mig-runner');
  const { migrationRunner } = await import('../server/index.js');
  const ownerId = t.db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
  const dataDir = path.dirname(t.db.name);
  const target = await t.newPipeline('Рабочая');
  const id = createJob(t.db, { ownerId, accountUrl: FAKE_BASE, accountName: 'А', token: FAKE_TOKEN });
  updateJob(t.db, id, { settings_json: { ...SETTINGS, loose: false, pipelines: [SETTINGS.pipelines[0]] } });
  const client = createAmoClient({
    baseUrl: FAKE_BASE,
    token: FAKE_TOKEN,
    fetchImpl: fakeAmoFetch(FIX),
    lookup: fakeLookup,
    sleep: async () => {},
  });
  await exportPipeline(client, 1, exportDir(dataDir, id, 1), { files: 'none' });
  setStatus(t.db, id, ['connected'], 'planned');

  const before = (await t.call(t.owner, 'GET', '/notifications')).body;
  assert.equal(
    before.some(n => n.id === 'migration'),
    false,
  );

  const run = migrationRunner.startLoad(id, { test: { sleepMs: 800 } });
  await until(() => isWriting(), 'isWriting()');
  let answered = false;
  const post = t.call(t.owner, 'POST', '/deals', { name: 'Во время переезда', stage_id: target.active }).then(r => {
    answered = true;
    return r;
  });
  await wait(300);
  assert.equal(answered, false, 'запись ждёт ворота');
  assert.equal(isWriting(), true);
  await run;
  const created = await post;
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(isWriting(), false);
  assert.equal(getJob(t.db, id).status, 'done');

  const list = (await t.call(t.owner, 'GET', '/notifications')).body;
  const notice = list.find(n => n.id === 'migration');
  assert.ok(notice, JSON.stringify(list));
  assert.equal(notice.title, 'Переезд из ОМА закончен');
  assert.equal(notice.count, 1);
  assert.match(notice.text, /^Перенесено .+склеено/);
  // другой сотрудник уведомления о чужом переезде не видит
  const role = await t.newRole({ rights: ['settings.maintenance'], deal_scope: 'all' });
  const other = await t.newUser(role.id);
  const otherList = (await t.call(await t.login(other.email), 'GET', '/notifications')).body;
  assert.equal(
    otherList.some(n => n.id === 'migration'),
    false,
  );
  updateJob(t.db, id, { seen_at: new Date().toISOString() });
  const later = (await t.call(t.owner, 'GET', '/notifications')).body;
  assert.equal(
    later.some(n => n.id === 'migration'),
    false,
  );
});

test('ОМА отвечает 500 без конца посреди выгрузки → failed_export, выгрузка и токен на месте; повтор продолжает с диска', async () => {
  const clean = fresh();
  const cleanAmo = fakeAmo();
  await fullPass(clean, { factory: cleanAmo.factory });

  const env = fresh();
  let outage = true;
  // ОМА легла, когда вторая воронка уже начата: её первые шаги на диске, файлы первой воронки скачаны
  const { counter, factory } = fakeAmo(
    {},
    { down: p => outage && counter.byPath['/api/v4/leads/pipelines/2'] > 0 && p === '/api/v4/events' },
  );
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  let job = getJob(env.db, id);
  assert.equal(job.status, 'failed_export', job.error);
  assert.match(job.error, /ОМА/);
  assert.equal(job.error.includes(FAKE_TOKEN), false);
  assert.ok(counter.outage >= 6, 'сбой повторялся');
  assert.ok(counter.downloads > 0, 'файлы первой воронки скачаны до сбоя');
  assert.equal(jobToken(env.db, id), FAKE_TOKEN);
  assert.ok(fs.existsSync(exportDir(env.dataDir, id, '1')));
  assert.ok(fs.existsSync(exportDir(env.dataDir, id, '2')));
  assert.equal(json(env, id, 'progress_json').pipelines['1'].state, 'exported');
  assert.equal(await r.startLoad(id), 'failed_export', 'перенос из failed_export не начинается');

  outage = false;
  await r.startExport(id);
  job = getJob(env.db, id);
  assert.equal(job.status, 'planned', job.error);
  assert.equal(job.error, '');
  assert.equal(counter.downloads, cleanAmo.counter.downloads, 'каждый файл скачан один раз');
  assert.equal(counter.byPath['/api/v4/leads/pipelines/1'], 1, 'готовая воронка второй раз не выгружалась');
  assert.equal(counter.byPath['/api/v4/leads/pipelines/2'], 1, 'начатая воронка продолжена с диска');

  await r.startLoad(id);
  job = getJob(env.db, id);
  assert.equal(job.status, 'done', job.error);
  assert.equal(jobToken(env.db, id), null);
  assert.equal(fs.existsSync(jobDir(env.dataDir, id)), false);
  assert.deepEqual(snapshot(env.db), snapshot(clean.db));
});

test('поток плана упал по памяти → failed_export, выгрузка цела; повтор строит план без запросов в ОМА', async () => {
  const env = fresh();
  const { counter, factory } = fakeAmo();
  const hooks = { worker: { planOom: true } };
  const r = runner(env, { factory, memoryMb: 64, hooks });
  const id = newJob(env);
  await r.startExport(id);
  const job = getJob(env.db, id);
  assert.equal(job.status, 'failed_export', job.error);
  assert.match(job.error, /План переезда не построился: на сервере не хватило памяти/);
  assert.equal(jobToken(env.db, id), FAKE_TOKEN);
  for (const key of ['1', '2', 'loose']) assert.ok(fs.existsSync(exportDir(env.dataDir, id, key)), key);

  delete hooks.worker.planOom;
  const seen = counter.total;
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  assert.equal(counter.total, seen, 'выгрузка не повторялась');
});

test('failed_export не держит место — новое задание создаётся, а повтор старого при живом новом не стартует', async () => {
  const env = fresh();
  const { counter, factory } = fakeAmo({}, { down: p => p === '/api/v4/account' });
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'failed_export');
  const other = newJob(env);
  const seen = counter.total;
  assert.equal(await r.startExport(id), 'failed_export');
  assert.equal(counter.total, seen);
  assert.equal(r.cancel(other), true);
  assert.equal(r.cancel(id), true);
  assert.equal(getJob(env.db, id).status, 'cancelled');
  assert.equal(jobToken(env.db, id), null);
});

test('ОМА только читается: полная выгрузка шлёт одни GET', async () => {
  const env = fresh();
  const { methods, counter, factory } = fakeAmo();
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  assert.ok(counter.downloads > 0 && methods.length === counter.total, 'записаны все запросы, со скачиванием файлов');
  assert.deepEqual(
    methods.filter(m => m.method !== 'GET'),
    [],
  );
});

const readDirJson = (env, id, key, name) =>
  JSON.parse(fs.readFileSync(path.join(exportDir(env.dataDir, id, key), name), 'utf8'));

test('файлы: хранилище ОМА отвечает 503, потом ожило → повтор докачивает каждый файл один раз, files_failed пуст', async () => {
  const clean = fresh();
  const cleanAmo = fakeAmo();
  await fullPass(clean, { factory: cleanAmo.factory });

  const env = fresh();
  let down = true;
  const { counter, factory } = fakeAmo({ filesDown: () => down });
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  assert.equal(json(env, id, 'progress_json').pipelines['1'].summary.files_retry, 2);
  assert.equal(counter.downloads, 0);

  down = false;
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  assert.equal(counter.downloads, cleanAmo.counter.downloads, 'каждый файл скачан один раз');
  assert.equal(counter.byPath['/api/v4/leads/pipelines/1'], 1, 'повтор читает шаги с диска');
  for (const key of ['1', '2', 'loose']) {
    assert.deepEqual(readDirJson(env, id, key, 'files_failed.json'), [], key);
    assert.deepEqual(readDirJson(env, id, key, 'files_retry.json'), [], key);
  }
  await r.startLoad(id);
  assert.equal(getJob(env.db, id).status, 'done', getJob(env.db, id).error);
  assert.deepEqual(snapshot(env.db), snapshot(clean.db));
});

test('файлы: 20 временных сбоев подряд → failed_export, воронка не отмечена выгруженной; повтор докачивает', async () => {
  const env = fresh();
  let down = true;
  const { counter, factory } = fakeAmo({ extraFiles: 25, filesDown: () => down });
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  const job = getJob(env.db, id);
  assert.equal(job.status, 'failed_export', job.error);
  assert.match(job.error, /подряд/);
  assert.notEqual(json(env, id, 'progress_json').pipelines['1'].state, 'exported');
  assert.equal(jobToken(env.db, id), FAKE_TOKEN);
  assert.ok(fs.existsSync(exportDir(env.dataDir, id, '1')));

  down = false;
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  assert.equal(counter.downloads, 27, 'каждый файл скачан один раз');
  assert.deepEqual(readDirJson(env, id, '1', 'files_retry.json'), []);
});

test('файлы: в отчёте «не скачались» — и окончательные (404), и временные, что так и не докачались, с причиной', async () => {
  const env = fresh();
  const { factory } = fakeAmo({ failFiles: new Set(['f-103']) });
  const { id } = await fullPass(env, { factory });
  const report = json(env, id, 'report_json');
  assert.equal(report.totals.filesFailed, 1);
  const p1 = report.pipelines.find(p => p.id === 1);
  assert.equal(p1.filesFailed[0].note_id, 5);
  assert.ok(p1.filesFailed[0].error.length > 0);
  assert.match(report.notice, /Не скачались файлы: 1/);

  const env2 = fresh();
  const down = fakeAmo({ filesDown: () => true });
  const { id: id2 } = await fullPass(env2, { factory: down.factory });
  const report2 = json(env2, id2, 'report_json');
  assert.equal(report2.totals.filesFailed, 2);
  assert.match(report2.pipelines.find(p => p.id === 1).filesFailed[0].error, /^ОМА не ответила \(503\)$/);
});

test('I-1: 403 на сведениях одного файла → не paused_auth: выгрузка доходит до плана, перенос — до done, файл в отчёте', async () => {
  const env = fresh();
  const { factory } = fakeAmo({ denyFiles: new Set(['f-103']) });
  const { id } = await fullPass(env, { factory });
  assert.equal(getJob(env.db, id).status, 'done', getJob(env.db, id).error);
  const report = json(env, id, 'report_json');
  assert.equal(report.totals.filesFailed, 1);
  assert.match(report.pipelines.find(p => p.id === 1).filesFailed[0].error, /нет доступа к файлу/);
});

test('отчёт хранит весь список не скачавшихся файлов, не только первые 200; временные помечены', async () => {
  const env = fresh();
  const gone = new Set(Array.from({ length: 210 }, (_, i) => `f-x${i}`));
  const { factory } = fakeAmo({ extraFiles: 210, failFiles: gone });
  const { id } = await fullPass(env, { factory });
  const p1 = json(env, id, 'report_json').pipelines.find(p => p.id === 1);
  assert.equal(p1.filesFailedCount, 210);
  assert.equal(p1.filesFailed.length, 210);
  assert.equal(
    p1.filesFailed.some(f => f.retry),
    false,
  );

  const env2 = fresh();
  const down = fakeAmo({ filesDown: () => true });
  const { id: id2 } = await fullPass(env2, { factory: down.factory });
  const q1 = json(env2, id2, 'report_json').pipelines.find(p => p.id === 1);
  assert.ok(
    q1.filesFailed.every(f => f.retry === true),
    JSON.stringify(q1.filesFailed),
  );
});

test('мало места на диске перед файлом → failed_export с текстом про место; выгрузка и токен целы, повтор доходит до плана', async () => {
  // запас по умолчанию (1 ГБ): MIGRATION_DISK_RESERVE_MB из окружения на время теста снят
  const reserveEnv = process.env.MIGRATION_DISK_RESERVE_MB;
  delete process.env.MIGRATION_DISK_RESERVE_MB;
  try {
    const env = fresh();
    const GB = 1024 ** 3;
    let free = 0.5 * GB;
    const statfs = () => ({ bavail: free / 4096, bsize: 4096, blocks: (10 * GB) / 4096 });
    const { counter, factory } = fakeAmo();
    const r = runner(env, { factory, statfs });
    const id = newJob(env);
    await r.startExport(id);
    let job = getJob(env.db, id);
    assert.equal(job.status, 'failed_export', job.error);
    assert.match(job.error, /^Выгрузка остановилась: на диске CRM мало места \(свободно 512 МБ, /);
    assert.match(job.error, /Освободите место и повторите выгрузку: она продолжится с того же места$/);
    assert.equal(job.error.includes(env.dataDir), false, 'путь на сервере в текст не попадает');
    assert.equal(counter.downloads, 0, 'файлы не качались');
    assert.equal(jobToken(env.db, id), FAKE_TOKEN);
    assert.ok(fs.existsSync(exportDir(env.dataDir, id, '1')));
    assert.equal(json(env, id, 'progress_json').pipelines['1'].state, 'paused');

    free = 5 * GB;
    await r.startExport(id);
    job = getJob(env.db, id);
    assert.equal(job.status, 'planned', job.error);
    assert.equal(job.error, '');
    assert.ok(counter.downloads > 0);
    assert.equal(counter.byPath['/api/v4/leads/pipelines/1'], 1, 'начатая воронка продолжена с диска');
  } finally {
    if (reserveEnv !== undefined) process.env.MIGRATION_DISK_RESERVE_MB = reserveEnv;
  }
});

test('при входе в перенос токен стирается сразу, до первой воронки', async () => {
  const env = fresh();
  const { factory } = fakeAmo();
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'planned');
  assert.equal(jobToken(env.db, id), FAKE_TOKEN);
  const loading = r.startLoad(id);
  assert.equal(getJob(env.db, id).status, 'loading');
  assert.equal(jobToken(env.db, id), null);
  assert.equal(await loading, 'done');
});

test('setToken не принимает токен с кириллицей, пробелом внутри или переводом строки', async () => {
  const env = fresh();
  const r = runner(env);
  const id = newJob(env);
  setStatus(env.db, id, ['connected'], 'paused_auth');
  for (const bad of ['ключ-ОМА', 'abc def', 'abc\ndef', '']) {
    assert.equal(await r.setToken(id, bad), false, JSON.stringify(bad));
    assert.equal(getJob(env.db, id).status, 'paused_auth');
    assert.equal(jobToken(env.db, id), FAKE_TOKEN);
  }
});

test('воронка, выгруженная по прежним правилам скачивания файлов, выгружается заново: готовый JSON не запрашивается', async () => {
  const env = fresh();
  let failing = true;
  const { counter, factory } = fakeAmo({ authFail: p => failing && p === '/api/v4/leads/pipelines/2' });
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'paused_auth');
  // выгрузка воронки 1 — как до FILES_VERSION: без метки правил и со сбоем файла прежних правил
  const progress = json(env, id, 'progress_json');
  delete progress.pipelines['1'].summary.files_version;
  env.db.prepare('UPDATE migration_jobs SET progress_json=? WHERE id=?').run(JSON.stringify(progress), id);
  const dir = exportDir(env.dataDir, id, '1');
  fs.rmSync(path.join(dir, 'files', '5'));
  fs.writeFileSync(
    path.join(dir, 'files_failed.json'),
    JSON.stringify([{ note_id: 5, name: 'contract.pdf', error: 'ОМА 400 на drive-b.amocrm.ru/v1.0/files/null' }]),
  );
  const before = counter.byPath['/v1.0/files/f-103'] ?? 0;

  failing = false;
  await r.setToken(id, FAKE_TOKEN);
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  const p1 = json(env, id, 'progress_json').pipelines['1'];
  assert.equal(p1.summary.files_version, FILES_VERSION);
  assert.equal(p1.summary.files_failed, 0);
  assert.equal(counter.byPath['/v1.0/files/f-103'], before + 1, 'файл прежнего сбоя спрошен снова');
  assert.equal(counter.byPath['/api/v4/leads/pipelines/1'], 1, 'готовый JSON воронки не запрашивался');
});

test('воронка с soft-сбоем файла (files_soft) при следующем проходе выгружается заново и спрашивает файл', async () => {
  const env = fresh();
  let failing = true;
  const { counter, factory } = fakeAmo({ authFail: p => failing && p === '/api/v4/leads/pipelines/2' });
  const r = runner(env, { factory });
  const id = newJob(env);
  await r.startExport(id);
  assert.equal(getJob(env.db, id).status, 'paused_auth');
  const progress = json(env, id, 'progress_json');
  progress.pipelines['1'].summary.files_failed = 1;
  progress.pipelines['1'].summary.files_soft = 1;
  env.db.prepare('UPDATE migration_jobs SET progress_json=? WHERE id=?').run(JSON.stringify(progress), id);
  const dir = exportDir(env.dataDir, id, '1');
  fs.rmSync(path.join(dir, 'files', '5'));
  fs.writeFileSync(
    path.join(dir, 'files_failed.json'),
    JSON.stringify([{ note_id: 5, name: 'contract.pdf', error: 'ОМА: ответ 403', v: FILES_VERSION, soft: true }]),
  );
  const before = counter.byPath['/v1.0/files/f-103'] ?? 0;
  failing = false;
  await r.setToken(id, FAKE_TOKEN);
  assert.equal(getJob(env.db, id).status, 'planned', getJob(env.db, id).error);
  const p1 = json(env, id, 'progress_json').pipelines['1'];
  assert.equal(p1.summary.files_soft, 0);
  assert.equal(p1.summary.files_failed, 0);
  assert.equal(counter.byPath['/v1.0/files/f-103'], before + 1);
});
