// Переезд из ОМА: перенос воронки (server/migration/load.js): воронка и этапы, сделки, история этапов,
// примечания, звонки, файлы, задачи, доступ к воронке сотрудникам с ролью «только назначенные воронки».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from '../server/db.js';
import { registerImportFunctions } from '../server/import/db-functions.js';
import { createMigrationTables, mapGet } from '../server/migration/jobs.js';
import { loadKeyIndex } from '../server/migration/match.js';
import { loadPipeline, loadLoose } from '../server/migration/load.js';
import { createAmoClient } from '../server/migration/amo-client.js';
import { exportPipeline as exportPipelineOn, exportLoose as exportLooseOn } from '../server/migration/amo-export.js';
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

async function exported(pipelineId, files = 'all') {
  const dir = path.join(tmp('amo-export'), 'job');
  await exportPipeline(client(), pipelineId, dir, { files });
  return dir;
}
const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'));
function patchExport(dir, name, edit) {
  const data = readJson(dir, name);
  edit(data);
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data));
}

function freshDb() {
  const db = createDb(path.join(tmp('load'), 'crm.db'));
  const ownerId = Number(
    db
      .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Владелец','owner@example.test','x:y',1)")
      .run().lastInsertRowid,
  );
  registerImportFunctions(db, { actor: ownerId, quiet: true });
  createMigrationTables(db);
  return { db, ownerId };
}
const addUser = (db, name, roleId = 1) =>
  Number(
    db
      .prepare('INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,?)')
      .run(name, `${name.toLowerCase()}@crm.test`, 'x:y', roleId).lastInsertRowid,
  );
const assignedRole = db =>
  Number(
    db
      .prepare(
        "INSERT INTO roles (name,kind,rights_json,deal_scope,pipeline_scope,updated_at) VALUES ('Только свои воронки','staff','[]','own','assigned',1)",
      )
      .run().lastInsertRowid,
  );

// все три сотрудника ОМА → сотрудники CRM «user»
function allUsers(db, ids = {}) {
  const a = ids[1] ?? addUser(db, 'Анна');
  const b = ids[2] ?? addUser(db, 'Борис');
  const v = ids[3] ?? addUser(db, 'Вера');
  return {
    ids: { 1: a, 2: b, 3: v },
    users: { 1: { mode: 'user', userId: a }, 2: { mode: 'user', userId: b }, 3: { mode: 'user', userId: v } },
  };
}

function run(db, ownerId, exportDir, { settings, pipeline, jobId = 1, uploadDir = tmp('uploads'), loose = false }) {
  const index = loadKeyIndex(db);
  const ctx = { jobId, ownerId, exportDir, settings, index, uploadDir, pipeline };
  return db.transaction(() => (loose ? loadLoose(db, ctx) : loadPipeline(db, ctx)))();
}
const pl = (id, extra = {}) => ({ id, archive: false, targetName: undefined, ...extra });
const all = (db, sql, ...a) => db.prepare(sql).all(...a);

