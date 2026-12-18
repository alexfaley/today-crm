// Переезд из ОМА: перенос сотрудников, своих полей, компаний и контактов (server/migration/load-people.js).
// Дубли склеиваются (тот же KeyIndex, что у плана), уже перенесённое берётся по карте migration_map, а не заводится снова.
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
import { loadPeople } from '../server/migration/load-people.js';
import { createAmoClient } from '../server/migration/amo-client.js';
import { exportPipeline } from '../server/migration/amo-export.js';
import { FAKE_BASE, FAKE_TOKEN, fakeAmoFetch, fakeLookup } from './fixtures/amo/fake-amo.mjs';
import { startServer } from './access-helpers.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'amo');
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), `today-crm-${prefix}-`));

// выгрузка воронки поддельного аккаунта ОМА во временную папку
async function exported(pipelineId) {
  const client = createAmoClient({
    baseUrl: FAKE_BASE,
    token: FAKE_TOKEN,
    fetchImpl: fakeAmoFetch(FIX),
    lookup: fakeLookup,
    sleep: async () => {},
  });
  const dir = path.join(tmp('amo-export'), 'job');
  await exportPipeline(client, pipelineId, dir, { files: 'none' });
  return dir;
}
const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'));
const writeJson = (dir, name, data) => fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data));
// правка выгрузки в тесте: edit(items) меняет записи файла на месте
function patchExport(dir, name, edit) {
  const data = readJson(dir, name);
  edit(data);
  writeJson(dir, name, data);
}

function freshDb(db = createDb(path.join(tmp('load-people'), 'crm.db'))) {
  const ownerId = Number(
    db
      .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Владелец','owner@example.test','x:y',1)")
      .run().lastInsertRowid,
  );
  registerImportFunctions(db, { actor: ownerId, quiet: true });
  createMigrationTables(db);
  return { db, ownerId };
}

// перенос как у потока записи: одна транзакция, индекс ключей по базе на начало воронки
function load(db, { jobId = 1, ownerId, exportDir, settings = {} }) {
  const index = loadKeyIndex(db);
  return db.transaction(() => loadPeople(db, { jobId, ownerId, exportDir, settings, index, uploadDir: null }))();
}

const live = (db, table) => db.prepare(`SELECT COUNT(*) FROM ${table} WHERE deleted_at IS NULL`).pluck().get();
const merges = db =>
  db
    .prepare('SELECT job_id,kind,crm_id,src_ids_json,reason,added_json FROM migration_merges ORDER BY rowid')
    .all()
    .map(r => ({ ...r, src_ids: JSON.parse(r.src_ids_json), added: JSON.parse(r.added_json) }));

test('два контакта-дубля ОМА → один контакт, одна запись склейки по телефону, обе почты, без примечаний', async () => {
  const { db, ownerId } = freshDb();
  const exportDir = await exported(1); // контакты 11, 12 (дубли: один номер в разном написании), 13; компания 21
  const result = load(db, { ownerId, exportDir });

  assert.equal(live(db, 'contacts'), 2);
  const ivan = db.prepare("SELECT * FROM contacts WHERE name='Иван Петров'").all();
  assert.equal(ivan.length, 1);
  assert.equal(ivan[0].phone, '+7 (999) 111-22-33');
  assert.equal(ivan[0].email, 'ivan@example.test');
  assert.equal(ivan[0].email2, 'petrov@example.test');
  assert.equal(ivan[0].notes, '');

  const rows = merges(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'contact');
  assert.equal(rows[0].reason, 'phone');
  assert.equal(rows[0].crm_id, ivan[0].id);
  assert.deepEqual(rows[0].src_ids, ['11', '12']);
  assert.deepEqual(rows[0].added.emails, ['petrov@example.test']);
  assert.equal(result.merges.length, 1);
  assert.deepEqual(result.merges[0].srcIds, ['11', '12']);

  // карта: оба контакта ОМА ведут на одну карточку, второй — склеен
  const map = db
    .prepare("SELECT src_id,crm_id,merged,reason FROM migration_map WHERE kind='contact' ORDER BY src_id")
    .all();
  assert.deepEqual(
    map.filter(r => r.src_id !== '13'),
    [
      { src_id: '11', crm_id: ivan[0].id, merged: 0, reason: null },
      { src_id: '12', crm_id: ivan[0].id, merged: 1, reason: 'phone' },
    ],
  );
  assert.equal(result.contacts.get('12'), ivan[0].id);
  assert.equal(live(db, 'companies'), 1);
  assert.equal(result.companies.size, 1);

  // свои поля: по имени, без встроенных PHONE/EMAIL; поля сделок заводятся тут же
  const fields = db.prepare('SELECT entity_type,name,field_type FROM custom_fields ORDER BY entity_type,name').all();
  assert.deepEqual(fields, [
    { entity_type: 'company', name: 'ИНН', field_type: 'text' },
    { entity_type: 'deal', name: 'Бюджет', field_type: 'number' },
    { entity_type: 'deal', name: 'Источник', field_type: 'text' },
  ]);
  assert.equal(result.fields.get('502').type, 'number');
});

