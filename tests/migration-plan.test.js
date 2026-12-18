// Переезд из ОМА: план до переноса (server/migration/plan.js) и сверка после каждой воронки (verify.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from '../server/db.js';
import { registerImportFunctions } from '../server/import/db-functions.js';
import { createMigrationTables } from '../server/migration/jobs.js';
import { loadKeyIndex } from '../server/migration/match.js';
import { loadPipeline, loadLoose } from '../server/migration/load.js';
import { createAmoClient } from '../server/migration/amo-client.js';
import { exportPipeline as exportPipelineOn, exportLoose as exportLooseOn } from '../server/migration/amo-export.js';
import { computePlan } from '../server/migration/plan.js';
import { verifyPipeline } from '../server/migration/verify.js';
import { FAKE_BASE, FAKE_TOKEN, fakeAmoFetch, fakeLookup, roomyStatfs } from './fixtures/amo/fake-amo.mjs';

// место на диске — подделка: тест не зависит от свободного места на машине
const exportPipeline = (client, id, dir, opts = {}) =>
  exportPipelineOn(client, id, dir, { statfs: roomyStatfs, ...opts });
const exportLoose = (client, dir, opts = {}) => exportLooseOn(client, dir, { statfs: roomyStatfs, ...opts });

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'amo');
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), `today-crm-${prefix}-`));
const client = () =>
  createAmoClient({
    baseUrl: FAKE_BASE,
    token: FAKE_TOKEN,
    fetchImpl: fakeAmoFetch(FIX),
    lookup: fakeLookup,
    sleep: async () => {},
  });

async function exportAll() {
  const root = tmp('amo-plan');
  const dirs = { 1: path.join(root, 'p1'), 2: path.join(root, 'p2') };
  await exportPipeline(client(), 1, dirs[1], { files: 'all' });
  await exportPipeline(client(), 2, dirs[2], { files: 'all' });
  const loose = path.join(root, 'loose');
  await exportLoose(client(), loose, {
    files: 'none',
    skipContacts: new Set([11, 12, 13, 14, 15]),
    skipCompanies: new Set([21, 22, 23]),
  });
  return { dirs, loose };
}

function freshDb() {
  const db = createDb(path.join(tmp('plan'), 'crm.db'));
  const ownerId = Number(
    db
      .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Владелец','owner@example.test','x:y',1)")
      .run().lastInsertRowid,
  );
  registerImportFunctions(db, { actor: ownerId, quiet: true });
  createMigrationTables(db);
  return { db, ownerId };
}
const addUser = (db, name) =>
  Number(
    db
      .prepare('INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,1)')
      .run(name, `${name.toLowerCase()}@crm.test`, 'x:y').lastInsertRowid,
  );
const allUsers = db => ({
  1: { mode: 'user', userId: addUser(db, 'Анна') },
  2: { mode: 'user', userId: addUser(db, 'Борис') },
  3: { mode: 'user', userId: addUser(db, 'Вера') },
});
const tables = [
  'contacts',
  'companies',
  'deals',
  'pipelines',
  'custom_fields',
  'users',
  'migration_map',
  'migration_merges',
];
const snapshot = db => ({
  version: db.pragma('data_version', { simple: true }),
  counts: tables.map(t => db.prepare(`SELECT COUNT(*) FROM ${t}`).pluck().get()),
});
const fakeStatfs = free => () => ({ bavail: free, bsize: 1 });

test('план совпадает с переносом: те же склейки, ничего не пишет', async () => {
  const { db, ownerId } = freshDb();
  const users = allUsers(db);
  const { dirs, loose } = await exportAll();
  const settings = { users };
  const before = snapshot(db);
  const plan = computePlan(db, { exportDirs: dirs, looseDir: loose, settings, statfs: fakeStatfs(1e12) });
  assert.deepEqual(snapshot(db), before);
  assert.equal(plan.merges.length, 1);
  assert.equal(plan.merges[0].kind, 'contact');
  assert.equal(plan.merges[0].crmId, null);
  assert.deepEqual(plan.merges[0].srcIds, ['11', '12']);
  assert.deepEqual(plan.merges[0].names, ['Иван Петров', 'Иван Петров']);
  assert.ok(plan.counts.deals >= 4);
  assert.ok(plan.counts.contacts >= 6 && plan.counts.companies >= 1);

  const index = loadKeyIndex(db);
  db.transaction(() => {
    for (const [id, dir] of Object.entries(dirs))
      loadPipeline(db, {
        jobId: 1,
        ownerId,
        exportDir: dir,
        settings,
        index,
        pipeline: { id: Number(id), archive: false },
      });
    loadLoose(db, { jobId: 1, ownerId, exportDir: loose, settings, index });
  })();
  assert.equal(db.prepare('SELECT COUNT(*) FROM migration_merges WHERE job_id=1').pluck().get(), plan.merges.length);
});