test('воронка 1: этапы с видами, сделки на этапах, связи, поля, история, примечания, звонки, файлы, задачи', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1);
  const uploadDir = tmp('uploads');
  const r = run(db, ownerId, dir, { settings: { users }, pipeline: pl(1), uploadDir });

  const pipe = db.prepare("SELECT * FROM pipelines WHERE name='Продажи'").get();
  assert.equal(r.pipelineId, pipe.id);
  assert.equal(pipe.archived_at, null);
  assert.equal(pipe.sort_order, 0);
  // стартовая пустая воронка удалена
  assert.equal(db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='Воронка — новые лиды'").pluck().get(), 0);
  const stages = all(db, 'SELECT name,kind,color FROM stages WHERE pipeline_id=? ORDER BY sort_order', pipe.id);
  assert.deepEqual(
    stages.map(s => [s.name, s.kind]),
    [
      ['Новая', 'active'],
      ['В работе', 'active'],
      ['Успешно', 'won'],
      ['Закрыто', 'lost'],
    ],
  );
  assert.equal(stages[0].color, '#dce7fb');

  const deals = all(db, 'SELECT d.*,s.name stage,s.kind FROM deals d JOIN stages s ON s.id=d.stage_id ORDER BY d.name');
  assert.deepEqual(
    deals.map(d => [d.name, d.stage, d.price]),
    [
      ['Сделка 101', 'Новая', 101000],
      ['Сделка 102', 'В работе', 102000],
      ['Сделка 103', 'Успешно', 103000],
      ['Сделка 104', 'Закрыто', 104000],
    ],
  );
  assert.equal(deals[0].created_at, '2025-10-09 08:55:01');
  // основной контакт и связи: сделка 101 — контакты 11 и 13, компания 21; 102: контакты 12 (склеен с 11) и 13
  const contactOf = src => mapGet(db, 'contact', src);
  assert.equal(deals[0].contact_id, contactOf(11));
  assert.equal(deals[0].company_id, mapGet(db, 'company', 21));
  assert.deepEqual(
    all(db, 'SELECT contact_id FROM deal_contacts WHERE deal_id=? ORDER BY contact_id', deals[1].id)
      .map(x => x.contact_id)
      .sort(),
    [contactOf(12), contactOf(13)].sort(),
  );
  assert.equal(deals[1].contact_id, contactOf(11)); // 12 склеился с 11
  assert.equal(deals[0].owner_id, users[3].userId);
  // свои поля сделки
  const cf = all(
    db,
    `SELECT f.name,v.value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id WHERE v.entity_id=? AND f.entity_type='deal' ORDER BY f.name`,
    deals[0].id,
  );
  assert.deepEqual(
    cf.map(x => [x.name, x.value]),
    [
      ['Бюджет', '150000'],
      ['Источник', 'Сайт'],
    ],
  );
  // запись в истории сделки
  assert.equal(
    db.prepare('SELECT event FROM activity WHERE deal_id=?').pluck().get(deals[0].id),
    'Перенесено из ОМА, сделка #101',
  );
  assert.equal(mapGet(db, 'deal', 101), deals[0].id);
  assert.ok(mapGet(db, 'stage', '1:1001') && mapGet(db, 'stage', '1:142') !== mapGet(db, 'stage', '1:143'));

  // история этапов: у 101 «создана» + дубль статуса, у 103 после событий — прыжок на текущий этап
  const hist = id =>
    all(
      db,
      'SELECT from_stage_name f,to_stage_name t,created_at FROM deal_stage_history WHERE deal_id=? ORDER BY id',
      id,
    );
  assert.deepEqual(
    hist(deals[0].id).map(h => [h.f, h.t]),
    [[null, 'Новая']],
  );
  assert.deepEqual(
    hist(deals[2].id).map(h => [h.f, h.t]),
    [
      [null, 'Новая'],
      ['Новая', 'Успешно'],
    ],
  );
  assert.deepEqual(
    hist(deals[3].id).map(h => [h.f, h.t]),
    [
      [null, 'Новая'],
      ['Новая', 'Закрыто'],
    ],
  );

  // примечания, звонки
  assert.deepEqual(
    all(db, 'SELECT body FROM notes WHERE deal_id=? ORDER BY id', deals[0].id).map(n => n.body),
    ['Позвонить в пятницу'],
  );
  assert.equal(
    all(db, 'SELECT body,direction,kind FROM deal_communications WHERE deal_id=?', deals[0].id)[0].body,
    'Звонок, 60 с',
  );
  assert.equal(
    all(db, 'SELECT body FROM notes WHERE deal_id=?', deals[1].id)
      .map(n => n.body)
      .join('|'),
    'Сделка создана',
  );
  assert.equal(
    all(db, 'SELECT direction FROM deal_communications WHERE deal_id=?', deals[1].id)[0].direction,
    'outgoing',
  );
  // звонки из ОМА — прошлая переписка: прочитаны с даты звонка, входящий не считается новым
  assert.ok(all(db, "SELECT 1 FROM deal_communications WHERE direction='incoming'").length > 0);
  assert.deepEqual(all(db, 'SELECT id FROM deal_communications WHERE seen_at IS NOT created_at'), []);
  assert.equal(
    db
      .prepare(
        "SELECT COUNT(*) FROM deal_communications WHERE deal_id IN (SELECT value FROM json_each(?)) AND direction='incoming' AND seen_at IS NULL",
      )
      .pluck()
      .get(JSON.stringify(deals.map(d => d.id))),
    0,
  );
  assert.equal(all(db, "SELECT body FROM entity_notes WHERE entity_type='company'")[0].body, 'Заметка о компании');
  // файлы: имя из ОМА, случайное имя на диске, права 600
  const files = all(db, 'SELECT * FROM attachments ORDER BY id');
  assert.deepEqual(
    files.map(f => [f.filename, f.entity_type, f.byte_size, f.mime_type]),
    [
      ['contract.pdf', 'deal', 'FILE:f-103'.length, 'application/pdf'],
      [
        'brief.docx',
        'deal',
        'FILE:f-104'.length,
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ],
    ],
  );
  for (const f of files) {
    assert.match(f.stored_name, /^[0-9a-f]{48}$/);
    assert.equal(fs.statSync(path.join(uploadDir, f.stored_name)).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(path.join(uploadDir, f.stored_name), 'utf8').startsWith('FILE:'), true);
  }
  // задачи
  const tasks = all(db, 'SELECT * FROM tasks ORDER BY id');
  assert.equal(tasks.length, 3);
  assert.equal(tasks[0].title, 'Связаться');
  assert.equal(tasks[0].deal_id, deals[0].id);
  assert.equal(
    tasks[0].due_at,
    '2025-10-14T00:00:01.000Z'.replace('00:00:01', new Date(1760400001 * 1000).toISOString().slice(11, 19)),
  );
  assert.equal(tasks[2].contact_id, contactOf(11));
  assert.equal(tasks[0].owner_id, users[1].userId);

  assert.deepEqual(r.counts, {
    deals: 4,
    contacts: 3,
    companies: 1,
    notes: 6,
    calls: 2,
    files: 2,
    tasks: 3,
    history: 7,
  });
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals').pluck().get(), 4);
});