test('в CRM уже есть контакт с телефоном из ОМА: новый не создан, пустая должность заполнена, имя не тронуто', async () => {
  const { db, ownerId } = freshDb();
  const existing = Number(
    db.prepare("INSERT INTO contacts (name,phone,position) VALUES ('Ваня (из сайта)','+7 (999) 111-22-33','')").run()
      .lastInsertRowid,
  );
  const exportDir = await exported(1);
  patchExport(exportDir, 'contacts', contacts => {
    contacts
      .find(c => c.id === 11)
      .custom_fields_values.push({ field_code: 'POSITION', field_name: 'Должность', values: [{ value: 'Директор' }] });
  });
  load(db, { ownerId, exportDir });

  assert.equal(db.prepare("SELECT COUNT(*) FROM contacts WHERE phone LIKE '%111-22-33%'").pluck().get(), 1);
  const row = db.prepare('SELECT * FROM contacts WHERE id=?').get(existing);
  assert.equal(row.name, 'Ваня (из сайта)');
  assert.equal(row.position, 'Директор');
  assert.equal(row.email, 'ivan@example.test');
  assert.equal(row.email2, 'petrov@example.test');
  assert.equal(live(db, 'contacts'), 2); // найденный + «Без контактов» (13)
  const rows = merges(db);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].crm_id, rows[0].reason, rows[0].src_ids], [existing, 'phone', ['11', '12']]);
});

test('контакт без телефона и почты в двух воронках: второе задание берёт его по карте', async () => {
  const { db, ownerId } = freshDb();
  load(db, { jobId: 1, ownerId, exportDir: await exported(1) });
  const second = load(db, { jobId: 2, ownerId, exportDir: await exported(2) });

  assert.equal(db.prepare("SELECT COUNT(*) FROM contacts WHERE name='Без контактов'").pluck().get(), 1);
  const id = db.prepare("SELECT id FROM contacts WHERE name='Без контактов'").pluck().get();
  assert.equal(second.contacts.get('13'), id);
  // взят по карте: не склейка, записи склейки у второго задания нет; компания 21 тоже не задвоена
  assert.equal(db.prepare('SELECT COUNT(*) FROM migration_merges WHERE job_id=2').pluck().get(), 0);
  assert.equal(live(db, 'companies'), 1);
  assert.equal(live(db, 'contacts'), 4); // Иван, Без контактов, Мария, Олег
});

