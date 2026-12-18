// Защита от дублей на уровне базы (server/duplicate-guard.js): дубль контакта или компании
// не записать никаким путём — ни маршрутом, ни скриптом, ни загрузчиком. Здесь — само правило в базе.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { allowingDuplicates, createDuplicateGuard, findDuplicate } from '../server/duplicate-guard.js';

const fresh = () => createDb(join(mkdtempSync(join(tmpdir(), 'today-crm-dup-guard-')), 'crm.db'));
const DUP = /DUPLICATE (contact|company|inn)/;

function helpers(db) {
  const contact = (name, phone = '', email = '', company = null, ok = 0) =>
    Number(
      db
        .prepare('INSERT INTO contacts (name,phone,email,company_id,duplicate_ok) VALUES (?,?,?,?,?)')
        .run(name, phone, email, company, ok).lastInsertRowid,
    );
  const company = (name, fields = {}) =>
    Number(
      db
        .prepare('INSERT INTO companies (name,phone,email,website) VALUES (@name,@phone,@email,@website)')
        .run({ name, phone: '', email: '', website: '', ...fields }).lastInsertRowid,
    );
  const innField = () =>
    Number(
      db
        .prepare(
          "INSERT INTO custom_fields (entity_type,name,field_type,options_json) VALUES ('company','ИНН','text','[]')",
        )
        .run().lastInsertRowid,
    );
  const setValue = (field, id, value) =>
    db
      .prepare(
        'INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?) ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value',
      )
      .run(field, id, value);
  return { contact, company, innField, setValue };
}

test('контакт: тот же телефон в любом написании и та же почта не записываются', () => {
  const db = fresh();
  const { contact } = helpers(db);
  contact('Иван Петров', '+7 (999) 111-22-33', 'ivan@x.ru');
  assert.throws(() => contact('Пётр', '89991112233'), DUP);
  assert.throws(() => contact('Пётр', '', 'IVAN@X.RU'), DUP);
  assert.throws(
    () => db.prepare('INSERT INTO contacts (name,work_phone) VALUES (?,?)').run('Пётр', '999 111 22 33 доб. 5'),
    DUP,
  );
  contact('Пётр', '89990000000', 'petr@x.ru');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM contacts').get().n, 2);
});

test('общий телефон и почта у разных людей одной компании — можно; тот же человек — дубль', () => {
  const db = fresh();
  const { contact, company } = helpers(db);
  const office = company('ООО «Ромашка»');
  contact('Анна Смирнова', '+7 495 111-22-33', 'office@r.ru', office);
  contact('Борис', '+7 495 111-22-33', 'office@r.ru', office);
  assert.throws(() => contact('Смирнова Анна', '84951112233', '', office), DUP, 'то же имя в той же компании');
  assert.throws(() => contact('Вера', '+74951112233'), DUP, 'номер офиса у человека без компании');
  assert.throws(() => contact('Вера', '+74951112233', '', company('Другая')), DUP, 'номер офиса в другой компании');
});

test('администратор может завести дубль намеренно (duplicate_ok)', () => {
  const db = fresh();
  const { contact } = helpers(db);
  contact('Иван', '+79991112233');
  const twin = contact('Иван второй', '+79991112233', '', null, 1);
  // правка такой записи тоже не останавливается
  db.prepare('UPDATE contacts SET email=? WHERE id=?').run('twin@x.ru', twin);
  assert.ok(twin);
});

test('правка: чужой телефон не сохраняется, свой и другие поля — да, у накопленного дубля тоже', () => {
  const db = fresh();
  const { contact } = helpers(db);
  const a = contact('Иван', '+79991112233');
  const b = contact('Глеб', '+79995550000');
  assert.throws(() => db.prepare('UPDATE contacts SET phone=? WHERE id=?').run('8 999 111 22 33', b), DUP);
  db.prepare('UPDATE contacts SET name=?,phone=? WHERE id=?').run('Глеб Г', '+7 (999) 555-00-00', b);
  db.prepare('UPDATE contacts SET phone=? WHERE id=?').run('+7 (999) 111-22-33', a);
  assert.equal(findDuplicate(db, 'contact', { phone: '89995550000' }).id, b);
});