test('задача на весь день и выполненная задача', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'none');
  patchExport(dir, 'tasks', t => {
    t[0].complete_till = 86399 - 3 * 3600 + 86400 * 20000; // конец дня по Москве
    t[1].is_completed = true;
    t[1].updated_at = 1760500000;
    t[1].result = { text: 'Сделано' };
    t[1].duration = 1800;
  });
  run(db, ownerId, dir, { settings: { users }, pipeline: pl(1) });
  const [a, b] = all(db, 'SELECT * FROM tasks ORDER BY id');
  assert.equal(a.all_day, 1);
  assert.equal(a.duration_minutes, 0);
  assert.equal(b.all_day, 0);
  assert.equal(b.duration_minutes, 30);
  assert.equal(b.completed_at, '2025-10-15 03:46:40');
  assert.equal(b.completion_result, 'Сделано');
});

test('archive: воронка сразу в архиве; имя занято и есть targetName — воронка с этим именем; имя занято без него — ошибка', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Продажи',5)").run();
  const dir = await exported(1, 'none');
  assert.throws(() => run(db, ownerId, dir, { settings: { users }, pipeline: pl(1) }), /Продажи/);
  const r = run(db, ownerId, dir, {
    settings: { users },
    pipeline: pl(1, { archive: true, targetName: ' Продажи (ОМА) ' }),
  });
  const row = db.prepare('SELECT * FROM pipelines WHERE id=?').get(r.pipelineId);
  assert.equal(row.name, 'Продажи (ОМА)');
  assert.match(row.archived_at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.equal(row.sort_order, 6); // новая воронка встаёт последней
});

test('доступ к воронке: назначенные воронки открываются тем, у кого в ней сделки (и новым учёткам); остальным нет', async () => {
  const { db, ownerId } = freshDb();
  const role = assignedRole(db);
  const anna = addUser(db, 'Анна'); // роль «владелец»: воронки и так видны
  const vera = addUser(db, 'Вера', role);
  const zed = addUser(db, 'Зед', role); // сделок нет
  const dir = await exported(1, 'none');
  const settings = {
    users: {
      1: { mode: 'user', userId: anna },
      2: { mode: 'create', roleId: role },
      3: { mode: 'user', userId: vera },
    },
  };
  const r = run(db, ownerId, dir, { settings, pipeline: pl(1) });
  const boris = db.prepare("SELECT id FROM users WHERE email='boris@example.test'").pluck().get();
  assert.ok(boris);
  assert.deepEqual(
    all(db, 'SELECT user_id u,pipeline_id p FROM user_pipelines ORDER BY user_id'),
    [
      { u: vera, p: r.pipelineId },
      { u: boris, p: r.pipelineId },
    ].sort((x, y) => x.u - y.u),
  );
  assert.deepEqual(r.opened.map(o => o.userId).sort(), [vera, boris].sort());
  assert.ok(r.opened.every(o => o.pipelineId === r.pipelineId));
  assert.equal(db.prepare('SELECT COUNT(*) FROM user_pipelines WHERE user_id IN (?,?)').pluck().get(anna, zed), 0);
  const journal = all(db, "SELECT event,user_id FROM access_activity WHERE event LIKE '%воронки: +%'");
  assert.equal(journal.length, 2);
  assert.ok(journal.every(j => j.event.includes('Продажи') && j.user_id === ownerId));
});

