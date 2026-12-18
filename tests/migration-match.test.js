// Переезд из ОМА: сопоставление дублей (server/migration/match.js). Одно правило на план и перенос, и оно же — правило
// защиты от дублей в базе (server/duplicate-guard.js): что находит KeyIndex, то отменил бы триггер, и наоборот.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { KeyIndex, amoCompanyKeys, amoContactKeys, loadKeyIndex } from '../server/migration/match.js';
import { personKey } from '../server/duplicates.js';

const fresh = () => createDb(join(mkdtempSync(join(tmpdir(), 'today-crm-match-')), 'crm.db'));
const DUP = /DUPLICATE (contact|company|inn)/;

// контакт и компания ОМА в виде выгрузки (amo_export: custom_fields_values, значения списком)
const field = (code, values, extra = {}) => ({ field_code: code, values: values.map(value => ({ value })), ...extra });
const amoContact = (id, name, { phones = [], emails = [], fields = [] } = {}) => ({
  id,
  name,
  custom_fields_values: [
    ...(phones.length ? [field('PHONE', phones)] : []),
    ...(emails.length ? [field('EMAIL', emails)] : []),
    ...fields,
  ],
  _embedded: { companies: [] },
});
const amoCompany = (id, name, { phones = [], emails = [], web = '', inn = '' } = {}) => ({
  id,
  name,
  custom_fields_values: [
    ...(phones.length ? [field('PHONE', phones)] : []),
    ...(emails.length ? [field('EMAIL', emails)] : []),
    ...(web ? [field('WEB', [web])] : []),
    ...(inn ? [{ field_id: 900, field_name: 'ИНН', values: [{ value: inn }] }] : []),
  ],
});
const NO_FIELDS = new Map();

function crm(db) {
  const contact = (name, { phone = '', email = '', company = null } = {}) =>
    Number(
      db.prepare('INSERT INTO contacts (name,phone,email,company_id) VALUES (?,?,?,?)').run(name, phone, email, company)
        .lastInsertRowid,
    );
  const company = (name, fields = {}) =>
    Number(
      db
        .prepare('INSERT INTO companies (name,phone,email,website) VALUES (@name,@phone,@email,@website)')
        .run({ name, phone: '', email: '', website: '', ...fields }).lastInsertRowid,
    );
  const innField = kind =>
    Number(
      db
        .prepare("INSERT INTO custom_fields (entity_type,name,field_type,options_json) VALUES (?,'ИНН','text','[]')")
        .run(kind).lastInsertRowid,
    );
  const setValue = (fieldId, id, value) =>
    db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(fieldId, id, value);
  return { contact, company, innField, setValue };
}

test('два контакта ОМА с одним номером в разном написании: второй находит первого по телефону', () => {
  const index = loadKeyIndex(fresh());
  const first = amoContactKeys(amoContact(1, 'Иван Петров', { phones: ['+7 (912) 000-00-01'] }), NO_FIELDS);
  const second = amoContactKeys(amoContact(2, 'Иван Петров', { phones: ['89120000001'] }), NO_FIELDS);
  assert.equal(index.find('contact', first), null);
  index.add('contact', 501, first);
  assert.deepEqual(index.find('contact', second), { id: 501, reason: 'phone' });
  // телефоны для записи — как в ОМА
  assert.deepEqual(second.phones, ['89120000001']);
  assert.equal(second.person, personKey('Иван Петров'));
});

test('почта в разном регистре — совпадение по почте', () => {
  const index = new KeyIndex();
  const first = amoContactKeys(amoContact(1, 'Иван', { emails: ['Ivan@X.ru'] }), NO_FIELDS);
  const second = amoContactKeys(amoContact(2, 'Иван', { emails: ['ivan@x.ru'] }), NO_FIELDS);
  index.add('contact', 7, first);
  assert.deepEqual(index.find('contact', second), { id: 7, reason: 'email' });
  assert.deepEqual(first.emails, ['Ivan@X.ru']);
  assert.ok(first.keys.includes('email:ivan@x.ru'));
});