test('склейка с записью, уже лежащей в CRM: crmId указан, второй план видит записи первой воронки', async () => {
  const { db, ownerId } = freshDb();
  const users = allUsers(db);
  const { dirs, loose } = await exportAll();
  const first = computePlan(db, { exportDirs: dirs, looseDir: loose, settings: { users }, statfs: fakeStatfs(1e12) });
  // прежний план: контакт 14 «Мария Лукина» заводим в CRM с её телефоном из выгрузки
  const contacts = [dirs[1], dirs[2]].flatMap(d => JSON.parse(fs.readFileSync(path.join(d, 'contacts.json'), 'utf8')));
  const maria = contacts.find(c => c.id === 14);
  const phone = maria.custom_fields_values.find(f => f.field_code === 'PHONE').values[0].value;
  const crmId = Number(
    db.prepare('INSERT INTO contacts (name,phone,owner_id) VALUES (?,?,?)').run('Мария (было)', phone, ownerId)
      .lastInsertRowid,
  );
  const plan = computePlan(db, { exportDirs: dirs, looseDir: loose, settings: { users }, statfs: fakeStatfs(1e12) });
  const hit = plan.merges.find(m => m.crmId === crmId);
  assert.ok(hit, 'склейка с живой записью CRM');
  assert.deepEqual(hit.srcIds, ['14']);
  assert.equal(plan.merges.length, first.merges.length + 1);
  const index = loadKeyIndex(db);
  db.transaction(() => {
    for (const [id, dir] of Object.entries(dirs))
      loadPipeline(db, { jobId: 2, ownerId, exportDir: dir, settings: { users }, index, pipeline: { id: Number(id) } });
    loadLoose(db, { jobId: 2, ownerId, exportDir: loose, settings: { users }, index });
  })();
  assert.equal(db.prepare('SELECT COUNT(*) FROM migration_merges WHERE job_id=2').pluck().get(), plan.merges.length);
});

test('конфликт имени воронки: подсказка «(ОМА)», «(ОМА 2)» и так далее, без учёта регистра и пробелов', async () => {
  const { db } = freshDb();
  const { dirs } = await exportAll();
  db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,5)').run('  продажи ');
  let plan = computePlan(db, { exportDirs: dirs, settings: {}, statfs: fakeStatfs(1e12) });
  assert.deepEqual(plan.nameConflicts, [{ id: 1, name: 'Продажи', suggest: 'Продажи (ОМА)' }]);
  db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,6)').run('Продажи (ОМА)');
  db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,7)').run('Продажи (ОМА 2)');
  plan = computePlan(db, { exportDirs: dirs, settings: {}, statfs: fakeStatfs(1e12) });
  assert.equal(plan.nameConflicts[0].suggest, 'Продажи (ОМА 3)');
});

test('место: файлы ×1.1 плюс запас 50 МБ; не хватает — обе цифры в плане', async () => {
  const { db } = freshDb();
  const { dirs } = await exportAll();
  const plan = computePlan(db, { exportDirs: dirs, settings: {}, statfs: fakeStatfs(1000) });
  assert.ok(plan.counts.files > 0 && plan.counts.fileBytes > 0);
  assert.equal(plan.diskFree, 1000);
  assert.equal(plan.diskNeeded, Math.ceil(plan.counts.fileBytes * 1.1) + 50 * 1024 * 1024);
  assert.ok(plan.diskNeeded > plan.diskFree);
  const real = computePlan(db, { exportDirs: dirs, settings: {}, uploadDir: path.join(tmp('nowhere'), 'a', 'b') });
  assert.ok(real.diskFree > 0);
});

test('сотрудники ОМА без выбора: список с именами', async () => {
  const { db } = freshDb();
  const { dirs } = await exportAll();
  const anna = addUser(db, 'Анна');
  const plan = computePlan(db, {
    exportDirs: dirs,
    settings: { users: { 1: { mode: 'user', userId: anna } } },
    statfs: fakeStatfs(1e12),
  });
  const ids = plan.unmappedUsers.map(u => u.srcId);
  assert.ok(!ids.includes('1'));
  assert.ok(ids.includes('3'));
  assert.equal(plan.unmappedUsers.find(u => u.srcId === '3').name, 'Вера Ким');
});

test('verifyPipeline после переноса: все строки ok, выборка поле в поле', async () => {
  const { db, ownerId } = freshDb();
  const users = allUsers(db);
  const { dirs } = await exportAll();
  const index = loadKeyIndex(db);
  const uploadDir = tmp('uploads');
  db.transaction(() => {
    for (const [id, dir] of Object.entries(dirs))
      loadPipeline(db, {
        jobId: 1,
        ownerId,
        exportDir: dir,
        settings: { users },
        index,
        uploadDir,
        pipeline: { id: Number(id) },
      });
  })();
  for (const [id, dir] of Object.entries(dirs)) {
    const v = verifyPipeline(db, dir, Number(id));
    assert.ok(v.rows.length >= 5);
    assert.deepEqual(
      v.rows.filter(r => !r.ok),
      [],
    );
    assert.ok(v.sample.length > 0);
    assert.ok(
      v.sample.every(s => s.ok === true),
      JSON.stringify(v.sample.filter(s => !s.ok)),
    );
  }
  const v1 = verifyPipeline(db, dirs[1], 1);
  const fields = new Set(v1.sample.map(s => s.field));
  for (const f of ['name', 'price', 'stage', 'responsible', 'Источник']) assert.ok(fields.has(f), f);

  // расхождение видно: правим цену сделки в CRM
  db.prepare("UPDATE deals SET price=1 WHERE name='Сделка 101'").run();
  db.prepare("UPDATE custom_field_values SET value='Другое' WHERE value='Сайт'").run();
  const bad = verifyPipeline(db, dirs[1], 1);
  assert.ok(bad.sample.some(s => !s.ok && s.field === 'price' && s.dealSrcId === '101'));
  assert.ok(bad.sample.some(s => !s.ok && s.field === 'Источник'));
  // сделка удалена из CRM: строка «Сделки» не ok
  db.prepare("UPDATE deals SET deleted_at=datetime('now') WHERE name='Сделка 102'").run();
  assert.ok(verifyPipeline(db, dirs[1], 1).rows.some(r => !r.ok && r.what === 'Сделки'));
});