test('корзина: ключи удалённой записи свободны; из корзины — та же проверка, что при создании', () => {
  const db = fresh();
  const { contact } = helpers(db);
  const a = contact('Иван', '+79991112233');
  db.prepare('UPDATE contacts SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(a);
  contact('Новый Иван', '+79991112233');
  assert.throws(() => db.prepare('UPDATE contacts SET deleted_at=NULL WHERE id=?').run(a), DUP);
  db.prepare('DELETE FROM contacts WHERE id=?').run(a);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM entity_keys WHERE entity_id=? AND kind=?').get(a, 'contact').n, 0);
});

test('компания: ИНН, телефон, почта, сайт — дубль; одно название — только предупреждение', () => {
  const db = fresh();
  const { company, innField, setValue } = helpers(db);
  const inn = innField();
  const first = company('ООО «Ромашка»', {
    phone: '+74950000000',
    email: 'info@r.ru',
    website: 'https://www.romashka.ru/',
  });
  setValue(inn, first, '7707083893');
  assert.throws(() => company('Другая', { phone: '84950000000' }), DUP);
  assert.throws(() => company('Другая', { email: 'INFO@r.ru' }), DUP);
  assert.throws(() => company('Другая', { website: 'romashka.ru/contacts' }), DUP);
  const second = company('Ромашка');
  assert.throws(() => setValue(inn, second, '7707 083 893'), DUP);
  setValue(inn, second, '500100732259');
  assert.deepEqual(findDuplicate(db, 'company', { inn: '500100732259' }), { id: second, by: 'inn' });
  // ИНН удалённой компании свободен
  db.prepare('UPDATE companies SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(first);
  setValue(inn, second, '7707083893');
  assert.throws(() => db.prepare('UPDATE companies SET deleted_at=NULL WHERE id=?').run(first), DUP);
});

test('findDuplicate: что совпало, исключение «общий офис», правка самой записи', () => {
  const db = fresh();
  const { contact, company } = helpers(db);
  const office = company('Офис');
  const a = contact('Анна', '+74951112233', 'anna@x.ru', office);
  assert.deepEqual(findDuplicate(db, 'contact', { phone: '8 495 111-22-33' }), { id: a, by: 'phone' });
  assert.deepEqual(findDuplicate(db, 'contact', { email: 'ANNA@x.ru' }), { id: a, by: 'email' });
  assert.equal(findDuplicate(db, 'contact', { name: 'Борис', phone: '84951112233', company_id: office }), null);
  assert.equal(findDuplicate(db, 'contact', { phone: '84951112233' }, { exceptId: a }), null);
  assert.equal(findDuplicate(db, 'contact', { phone: '' }), null);
});

test('поиск совпадения идёт по индексу ключей, без перебора', () => {
  const db = fresh();
  const plan = db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT k.entity_id FROM json_each(?) j CROSS JOIN entity_keys k ON k.kind='contact' AND k.key=j.value",
    )
    .all('["phone:79991112233"]')
    .map(row => row.detail)
    .join(' | ');
  assert.match(plan, /SEARCH k USING INDEX idx_entity_keys_key/);
});

test('версия правил сменилась: триггеры и ключи строятся заново', () => {
  const db = fresh();
  const { contact } = helpers(db);
  const a = contact('Версия', '+79995554433');
  db.exec('DELETE FROM entity_keys; UPDATE dup_guard_version SET version=0; DROP TRIGGER dup_contacts_insert');
  createDuplicateGuard(db);
  assert.deepEqual(db.prepare("SELECT entity_id FROM entity_keys WHERE key='phone:79995554433'").pluck().all(), [a]);
  assert.throws(() => contact('Второй', '89995554433'), DUP);
});

test('флаг «разрешённый дубль» пускает прежние совпадения, новый чужой телефон и ИНН — нет', () => {
  const db = fresh();
  const { contact, innField, setValue, company } = helpers(db);
  const other = contact('Другой', '+79990001122');
  const flagged = contact('С флагом', '+79990003344');
  db.prepare('UPDATE contacts SET duplicate_ok=1 WHERE id=?').run(flagged);
  assert.throws(() => db.prepare('UPDATE contacts SET phone=? WHERE id=?').run('89990001122', flagged), DUP);
  db.prepare('UPDATE contacts SET name=? WHERE id=?').run('С флагом 2', flagged);
  const inn = innField();
  const first = company('Первая');
  setValue(inn, first, '7707083893');
  const second = company('Вторая');
  db.prepare('UPDATE companies SET duplicate_ok=1 WHERE id=?').run(second);
  assert.throws(() => setValue(inn, second, '7707083893'), DUP);
  // признанный дубль (тот же ИНН у обеих): свой ИНН в другом написании перезаписывается, флаг одной командой с новым
  // телефоном не ставится
  allowingDuplicates(() => setValue(inn, second, '7707083893'));
  setValue(inn, first, '7707 083 893');
  setValue(inn, second, '7707-083-893');
  const plain = contact('Без флага', '+79990005566');
  assert.throws(
    () => db.prepare('UPDATE contacts SET duplicate_ok=1,phone=? WHERE id=?').run('89990001122', plain),
    DUP,
  );
  assert.ok(other);
});

test('первый запуск с защитой: ключи всей базы заполняются, накопленные дубли остаются до склейки', () => {
  const db = fresh();
  const { contact, innField, setValue, company } = helpers(db);
  // база «до защиты»: без триггеров и таблицы ключей
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'dup\\_%' ESCAPE '\\'")
    .all())
    db.exec(`DROP TRIGGER ${name}`);
  db.exec('DROP TABLE entity_keys; DROP TABLE dup_guard_version');
  const a = contact('Иван', '+79991112233');
  const b = contact('Иван П', '89991112233');
  const inn = innField();
  const c = company('Лютик');
  setValue(inn, c, '7707083893');
  createDuplicateGuard(db);
  assert.equal(
    db.prepare("SELECT COUNT(*) n FROM entity_keys WHERE kind='contact' AND key='phone:79991112233'").get().n,
    2,
  );
  assert.throws(() => contact('Третий', '+7 999 111 22 33'), DUP);
  assert.throws(() => setValue(inn, company('Другая'), '7707083893'), DUP);
  // накопленный дубль правится как обычно
  db.prepare('UPDATE contacts SET name=?,phone=? WHERE id=?').run('Иван Петров', '+7 (999) 111-22-33', b);
  assert.ok(a);
});

test('«Почта 2» и «Почта 3» входят в ключи: совпадение с любой из трёх почт — дубль', () => {
  const db = fresh();
  const { contact } = helpers(db);
  db.prepare('INSERT INTO contacts (name,email,email2,email3) VALUES (?,?,?,?)').run(
    'Иван',
    'a@x.ru',
    'b@x.ru',
    'c@x.ru, d@x.ru',
  );
  for (const mail of ['B@x.ru', 'd@x.ru']) assert.throws(() => contact('Пётр', '', mail), DUP, mail);
  assert.throws(() => db.prepare('INSERT INTO contacts (name,email2) VALUES (?,?)').run('Олег', 'a@x.ru'), DUP);
  const free = contact('Пётр', '', 'free@x.ru');
  assert.throws(() => db.prepare('UPDATE contacts SET email3=? WHERE id=?').run('c@x.ru', free), DUP);
  assert.equal(findDuplicate(db, 'contact', { email: 'D@x.ru' })?.by, 'email');
});