test('запуск дважды на одной выгрузке: число контактов, компаний и склеек не меняется', async () => {
  const { db, ownerId } = freshDb();
  const exportDir = await exported(1);
  load(db, { ownerId, exportDir });
  const before = [live(db, 'contacts'), live(db, 'companies'), merges(db).length];
  const again = load(db, { ownerId, exportDir });
  assert.deepEqual([live(db, 'contacts'), live(db, 'companies'), merges(db).length], before);
  assert.equal(again.merges.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM custom_fields').pluck().get(), 3);
});

test('перенесённый контакт в корзине: следующий перенос заводит новый и переписывает карту', async () => {
  const { db, ownerId } = freshDb();
  const exportDir = await exported(2);
  const first = load(db, { jobId: 1, ownerId, exportDir });
  const old = first.contacts.get('15');
  db.prepare("UPDATE contacts SET deleted_at=datetime('now') WHERE id=?").run(old);
  const second = load(db, { jobId: 2, ownerId, exportDir });
  assert.notEqual(second.contacts.get('15'), old);
  assert.equal(
    db.prepare("SELECT crm_id FROM migration_map WHERE kind='contact' AND src_id='15'").pluck().get(),
    second.contacts.get('15'),
  );
});

test('склейка компании: пустое заполняется, разное своё поле остаётся у карточки, значение ОМА — в истории склейки', async () => {
  const { db, ownerId } = freshDb();
  const fieldId = Number(
    db
      .prepare(
        "INSERT INTO custom_fields (entity_type,name,field_type,options_json) VALUES ('company','отрасль','text','[]')",
      )
      .run().lastInsertRowid,
  );
  const company = Number(
    db.prepare("INSERT INTO companies (name,phone,address) VALUES ('Ромашка','+7 (495) 111-22-33','')").run()
      .lastInsertRowid,
  );
  db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(fieldId, company, 'Опт');
  const exportDir = await exported(2);
  patchExport(exportDir, 'custom_fields', cf => {
    cf.companies.push({ id: 522, name: 'Отрасль', type: 'text' }, { id: 523, name: 'Регион', type: 'text' });
  });
  patchExport(exportDir, 'companies', companies => {
    companies[0].custom_fields_values = [
      ...(companies[0].custom_fields_values ?? []),
      { field_code: 'PHONE', values: [{ value: '84951112233' }, { value: '+7 495 222-33-44' }] },
      { field_code: 'ADDRESS', values: [{ value: 'Москва, Тверская 1' }] },
      { field_id: 522, values: [{ value: 'Ритейл' }] },
      { field_id: 523, values: [{ value: 'Москва' }] },
    ];
  });
  const result = load(db, { ownerId, exportDir });

  assert.equal(live(db, 'companies'), 1);
  const row = db.prepare('SELECT * FROM companies WHERE id=?').get(company);
  assert.equal(row.name, 'Ромашка');
  assert.equal(row.address, 'Москва, Тверская 1');
  assert.equal(row.phone, '+7 (495) 111-22-33, +7 495 222-33-44');
  // поле «Отрасль» уже было (имя без учёта регистра) — второе не заведено
  assert.equal(db.prepare("SELECT COUNT(*) FROM custom_fields WHERE entity_type='company'").pluck().get(), 3);
  const value = name =>
    db
      .prepare(
        'SELECT v.value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id WHERE f.name=? AND v.entity_id=?',
      )
      .pluck()
      .get(name, company);
  assert.equal(value('отрасль'), 'Опт');
  assert.equal(value('Регион'), 'Москва');
  const merge = result.merges.find(m => m.kind === 'company');
  assert.deepEqual(merge.srcIds, ['21']);
  assert.equal(merge.reason, 'phone');
  assert.deepEqual(merge.added.phones, ['+7 495 222-33-44']);
  assert.deepEqual(merge.added.fields, [{ fieldId, name: 'отрасль', value: 'Ритейл', srcId: '21' }]);
  // контакт Мария (14) из компании 21 привязан к найденной компании
  assert.equal(
    db.prepare('SELECT company_id FROM contacts WHERE id=?').pluck().get(result.contacts.get('14')),
    company,
  );
});

test('телефон совпал с одной карточкой, почта — с другой: склейка с первой, чужая почта не дописывается', async () => {
  const { db, ownerId } = freshDb();
  const byPhone = Number(
    db.prepare("INSERT INTO contacts (name,phone) VALUES ('Олег','+7 (999) 777-88-99')").run().lastInsertRowid,
  );
  const byEmail = Number(
    db.prepare("INSERT INTO contacts (name,email) VALUES ('Олег С.','oleg@example.test')").run().lastInsertRowid,
  );
  const result = load(db, { ownerId, exportDir: await exported(2) });
  assert.equal(result.contacts.get('15'), byPhone);
  assert.equal(db.prepare('SELECT email FROM contacts WHERE id=?').pluck().get(byPhone), '');
  assert.equal(db.prepare('SELECT email FROM contacts WHERE id=?').pluck().get(byEmail), 'oleg@example.test');
  // чужая почта не потеряна молча: она в истории склейки карточки, принявшей контакт
  const row = merges(db).find(r => r.crm_id === byPhone);
  assert.deepEqual(row.added.skipped, { phones: [], emails: ['oleg@example.test'], website: [], inn: [] });
  assert.deepEqual(row.added.emails, []);
  assert.deepEqual(result.merges.find(m => m.crmId === byPhone).added.skipped.emails, ['oleg@example.test']);
});

test('сотрудники: «create» — роль «Менеджер» свежей CRM, запись в журнале, вход с любым паролем — 401; «user» и «me»', async () => {
  const { db, call } = await startServer('load-people');
  createMigrationTables(db); // функции триггеров у базы сервера уже свои (server/core.js)
  const ownerId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
  // свежая CRM: ролей «Сотрудник» нет, есть встроенные заготовки (server/access/migrate.js)
  assert.equal(db.prepare("SELECT COUNT(*) FROM roles WHERE name='Сотрудник'").pluck().get(), 0);
  const manager = db.prepare("SELECT id,name FROM roles WHERE builtin='manager'").get();
  const boris = Number(
    db
      .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Борис','boris@example.test','x:y',3)")
      .run().lastInsertRowid,
  );
  const settings = {
    users: { 1: { mode: 'create' }, 2: { mode: 'user', userId: boris }, 3: { mode: 'me' } },
  };
  const exportDir = await exported(1);
  const result = load(db, { ownerId, exportDir, settings });

  const anna = db.prepare("SELECT * FROM users WHERE email='anna@example.test'").get();
  assert.equal(anna.name, 'Анна Смирнова');
  assert.equal(anna.role_id, manager.id);
  assert.match(anna.password_hash, /^[0-9a-f]{32}:[0-9a-f]{128}$/);
  assert.deepEqual([...result.users.entries()].sort(), [
    ['1', anna.id],
    ['2', boris],
    ['3', ownerId],
  ]);
  const journal = db.prepare("SELECT * FROM access_activity WHERE target_type='user' AND target_id=?").all(anna.id);
  assert.equal(journal.length, 1);
  assert.equal(journal[0].user_id, ownerId);
  assert.ok(journal[0].event.startsWith(`Анна Смирнова: добавлен в CRM с ролью «${manager.name}»`), journal[0].event);
  // ответственный контакта — сопоставленный сотрудник (контакты ОМА 11–13 на сотруднике 1)
  assert.equal(db.prepare("SELECT owner_id FROM contacts WHERE name='Иван Петров'").pluck().get(), anna.id);

  // хеш в общем модуле паролей (server/password.js), core.js отдаёт те же функции
  const password = await import('../server/password.js');
  const core = await import('../server/core.js');
  assert.equal(core.hashPassword, password.hashPassword);
  assert.equal(core.verifyPassword, password.verifyPassword);
  assert.equal(password.verifyPassword('password123', anna.password_hash), false);
  assert.equal(password.verifyPassword('password123', password.hashPassword('password123')), true);
  for (const password of ['', 'password123', anna.password_hash])
    assert.equal((await call('', 'POST', '/login', { email: 'anna@example.test', password })).status, 401);

  // второй перенос: почта уже есть — тот же сотрудник, второй записи в журнале нет
  const again = load(db, { jobId: 2, ownerId, exportDir, settings });
  assert.equal(again.users.get('1'), anna.id);
  assert.equal(db.prepare("SELECT COUNT(*) FROM users WHERE email='anna@example.test'").pluck().get(), 1);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM access_activity WHERE target_id=? AND target_type='user'").pluck().get(anna.id),
    1,
  );

  // выбранная роль вместо роли по умолчанию; гостевую назначить нельзя
  const lead = db.prepare("SELECT id FROM roles WHERE builtin='lead'").pluck().get();
  const vera = { users: { 3: { mode: 'create', roleId: lead } } };
  load(db, { jobId: 3, ownerId, exportDir, settings: vera });
  assert.equal(db.prepare("SELECT role_id FROM users WHERE email='vera@example.test'").pluck().get(), lead);
  db.prepare("DELETE FROM users WHERE email='vera@example.test'").run();
  assert.throws(
    () =>
      load(db, {
        jobId: 4,
        ownerId,
        exportDir,
        settings: {
          users: { 3: { mode: 'create', roleId: db.prepare("SELECT id FROM roles WHERE kind='guest'").pluck().get() } },
        },
      }),
    /Гост/,
  );
});