test('общий номер офиса: одна компания, разные имена — не дубль; то же имя — дубль (как у триггера)', () => {
  const db = fresh();
  const { contact, company } = crm(db);
  const office = company('ООО Ромашка');
  const ivan = contact('Иван Петров', { phone: '+7 (495) 100-20-30', company: office });
  const index = loadKeyIndex(db);

  const anna = amoContactKeys(amoContact(1, 'Анна Сидорова', { phones: ['8 495 100 20 30'] }), NO_FIELDS);
  assert.equal(index.find('contact', { ...anna, companyId: office }), null);
  // база такую запись тоже пускает
  contact('Анна Сидорова', { phone: '84951002030', company: office });

  const ivanAgain = amoContactKeys(amoContact(2, 'Петров Иван', { phones: ['+74951002030'] }), NO_FIELDS);
  assert.deepEqual(index.find('contact', { ...ivanAgain, companyId: office }), { id: ivan, reason: 'phone' });
  assert.throws(() => contact('Петров Иван', { phone: '+74951002030', company: office }), DUP);

  // без компании у нового контакта исключения нет: совпадение, и база тоже не пускает
  assert.deepEqual(index.find('contact', { ...anna, companyId: null }), { id: ivan, reason: 'phone' });
  assert.throws(() => contact('Анна Сидорова', { phone: '84951002030' }), DUP);
  // другая компания — тоже совпадение
  const other = company('ООО Лютик');
  assert.deepEqual(index.find('contact', { ...anna, companyId: other }), { id: ivan, reason: 'phone' });
});

test('компания: тот же ИНН из поля «ИНН» — совпадение по ИНН; только похожее название — нет', () => {
  const db = fresh();
  const { company, innField, setValue } = crm(db);
  const field = innField('company');
  const romashka = company('ООО «Ромашка»', { website: 'https://romashka.ru' });
  setValue(field, romashka, '7701234567');
  const index = loadKeyIndex(db);

  const sameInn = amoCompanyKeys(amoCompany(21, 'Ромашка и партнёры', { inn: '77 0123 4567' }));
  assert.equal(sameInn.inn, '7701234567');
  assert.ok(sameInn.keys.includes('inn:7701234567'));
  assert.deepEqual(index.find('company', sameInn), { id: romashka, reason: 'inn' });

  const sameName = amoCompanyKeys(amoCompany(22, 'Ромашка'));
  assert.deepEqual(sameName.keys, []);
  assert.equal(index.find('company', sameName), null);

  const sameSite = amoCompanyKeys(amoCompany(23, 'Другая', { web: 'www.romashka.ru/contacts' }));
  assert.equal(sameSite.site, 'www.romashka.ru/contacts');
  assert.deepEqual(index.find('company', sameSite), { id: romashka, reason: 'site' });
  // и база такую компанию не пускает
  assert.throws(() => company('Другая', { website: 'www.romashka.ru/contacts' }), DUP);

  // городской номер без +7 и восьмёрки совпадает с записанным по маске
  const office = company('ООО Лютик', { phone: '+7 (495) 123-45-67' });
  const bare = amoCompanyKeys(amoCompany(24, 'Лютик', { phones: ['4951234567'] }));
  assert.deepEqual(bare.phones, ['4951234567']);
  assert.deepEqual(index.find('company', bare), null); // индекс снят до записи «Лютика»
  assert.deepEqual(loadKeyIndex(db).find('company', bare), { id: office, reason: 'phone' });
});

test('запись CRM в корзине в индекс не попадает', () => {
  const db = fresh();
  const { contact, company } = crm(db);
  const gone = contact('Иван', { phone: '+7 (912) 000-00-01', email: 'ivan@x.ru' });
  const goneCompany = company('ООО Ромашка', { phone: '+7 (495) 000-00-01' });
  db.prepare("UPDATE contacts SET deleted_at=datetime('now') WHERE id=?").run(gone);
  db.prepare("UPDATE companies SET deleted_at=datetime('now') WHERE id=?").run(goneCompany);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM entity_keys WHERE entity_id IN (?,?)').get(gone, goneCompany).n, 0);
  // даже забытый ключ записи из корзины индекс не берёт
  db.prepare(
    "INSERT INTO entity_keys (kind,key,entity_id,company_id,person) VALUES ('contact','phone:79120000001',?,NULL,'')",
  ).run(gone);
  const index = loadKeyIndex(db);
  const keys = amoContactKeys(amoContact(1, 'Иван', { phones: ['89120000001'], emails: ['IVAN@x.ru'] }), NO_FIELDS);
  assert.equal(index.find('contact', keys), null);
  assert.equal(index.find('company', amoCompanyKeys(amoCompany(2, 'Ромашка', { phones: ['84950000001'] }))), null);
});