test('verifyPipeline: пропущенное переносом вложение не считается расхождением', async () => {
  const { db, ownerId } = freshDb();
  const users = allUsers(db);
  const { dirs } = await exportAll();
  const notes = JSON.parse(fs.readFileSync(path.join(dirs[1], 'notes.json'), 'utf8'));
  const att = Object.values(notes)
    .flat()
    .find(n => n.note_type === 'attachment');
  fs.rmSync(path.join(dirs[1], 'files', String(att.id)));
  const index = loadKeyIndex(db);
  const r = db.transaction(() =>
    loadPipeline(db, {
      jobId: 1,
      ownerId,
      exportDir: dirs[1],
      settings: { users },
      index,
      uploadDir: tmp('uploads'),
      pipeline: { id: 1 },
    }),
  )();
  assert.equal(r.skippedCount.file, 1);
  const bare = verifyPipeline(db, dirs[1], 1).rows.find(x => x.what === 'Вложения');
  assert.equal(bare.ok, false);
  const row = verifyPipeline(db, dirs[1], 1, { skippedCount: r.skippedCount }).rows.find(x => x.what === 'Вложения');
  assert.equal(row.ok, true);
  assert.equal(row.skipped, 1);
});

// --- final-review M1: имена воронок внутри одного переезда ---

const renamePipeline = (dir, name) => {
  const file = path.join(dir, 'pipeline.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), name }));
};
const ordered = dirs => [
  { id: 1, dir: dirs[1] },
  { id: 2, dir: dirs[2] },
];

test('M1: две воронки ОМА с одним именем — вторая получает подсказку, хотя в CRM имени нет', async () => {
  const { db } = freshDb();
  const { dirs } = await exportAll();
  renamePipeline(dirs[2], 'продажи ');
  const plan = computePlan(db, { pipelines: ordered(dirs), settings: {}, statfs: fakeStatfs(1e12) });
  assert.deepEqual(plan.nameConflicts, [{ id: 2, name: 'продажи', suggest: 'продажи (ОМА)' }]);
});

test('M1: имя, заданное первой воронке, совпало с именем второй из ОМА — вторая получает подсказку', async () => {
  const { db } = freshDb();
  const { dirs } = await exportAll();
  const settings = { pipelines: [{ id: 1, targetName: 'ПАРТНЁРЫ' }, { id: 2 }] };
  const plan = computePlan(db, { pipelines: ordered(dirs), settings, statfs: fakeStatfs(1e12) });
  assert.deepEqual(plan.nameConflicts, [{ id: 2, name: 'Партнёры', suggest: 'Партнёры (ОМА)' }]);
});

test('M1: имя, заданное вручную, уже занято в CRM — конфликт с explicit, подсказки следующих его учитывают', async () => {
  const { db } = freshDb();
  const { dirs } = await exportAll();
  db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Склад',5)").run();
  db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Партнёры',6)").run();
  const settings = { pipelines: [{ id: 1, targetName: 'склад' }, { id: 2 }] };
  const plan = computePlan(db, { pipelines: ordered(dirs), settings, statfs: fakeStatfs(1e12) });
  assert.deepEqual(plan.nameConflicts, [
    { id: 1, name: 'Продажи', suggest: 'склад (ОМА)', explicit: true },
    { id: 2, name: 'Партнёры', suggest: 'Партнёры (ОМА)' },
  ]);
});

test('M1: createPipeline сравнивает имена как план — без учёта регистра и пробелов по краям', async () => {
  const { createPipeline } = await import('../server/migration/load-deals.js');
  const { db } = freshDb();
  db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('  продажи ',5)").run();
  const pipeline = {
    id: 77,
    name: 'Продажи',
    _embedded: { statuses: [{ id: 1, name: 'Новые', sort: 10, type: 0 }] },
  };
  assert.throws(() => createPipeline(db, { jobId: 1, pipeline, target: {} }), /Воронка «Продажи» уже есть в CRM/);
  const ok = createPipeline(db, { jobId: 1, pipeline, target: { targetName: 'Продажи (ОМА)' } });
  assert.ok(ok.pipelineId > 0);
});