test('сотрудники: база без заготовки «Менеджер» — роль «Сотрудник» (старые базы); нет ни той, ни другой — ошибка', async () => {
  const { db, ownerId } = freshDb();
  const exportDir = await exported(1);
  db.prepare("UPDATE roles SET builtin=NULL WHERE builtin='manager'").run();
  assert.throws(
    () => load(db, { ownerId, exportDir, settings: { users: { 1: { mode: 'create' } } } }),
    /Роли «Сотрудник» нет/,
  );
  const staff = Number(
    db
      .prepare(
        "INSERT INTO roles (name,kind,rights_json,deal_scope,pipeline_scope,updated_at) VALUES ('Сотрудник','staff','[]','all','all',0)",
      )
      .run().lastInsertRowid,
  );
  load(db, { ownerId, exportDir, settings: { users: { 1: { mode: 'create' } } } });
  assert.equal(db.prepare("SELECT role_id FROM users WHERE email='anna@example.test'").pluck().get(), staff);
});

test('сотрудники: гостю и отключённому учётка ОМА не достаётся — «create» по их почте и «user» на них отказывают', async () => {
  const { db, ownerId } = freshDb();
  const exportDir = await exported(1);
  const guestRole = db.prepare("SELECT id FROM roles WHERE kind='guest'").pluck().get();
  const staffRole = db.prepare("SELECT id FROM roles WHERE builtin='manager'").pluck().get();
  const add = (email, roleId, disabled = null) =>
    Number(
      db
        .prepare('INSERT INTO users (name,email,password_hash,role_id,disabled_at) VALUES (?,?,?,?,?)')
        .run(email, email, 'x:y', roleId, disabled).lastInsertRowid,
    );
  const guest = add('Anna@Example.test', guestRole);
  const gone = add('boris@example.test', staffRole, 1);
  const deals = id => db.prepare('SELECT COUNT(*) FROM contacts WHERE owner_id=?').pluck().get(id);
  for (const users of [
    { 1: { mode: 'create' } },
    { 2: { mode: 'create' } },
    { 1: { mode: 'user', userId: guest } },
    { 2: { mode: 'user', userId: gone } },
  ])
    assert.throws(() => load(db, { ownerId, exportDir, settings: { users } }), /гост/, JSON.stringify(users));
  assert.equal(deals(guest), 0);
  assert.equal(deals(gone), 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM migration_map WHERE kind='user'").pluck().get(), 0);
});