test('две воронки с общим контактом: его примечания, задачи и звонки не задваиваются', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const settings = { users };
  // контакт 13 — в сделках обеих воронок; примечание 10 (sms) и сделки разные
  const d1 = await exported(1, 'none');
  const d2 = await exported(2, 'none');
  const r1 = run(db, ownerId, d1, { settings, pipeline: pl(1), jobId: 1 });
  const notesAfter1 = db.prepare("SELECT COUNT(*) FROM entity_notes WHERE entity_type='contact'").pluck().get();
  const r2 = run(db, ownerId, d2, { settings, pipeline: pl(2), jobId: 1 });
  assert.notEqual(r1.pipelineId, r2.pipelineId);
  assert.equal(db.prepare("SELECT COUNT(*) FROM entity_notes WHERE body='Привет'").pluck().get(), 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM entity_notes WHERE entity_type='contact'").pluck().get(), notesAfter1);
  assert.equal(r2.counts.notes, 1); // только «Партнёрская сделка»
  assert.equal(db.prepare('SELECT COUNT(*) FROM tasks').pluck().get(), 4); // 3 из первой + «Партнёрская встреча»
  assert.equal(r2.counts.tasks, 1);
  // 142 и 143 есть в обеих воронках: у каждой воронки свои этапы
  assert.equal(db.prepare("SELECT COUNT(*) FROM stages WHERE name='Успешно'").pluck().get(), 2);
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals').pluck().get(), 6);
});

test('номера из примечаний контакта и его сделок — только в пустые «Мобильный» и «Рабочий»', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'none');
  patchExport(dir, 'notes', n => {
    n.leads[0].params.text = 'Звонить +7 (903) 555-66-77 или 8 495 123-45-67';
    n.contacts[0].params.text = 'Второй +7 (916) 000-11-22'; // у контакта 11 телефон уже есть — не затирается
  });
  run(db, ownerId, dir, { settings: { users }, pipeline: pl(1) });
  const c = db.prepare('SELECT phone,work_phone FROM contacts WHERE id=?').get(mapGet(db, 'contact', 11));
  // контакт 11 (основной у сделки 101): мобильный из ОМА остаётся, городской из примечания — в пустой «Рабочий»
  assert.equal(c.phone, '+7 (999) 111-22-33');
  assert.equal(c.work_phone, '+7 (495) 123-45-67');
});

test('файл без выгрузки пропускается; повторный перенос той же выгрузки не задваивает примечания и задачи', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'all');
  fs.rmSync(path.join(dir, 'files', '7'));
  run(db, ownerId, dir, { settings: { users }, pipeline: pl(1, { targetName: 'Продажи 1' }), jobId: 1 });
  assert.equal(db.prepare('SELECT COUNT(*) FROM attachments').pluck().get(), 1);
  run(db, ownerId, dir, { settings: { users }, pipeline: pl(1, { targetName: 'Продажи 2' }), jobId: 2 });
  assert.equal(db.prepare('SELECT COUNT(*) FROM tasks').pluck().get(), 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM notes').pluck().get(), 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM attachments').pluck().get(), 1);
});

test('loadLoose: контакты и компании без сделок, их примечания и задачи; воронки нет', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = path.join(tmp('amo-loose'), 'job');
  await exportLoose(client(), dir, { files: 'none' });
  const r = run(db, ownerId, dir, { settings: { users }, loose: true });
  assert.equal(r.pipelineId, null);
  assert.deepEqual(r.opened, []);
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals').pluck().get(), 0);
  assert.equal(r.counts.deals, 0);
  assert.equal(r.counts.tasks, 3);
  assert.equal(r.counts.notes, 5);
  assert.equal(db.prepare('SELECT COUNT(*) FROM pipelines').pluck().get(), 1); // стартовая воронка не тронута
});