test('несколько совпадений: меньший номер записи, причина — первая по порядку телефон, почта, ИНН, сайт', () => {
  const index = new KeyIndex();
  index.add('contact', 30, { keys: ['email:a@x.ru'], companyId: null, person: '' });
  index.add('contact', 20, { keys: ['phone:79120000001'], companyId: null, person: '' });
  index.add('contact', 10, { keys: ['email:b@x.ru', 'phone:79120000002'], companyId: null, person: '' });
  const keys = ['email:a@x.ru', 'email:b@x.ru', 'phone:79120000001', 'phone:79120000002'];
  assert.deepEqual(index.find('contact', { keys, companyId: null, person: '' }), { id: 10, reason: 'phone' });
  // виды записей не смешиваются
  assert.equal(index.find('company', { keys, companyId: null, person: '' }), null);
});

test('контакт: номер из имени и своего поля «Телефон» — в ключах (их запишет перенос, их проверит база)', () => {
  const db = fresh();
  const { contact } = crm(db);
  const existing = contact('Склад', { phone: '+7 (495) 123-45-67' });
  const index = loadKeyIndex(db);
  const names = new Map([[77, 'Доп. телефон']]);
  const fromField = amoContactKeys(
    amoContact(1, 'Пётр', { fields: [{ field_id: 77, values: [{ value: 'звонить +7 495 123-45-67' }] }] }),
    names,
  );
  assert.deepEqual(index.find('contact', fromField), { id: existing, reason: 'phone' });
  const fromName = amoContactKeys(amoContact(2, 'Пётр 8 (495) 123-45-67'), NO_FIELDS);
  assert.deepEqual(index.find('contact', fromName), { id: existing, reason: 'phone' });
  // городской без восьмёрки: перенос запишет его по маске +7 (495) …, база сверит по маске
  const bare = amoContactKeys(amoContact(3, 'Пётр', { phones: ['4951234567'] }), NO_FIELDS);
  assert.deepEqual(index.find('contact', bare), { id: existing, reason: 'phone' });
});

test('контакт: ИНН из своего поля — совпадение и в одной компании у разных людей (триггер ИНН исключения не знает)', () => {
  const db = fresh();
  const { contact, company, innField, setValue } = crm(db);
  const office = company('ООО Ромашка');
  const field = innField('contact');
  const ivan = contact('Иван Петров', { company: office });
  setValue(field, ivan, '500100732259');
  const index = loadKeyIndex(db);
  const names = new Map([[5, 'ИНН']]);
  const anna = amoContactKeys(
    amoContact(1, 'Анна Сидорова', { fields: [{ field_id: 5, values: [{ value: '500100732259' }] }] }),
    names,
  );
  assert.deepEqual(index.find('contact', { ...anna, companyId: office }), { id: ivan, reason: 'inn' });
  const annaId = contact('Анна Сидорова', { company: office });
  assert.throws(() => setValue(field, annaId, '500100732259'), DUP);
});

test('пустой контакт ОМА: без ключей, ничего не находит', () => {
  const index = new KeyIndex();
  const empty = amoContactKeys({ id: 1, name: 'Без контактов', custom_fields_values: null }, NO_FIELDS);
  assert.deepEqual(empty, { keys: [], person: personKey('Без контактов'), phones: [], emails: [] });
  assert.equal(index.find('contact', empty), null);
  assert.deepEqual(amoCompanyKeys({ id: 2, name: 'X', custom_fields_values: null }), {
    keys: [],
    inn: '',
    phones: [],
    emails: [],
    site: '',
  });
});
