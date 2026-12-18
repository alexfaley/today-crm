// Поля «Почта 2» и «Почта 3» у контакта и компании (переезд из amo): колонки, раскладка почт по пустым полям,
// защита от дублей по всем трём, скрытие без see.contact_details, поиск, API v4 и CSV.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendEmails } from '../server/duplicates.js';
import { startApi, uniqueToken } from './api-harness.mjs';

test('appendEmails: новые почты идут в пустые поля, совпавшие в любом регистре не повторяются', () => {
  assert.deepEqual(appendEmails({ email: 'a@x.ru', email2: '', email3: '' }, ['b@x.ru', 'A@x.ru']), {
    email: 'a@x.ru',
    email2: 'b@x.ru',
    email3: '',
  });
  assert.deepEqual(appendEmails({ email: '', email2: '', email3: '' }, ['a@x.ru', 'b@x.ru', 'c@x.ru']), {
    email: 'a@x.ru',
    email2: 'b@x.ru',
    email3: 'c@x.ru',
  });
});

test('appendEmails: четвёртая и следующие почты идут через запятую в «Почту 3»', () => {
  const out = appendEmails({ email: 'a@x.ru', email2: 'b@x.ru', email3: 'c@x.ru' }, ['d@x.ru', 'e@x.ru']);
  assert.equal(out.email3, 'c@x.ru, d@x.ru, e@x.ru');
  assert.equal(appendEmails(out, ['E@x.ru', 'c@x.ru']).email3, 'c@x.ru, d@x.ru, e@x.ru');
});

const api = await startApi('contact-emails');
const { admin, db } = api;
const word = uniqueToken()
  .replace(/[^a-z0-9]/gi, '')
  .toLowerCase();
const mail = name => `${name}${word}@x.ru`;

test('контакт хранит почту 2 и 3; та же почта у другого контакта — 409, в любой из трёх колонок', async () => {
  const first = await admin.post(
    '/contacts',
    { name: 'Первый ' + word, email: mail('one'), email2: mail('two'), email3: mail('three') },
    201,
  );
  const got = await admin.get(`/contacts/${first.id}`);
  assert.equal(got.email2, mail('two'));
  assert.equal(got.email3, mail('three'));
  await admin.post('/contacts', { name: 'Второй ' + word, email: mail('two').toUpperCase() }, 409);
  await admin.post('/contacts', { name: 'Третий ' + word, email: mail('three') }, 409);
  await admin.post('/contacts', { name: 'Четвёртый ' + word, email2: mail('one') }, 409);
  const other = await admin.post('/contacts', { name: 'Пятый ' + word, email: mail('free') }, 201);
  await admin.patch(`/contacts/${other.id}`, { email2: mail('three') }, 409);
  await admin.patch(`/contacts/${other.id}`, { email2: mail('free2') });
  assert.equal((await admin.get(`/contacts/${other.id}`)).email2, mail('free2'));
});

test('компания хранит почту 2 и 3', async () => {
  const company = await admin.post(
    '/companies',
    { name: 'Фирма ' + word, phone: '+7 000 111-22-33', email: mail('co1'), email2: mail('co2') },
    201,
  );
  assert.equal((await admin.get(`/companies/${company.id}`)).email2, mail('co2'));
  await admin.post('/companies', { name: 'Другая ' + word, phone: '+7 000 111-22-44', email: mail('co2') }, 409);
  await admin.patch(`/companies/${company.id}`, { email3: mail('co3') });
  assert.equal((await admin.get(`/companies/${company.id}`)).email3, mail('co3'));
});

test('поиск находит контакт по второй почте', async () => {
  const found = await admin.get(`/search?q=${encodeURIComponent(mail('two'))}`);
  assert.ok(found.contacts.some(row => row.name === 'Первый ' + word));
});

test('API v4: у контакта три значения EMAIL', async () => {
  const id = db
    .prepare('SELECT id FROM contacts WHERE name=?')
    .pluck()
    .get('Первый ' + word);
  const key = await admin.post('/integrations/keys', { name: 'Почты ' + word, scopes: ['crm:read'] }, 201);
  const reply = await fetch(`${api.base}/v4/contacts/${id}`, { headers: { Authorization: `Bearer ${key.token}` } });
  assert.equal(reply.status, 200);
  const v4 = await reply.json();
  const email = v4.custom_fields_values.find(field => field.field_code === 'EMAIL');
  assert.deepEqual(
    email.values.map(item => item.value),
    [mail('one'), mail('two'), mail('three')],
  );
});

test('роль без see.contact_details получает пустые email2 и email3', async () => {
  const role = await admin.post(
    '/roles',
    {
      name: 'Без данных ' + word,
      kind: 'staff',
      deal_scope: 'all',
      pipeline_scope: 'all',
      rights: ['contacts.create', 'contacts.edit', 'section.base'],
    },
    201,
  );
  const credentials = { email: `nod${word}@example.test`, password: 'member-passphrase-1' };
  await admin.post('/users', { name: 'Без данных', ...credentials, role_id: role.id }, 201);
  const client = api.newClient();
  await client.logIn(credentials);
  const id = db
    .prepare('SELECT id FROM contacts WHERE name=?')
    .pluck()
    .get('Первый ' + word);
  const got = await client.get(`/contacts/${id}`);
  assert.equal(got.email, '');
  assert.equal(got.email2, '');
  assert.equal(got.email3, '');
});

test('CSV: колонки email2 и email3 выгружаются, колонки «Почта 2» и «Почта 3» загружаются', async () => {
  const csv = await admin.get('/export/contacts.csv');
  const header = csv.split('\n')[0];
  assert.match(header, /email2,email3/);
  assert.ok(csv.includes(mail('three')));
  const file = `Имя,Почта,Почта 2,Почта 3\nЗагруженный ${word},${mail('l1')},${mail('l2')},${mail('l3')}\n`;
  const done = await admin.post('/import/contacts.csv', { csv: file });
  assert.equal(done.imported, 1);
  const row = db.prepare('SELECT email,email2,email3 FROM contacts WHERE name=?').get('Загруженный ' + word);
  assert.deepEqual({ ...row }, { email: mail('l1'), email2: mail('l2'), email3: mail('l3') });
});