test('I2: повторный loadPipeline той же выгрузки в другой транзакции: сделки, примечания, задачи, файлы не задваиваются', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'all');
  const uploadDir = tmp('uploads');
  const r1 = run(db, ownerId, dir, { settings: { users }, pipeline: pl(1, { targetName: 'П1' }), uploadDir });
  const rows = () =>
    [
      'deals',
      'notes',
      'entity_notes',
      'tasks',
      'attachments',
      'deal_stage_history',
      'deal_contacts',
      'deal_communications',
    ].map(t => db.prepare(`SELECT COUNT(*) FROM ${t}`).pluck().get());
  const before = rows();
  const files = fs.readdirSync(uploadDir).length;
  const r2 = run(db, ownerId, dir, { settings: { users }, pipeline: pl(1, { targetName: 'П2' }), uploadDir, jobId: 2 });
  assert.deepEqual(rows(), before);
  assert.equal(fs.readdirSync(uploadDir).length, files);
  assert.equal(r2.stats.dealsReused, 4);
  assert.equal(r1.stats.dealsReused, 0);
  assert.equal(r2.counts.deals, r1.counts.deals);
  // воронка, уже перенесённая по карте этапов, не создаётся заново — перенос доливает в неё,
  // targetName второго раза не применяется
  assert.equal(r2.pipelineId, r1.pipelineId);
  assert.equal(r2.stats.pipelineReused, true);
  assert.equal(r1.stats.pipelineReused, false);
  assert.equal(db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='П2'").pluck().get(), 0);
  assert.equal(db.prepare('SELECT name FROM pipelines WHERE id=?').pluck().get(r1.pipelineId), 'П1');
});

test('I1: пропущенное не теряется молча: вложения, чужие записи, поля, задачи; номер, занятый другим контактом, — в skipped', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'all');
  fs.rmSync(path.join(dir, 'files', '7'));
  patchExport(dir, 'notes', n => {
    n.leads.push({
      id: 90,
      entity_id: 99999,
      entity_type: 'leads',
      note_type: 'common',
      created_at: 1,
      params: { text: 'x' },
    });
    n.leads.push({
      id: 91,
      entity_id: 101,
      entity_type: 'leads',
      note_type: 'attachment',
      created_at: 1,
      params: { original_name: 'a' },
    });
  });
  patchExport(dir, 'tasks', t =>
    t.push({ id: 90, entity_id: 99999, entity_type: 'leads', text: 'нет', complete_till: 1, created_at: 1 }),
  );
  patchExport(dir, 'leads', l => l[0].custom_fields_values.push({ field_id: 9999, values: [{ value: 'q' }] }));
  // номер из примечания сделки 101 уже у другого контакта
  db.prepare("INSERT INTO contacts (name,phone) VALUES ('Чужой','+7 (903) 555-66-77')").run();
  patchExport(dir, 'notes', n => (n.leads[0].params.text = 'Звонить +7 (903) 555-66-77'));
  patchExport(dir, 'contacts', c => {
    const c11 = c.find(x => x.id === 11);
    c11.custom_fields_values = c11.custom_fields_values.filter(v => v.field_code !== 'PHONE');
    const c12 = c.find(x => x.id === 12);
    c12.custom_fields_values = c12.custom_fields_values.filter(v => v.field_code !== 'PHONE');
  });
  const r = run(db, ownerId, dir, { settings: { users }, pipeline: pl(1) });
  const by = kind => r.skipped.filter(s => s.kind === kind);
  assert.deepEqual(
    by('file')
      .map(s => [s.srcId, s.reason])
      .sort(),
    [
      ['7', 'файла нет в выгрузке'],
      ['91', 'файла нет в выгрузке'],
    ],
  );
  assert.deepEqual(
    by('note').map(s => s.srcId),
    ['90'],
  );
  assert.deepEqual(
    by('task').map(s => s.srcId),
    ['90'],
  );
  assert.deepEqual(
    by('field').map(s => s.srcId),
    ['101:9999'],
  );
  assert.equal(by('phone').length, 1);
  assert.deepEqual(r.skippedCount, { file: 2, note: 1, task: 1, field: 1, phone: 1 });
});

test('I1: список skipped обрезан до 200, счётчик по видам полный', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'none');
  patchExport(dir, 'tasks', t => {
    for (let i = 0; i < 250; i++)
      t.push({ id: 1000 + i, entity_id: 99999, entity_type: 'leads', text: 'x', created_at: 1 });
  });
  const r = run(db, ownerId, dir, { settings: { users }, pipeline: pl(1) });
  assert.equal(r.skipped.length, 200);
  assert.equal(r.skippedCount.task, 250);
});

test('I1: не-«дубль» ошибка при записи номера из примечания идёт наружу', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'none');
  patchExport(dir, 'notes', n => (n.leads[0].params.text = 'Звонить +7 (903) 555-66-77'));
  patchExport(dir, 'contacts', c => {
    for (const x of c) x.custom_fields_values = (x.custom_fields_values ?? []).filter(v => v.field_code !== 'PHONE');
  });
  db.exec(`CREATE TRIGGER boom BEFORE UPDATE OF phone ON contacts BEGIN SELECT RAISE(ABORT, 'другая беда'); END`);
  assert.throws(() => run(db, ownerId, dir, { settings: { users }, pipeline: pl(1) }), /другая беда/);
});

test('I3: id примечания «../x» и ссылка-символьная в files/ не копируются, идут в skipped', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'all');
  const uploadDir = tmp('uploads');
  const secret = path.join(tmp('secret'), 'secret.txt');
  fs.writeFileSync(secret, 'TOP SECRET');
  fs.writeFileSync(path.join(path.dirname(dir), 'x'), 'outside');
  fs.rmSync(path.join(dir, 'files', '7'));
  fs.symlinkSync(secret, path.join(dir, 'files', '7'));
  patchExport(dir, 'notes', n =>
    n.leads.push({
      id: '../../x',
      entity_id: 101,
      entity_type: 'leads',
      note_type: 'attachment',
      created_at: 1,
      params: { original_name: 'x' },
    }),
  );
  const r = run(db, ownerId, dir, { settings: { users }, pipeline: pl(1), uploadDir });
  assert.deepEqual(db.prepare('SELECT filename FROM attachments').pluck().all(), ['contract.pdf']);
  assert.deepEqual(
    r.skipped
      .filter(s => s.kind === 'file')
      .map(s => [s.srcId, s.reason])
      .sort(),
    [
      ['../../x', 'bad id'],
      ['7', 'не обычный файл'],
    ],
  );
  for (const f of fs.readdirSync(uploadDir))
    assert.notEqual(fs.readFileSync(path.join(uploadDir, f), 'utf8'), 'TOP SECRET');
});

test('M1: в воронке только «Неразобранное» (или этапов нет) — понятная ошибка до записи', async () => {
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'none');
  patchExport(dir, 'pipeline', p => p._embedded.statuses.forEach(s => (s.type = 1)));
  assert.throws(() => run(db, ownerId, dir, { settings: { users }, pipeline: pl(1) }), /нет этапов для переноса/);
  assert.equal(db.prepare("SELECT COUNT(*) FROM pipelines WHERE name='Продажи'").pluck().get(), 0);
});

test('M7: примечание из одних пробелов — в skipped «пустое примечание», сверка «Примечаний и звонков» сходится', async () => {
  const { verifyPipeline } = await import('../server/migration/verify.js');
  const { db, ownerId } = freshDb();
  const { users } = allUsers(db);
  const dir = await exported(1, 'all');
  patchExport(dir, 'notes', n => {
    n.leads.push({
      id: 95,
      entity_id: 101,
      entity_type: 'leads',
      note_type: 'common',
      created_at: 1,
      params: { text: '   \n  ' },
    });
  });
  const r = run(db, ownerId, dir, { settings: { users }, pipeline: pl(1) });
  assert.deepEqual(
    r.skipped.filter(s => s.kind === 'note').map(s => [s.srcId, s.reason]),
    [['95', 'пустое примечание']],
  );
  assert.equal(r.skippedCount.note, 1);
  assert.equal(mapGet(db, 'note', 95), undefined);
  const { rows } = verifyPipeline(db, dir, r.pipelineId, { skippedCount: r.skippedCount });
  const notes = rows.find(row => row.what === 'Примечания и звонки');
  assert.equal(notes.ok, true, JSON.stringify(notes));
  assert.equal(notes.skipped, 1);
});
