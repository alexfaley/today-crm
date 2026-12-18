// Контакты и компании: создание, теги и история, списки и фильтры, массовые действия, свои поля, корзина, CSV.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectFields, hasId, peek, startApi, uniq, uniqueToken } from './api-harness.mjs';

const api = await startApi('contacts');
const { admin, db } = api;
const stageId = api.stages[0].id;
const token = uniqueToken;

// у каждой компании свой телефон: одинаковый — дубль, его база не запишет (server/duplicate-guard.js)
let companies = 0;
const companyPhone = () => `+7 000 000-${String(++companies).padStart(2, '0')}-01`;

async function pair(label = 'Пара') {
  const tag = token(label);
  const company = await admin.post('/companies', { name: `${tag} Ltd`, phone: companyPhone() }, 201);
  const contact = await admin.post('/contacts', { name: `${tag} Person`, company_id: company.id }, 201);
  return { tag, company, contact };
}

test('новые контакт и компания достаются создавшему администратору', async () => {
  const { company, contact } = await pair();
  assert.equal((await admin.get(`/companies/${company.id}`)).owner_id, api.owner.id);
  assert.equal((await admin.get(`/contacts/${contact.id}`)).owner_name, 'Owner');
  await admin.post('/contacts', { name: 'Bad link', company_id: 999999 }, 400);
});

test('теги и история: события пишутся один раз, повторное сохранение того же ничего не меняет', async () => {
  const { company, contact } = await pair('История');
  const staff = await api.addMember('Новый ответственный');
  await admin.patch(`/contacts/${contact.id}`, { owner_id: staff.user.id });
  await admin.patch(`/companies/${company.id}`, { owner_id: staff.user.id });
  await admin.patch(`/contacts/${contact.id}`, { owner_id: 999999 }, 400);
  await admin.patch(`/companies/${company.id}`, { owner_id: 999999 }, 400);

  await admin.patch(`/companies/${company.id}`, { tags: 'Ключевой клиент, Партнёр' });
  await admin.patch(`/contacts/${contact.id}`, { tags: 'ЛПР, Встреча' });
  assert.equal((await admin.get(`/companies/${company.id}`)).tags, 'Ключевой клиент, Партнёр');
  assert.equal((await admin.get(`/contacts/${contact.id}`)).tags, 'ЛПР, Встреча');

  const events = (await admin.get(`/contacts/${contact.id}`)).activity;
  assert.ok(events.find(row => row.author === 'Owner' && row.event === 'Контакт создан'));
  assert.ok(events.find(row => /Ответственный/.test(row.event) && row.event.includes('Новый ответственный')));
  assert.ok(events.find(row => /Теги/.test(row.event) && row.event.includes('ЛПР, Встреча')));
  await admin.patch(`/contacts/${contact.id}`, { tags: 'ЛПР, Встреча' });
  assert.equal((await admin.get(`/contacts/${contact.id}`)).activity.length, events.length);
  const companyEvents = (await admin.get(`/companies/${company.id}`)).activity.map(row => row.event);
  assert.ok(companyEvents.includes('Компания создана'));
  assert.ok((await admin.get('/export/companies.csv')).includes('"Ключевой клиент, Партнёр"'));
});

test('список записей фильтруется по строке, тегу и владельцу', async () => {
  const { company, contact, tag } = await pair('Фильтр');
  const staff = await api.addMember('Владелец списка');
  const word = token('Метка');
  await admin.patch(`/companies/${company.id}`, { tags: `Партнёр${word}`, owner_id: staff.user.id });
  await admin.patch(`/contacts/${contact.id}`, { tags: `Встреча${word}`, owner_id: staff.user.id });
  const names = response => response.items.map(row => row.name);
  const list = path => admin.get(`/entity-list?${path}`);

  assert.deepEqual(names(await list(`kind=all&q=Партнёр${word}`)), [`${tag} Ltd`]);
  assert.deepEqual(names(await list(`kind=contact&q=Встреча${word}`)), [`${tag} Person`]);
  const lower = encodeURIComponent(`партнёр${word}`);
  assert.deepEqual(names(await list(`kind=all&owner_id=${staff.user.id}&tag=${lower}`)), [`${tag} Ltd`]);
  const lowerMeeting = encodeURIComponent(`встреча${word}`);
  assert.deepEqual(names(await list(`kind=contact&owner_id=${staff.user.id}&tag=${lowerMeeting}`)), [`${tag} Person`]);
  // часть тега тегом не считается
  assert.equal((await list(`kind=all&tag=${encodeURIComponent('Парт')}`)).total, 0);
  const counts = await admin.get('/entity-tags?kind=all');
  assert.ok(counts.some(row => row.tag === `Партнёр${word}` && row.count === 1));
  await admin.get('/entity-list?kind=all&owner_id=bad', 400);
  assert.deepEqual((await list(`kind=all&q=${tag}`)).items.map(row => row._kind).sort(), ['company', 'contact']);
});

test('список делится на страницы, размер страницы ограничен', async () => {
  const prefix = token('Страница');
  const add = db.prepare('INSERT INTO companies (name) VALUES (?)');
  for (let n = 0; n < 31; n++) add.run(`${prefix} ${String(n).padStart(2, '0')}`);
  const first = await admin.get(`/entity-list?kind=company&q=${prefix}&page=1&page_size=25`);
  const second = await admin.get(`/entity-list?kind=company&q=${prefix}&page=2&page_size=25`);
  assert.equal(first.total, 31);
  assert.deepEqual([first.items.length, second.items.length], [25, 6]);
  const ids = new Set(first.items.concat(second.items).map(row => row.id));
  assert.equal(ids.size, 31);
  await admin.get('/entity-list?kind=company&page_size=123', 400);
});

test('готовые отборы списка: просрочено, без задач, без сделок, период создания', async () => {
  const { company, contact, tag } = await pair('Отбор');
  const deal = await admin.post(
    '/deals',
    { name: `${tag} deal`, stage_id: stageId, contact_id: contact.id, company_id: company.id },
    201,
  );
  await admin.post(
    '/tasks',
    { title: 'Просроченный звонок', deal_id: deal.id, due_at: new Date(Date.now() - 3600000).toISOString() },
    201,
  );
  const lonely = token('Одинокая');
  const lonelyCompanies = [];
  for (let n = 0; n < 3; n++) lonelyCompanies.push(await admin.post('/companies', { name: `${lonely} ${n}` }, 201));
  await admin.post(
    '/entities/bulk-task',
    { kind: 'company', ids: [lonelyCompanies[0].id], title: 'Check account' },
    201,
  );

  const total = path => admin.get(`/entity-list?${path}`).then(row => row.total);
  assert.equal(await total(`kind=contact&q=${tag}&preset=overdue`), 1);
  assert.equal(await total(`kind=company&q=${tag}&preset=overdue`), 1);
  assert.equal(await total(`kind=contact&q=${tag}&preset=no_tasks`), 0);
  assert.equal(await total(`kind=contact&q=${tag}&preset=no_deals`), 0);
  assert.equal(await total(`kind=company&q=${lonely}&preset=no_deals`), 3);
  assert.equal(await total(`kind=company&q=${lonely}&preset=no_tasks`), 2);
  assert.equal(await total('kind=all&created_from=2099-01-01'), 0);
  await admin.get('/entity-list?kind=all&preset=unknown', 400);
  await admin.get('/entity-list?kind=all&created_from=2026-12-01&created_to=2026-01-01', 400);
});

test('массовые действия с контактами: владелец, теги, пределы и откат при ошибке', async () => {
  const { contact, tag } = await pair('Массовые');
  const second = await admin.post('/contacts', { name: `${tag} Second` }, 201);
  const staff = await api.addMember('Массовый владелец');
  const ids = [contact.id, second.id];
  const tagsOf = async row => (await admin.get(`/contacts/${row.id}`)).tags;
  await admin.patch(`/contacts/${contact.id}`, { tags: 'ЛПР, Встреча' });

  await admin.post(
    '/entities/bulk',
    { kind: 'contact', ids: [...ids, 999999], action: 'owner', owner_id: staff.user.id },
    404,
  );
  assert.equal((await admin.get(`/contacts/${second.id}`)).owner_id, api.owner.id);
  await admin.post('/entities/bulk', { kind: 'contact', ids, action: 'owner', owner_id: staff.user.id });
  assert.equal((await admin.get(`/contacts/${second.id}`)).owner_name, 'Массовый владелец');

  const tagsAction = (mode, tags) => admin.post('/entities/bulk', { kind: 'contact', ids, action: 'tags', mode, tags });
  await tagsAction('add', 'Пилот, лпр');
  assert.equal(await tagsOf(contact), 'ЛПР, Встреча, Пилот');
  assert.equal(await tagsOf(second), 'Пилот, лпр');
  await tagsAction('remove', 'ЛПР');
  assert.equal(await tagsOf(second), 'Пилот');
  await tagsAction('replace', 'ЛПР, Встреча');
  const tooLong = { kind: 'contact', ids: [contact.id], action: 'tags', mode: 'add', tags: 'x'.repeat(1001) };
  await admin.post('/entities/bulk', tooLong, 400);
  assert.equal(await tagsOf(contact), 'ЛПР, Встреча');
  await admin.post(
    '/entities/bulk',
    { kind: 'contact', ids: [contact.id], action: 'tags', mode: 'bad', tags: 'X' },
    400,
  );
});

test('массовые теги компаний пишутся в историю каждой', async () => {
  const { company, tag } = await pair('Теги компаний');
  const other = await admin.post('/companies', { name: `${tag} Other` }, 201);
  await admin.post('/entities/bulk', {
    kind: 'company',
    ids: [company.id, other.id],
    action: 'tags',
    mode: 'add',
    tags: 'Активный',
  });
  const card = await admin.get(`/companies/${company.id}`);
  assert.ok(card.tags.includes('Активный'));
  assert.ok(card.activity.some(row => row.event.includes('Активный')));
  await admin.post('/entities/bulk', {
    kind: 'company',
    ids: [company.id],
    action: 'tags',
    mode: 'replace',
    tags: 'Ключевой клиент, Партнёр',
  });
  assert.equal((await admin.get(`/companies/${company.id}`)).tags, 'Ключевой клиент, Партнёр');
});

test('свои поля контактов и компаний: значения, поиск, история, карточка', async () => {
  const { company, contact, tag } = await pair('Поля');
  const field = await admin.post(
    '/custom-fields',
    { entity_type: 'contact', name: uniq('Профиль'), field_type: 'text' },
    201,
  );
  const value = `Лицо ${token('решение')}`;
  await admin.put(`/custom-fields/${field.id}/values/${contact.id}`, { value });
  assert.ok(hasId((await admin.get(`/search?q=${encodeURIComponent(value)}`)).contacts, contact.id));

  const row = (await admin.get(`/entity-list?kind=contact&q=${tag}%20Person`)).items[0];
  assert.equal(JSON.parse(row.custom_values)[String(field.id)], value);
  const history = (await admin.get(`/contacts/${contact.id}`)).activity;
  assert.ok(history.some(item => item.event.includes(field.name) && item.event.includes(value)));

  // карточка собирает связанные сделки, поля, заметки; карточка компании — контакты
  const deal = await admin.post('/deals', { name: `${tag} deal`, stage_id: stageId, contact_id: contact.id }, 201);
  await admin.post(`/entity-notes/contact/${contact.id}`, { body: 'Introduced by partner' }, 201);
  const page = await admin.get(`/contacts/${contact.id}`);
  expectFields(page.deals[0], { id: deal.id });
  expectFields(
    page.custom_fields.find(item => item.id === field.id),
    { value },
  );
  expectFields(page.timeline_notes[0], { body: 'Introduced by partner' });
  expectFields((await admin.get(`/companies/${company.id}`)).contacts[0], { id: contact.id });
});

test('личные колонки списка контактов и компаний', async () => {
  const staff = await api.addMember('Колонки списка');
  const field = await admin.post(
    '/custom-fields',
    { entity_type: 'contact', name: uniq('Колонка'), field_type: 'text' },
    201,
  );
  const dealField = await admin.post(
    '/custom-fields',
    { entity_type: 'deal', name: uniq('Сделочное'), field_type: 'url' },
    201,
  );
  const me = staff.client;
  assert.deepEqual((await me.get('/me/entity-columns?kind=contact')).columns, [
    'name',
    'company',
    'owner',
    'phone',
    'email',
  ]);
  const chosen = ['name', `field:${field.id}`, 'owner'];
  await me.put('/me/entity-columns', { kind: 'contact', columns: chosen });
  assert.deepEqual((await me.get('/me/entity-columns?kind=contact')).columns, chosen);
  assert.deepEqual((await me.get('/me/entity-columns?kind=company')).columns, ['name', 'owner', 'phone', 'email']);
  await me.put('/me/entity-columns', { kind: 'contact', columns: ['name', `field:${dealField.id}`] }, 400);
  await me.put('/me/entity-columns', { kind: 'contact', columns: ['owner'] }, 400);
});

test('массовое заполнение своего поля: проверка типа, все или ничего', async () => {
  const { contact, company, tag } = await pair('Массовое поле');
  const second = await admin.post('/contacts', { name: `${tag} Second`, company_id: company.id }, 201);
  const second2 = await admin.post('/companies', { name: `${tag} Other` }, 201);
  const contactField = await admin.post(
    '/custom-fields',
    { entity_type: 'contact', name: uniq('Статус'), field_type: 'text' },
    201,
  );
  const companyField = await admin.post(
    '/custom-fields',
    { entity_type: 'company', name: uniq('Документ'), field_type: 'url' },
    201,
  );
  await admin.put(`/custom-fields/${contactField.id}/values/${contact.id}`, { value: 'Decision maker' });
  const contactValue = async row =>
    (await admin.get(`/contacts/${row.id}`)).custom_fields.find(f => f.id === contactField.id).value;

  await admin.post(
    '/entities/bulk-field',
    { kind: 'contact', ids: [contact.id, 999999], field_id: contactField.id, value: 'Updated' },
    404,
  );
  assert.equal(await contactValue(contact), 'Decision maker');
  await admin.post(
    '/entities/bulk-field',
    { kind: 'contact', ids: [contact.id, second.id], field_id: companyField.id, value: 'Wrong field' },
    400,
  );
  await admin.post('/entities/bulk-field', {
    kind: 'contact',
    ids: [contact.id, second.id],
    field_id: contactField.id,
    value: 'Qualified',
  });
  assert.equal(await contactValue(second), 'Qualified');

  const targets = { kind: 'company', ids: [company.id, second2.id], field_id: companyField.id };
  await admin.post('/entities/bulk-field', { ...targets, value: 'javascript:bad' }, 400);
  await admin.post('/entities/bulk-field', { ...targets, value: 'https://example.test/docs' });
  const docs = (await admin.get(`/companies/${company.id}`)).custom_fields.find(f => f.id === companyField.id);
  assert.equal(docs.value, 'https://example.test/docs');
  assert.ok(hasId((await admin.get('/search?q=docs')).companies, company.id));
});

test('корзина контактов и компаний: удаление скрывает связи, восстановление возвращает', async () => {
  const { company, contact, tag } = await pair('Корзина');
  const doomed = await admin.post('/contacts', { name: `${tag} Temporary`, company_id: company.id }, 201);
  const deal = await admin.post(
    '/deals',
    { name: `${tag} deal`, stage_id: stageId, contact_id: contact.id, company_id: company.id },
    201,
  );
  const task = await admin.post('/tasks', { title: 'Restore with contact', contact_id: contact.id }, 201);
  await admin.post('/entities/bulk-task', { kind: 'company', ids: [company.id], title: 'Company task' }, 201);

  await admin.post('/entities/bulk-delete', { kind: 'contact', ids: [doomed.id, 999999] }, 404);
  assert.equal((await admin.get(`/contacts/${doomed.id}`)).name, `${tag} Temporary`);
  await admin.post('/entities/bulk-delete', { kind: 'contact', ids: [doomed.id, contact.id] }, 200);
  const trash = (await admin.get('/trash/entities?kind=contact')).map(row => row.id);
  assert.ok(trash.includes(doomed.id) && trash.includes(contact.id));
  const found = await admin.get(`/entity-list?kind=contact&q=${tag} Person`);
  assert.ok(!found.items.some(row => row.id === contact.id));
  await admin.get(`/contacts/${contact.id}`, 404);
  assert.ok(!hasId(await admin.get('/tasks?state=all'), task.id));
  assert.equal((await admin.get(`/deals/${deal.id}`)).contact_name, null);
  assert.equal(peek(db, 'SELECT contact_id FROM deals WHERE id=?', deal.id).contact_id, contact.id);

  await admin.post(`/contacts/${contact.id}/restore`);
  const log = (await admin.get(`/contacts/${contact.id}`)).activity.slice(0, 2).map(row => row.event);
  assert.deepEqual(log, ['Запись восстановлена из корзины', 'Запись перемещена в корзину']);
  assert.equal((await admin.get(`/deals/${deal.id}`)).contact_name, `${tag} Person`);
  assert.ok(hasId(await admin.get('/tasks?state=all'), task.id));
  await admin.del(`/contacts/${doomed.id}`, null, 404);
  await admin.post(`/contacts/${doomed.id}/restore`);

  // удаление компании прячет её у контакта и задачи компании, восстановление возвращает
  await admin.del(`/companies/${company.id}`);
  assert.equal((await admin.get(`/entity-list?kind=company&q=${tag}`)).total, 0);
  assert.equal((await admin.get(`/contacts/${contact.id}`)).company_name, null);
  assert.equal(peek(db, 'SELECT company_id FROM contacts WHERE id=?', contact.id).company_id, company.id);
  await admin.post(`/companies/${company.id}/restore`);
  assert.equal((await admin.get(`/contacts/${contact.id}`)).company_name, `${tag} Ltd`);
});

test('импорт и выгрузка CSV: кавычки, разделители, теги, владельцы, ошибки', async () => {
  const north = `North ${token('Inc')}`;
  await admin.post('/import/companies.csv', {
    csv: `name,website,email\n"${north}, Inc",https://north.example,north@example.test\n,https://empty.example,\n`,
  });
  assert.ok((await admin.get('/export/companies.csv')).includes(`"${north}, Inc"`));

  const person = `Анна; Мария ${token('x')}`;
  await admin.post('/import/contacts.csv', {
    csv: `Имя;Компания;Телефон;Должность\n"${person}";"${north}, Inc";+7 999 000 00 00;Директор`,
  });
  const imported = peek(
    db,
    'SELECT c.*,co.name company_name FROM contacts c LEFT JOIN companies co ON co.id=c.company_id WHERE c.name=?',
    person,
  );
  expectFields(imported, { company_name: `${north}, Inc`, position: 'Директор' });
  const contactsCsv = await admin.get('/export/contacts.csv');
  assert.ok(contactsCsv.includes(`"${person}"`));
  assert.ok(contactsCsv.includes('owner_name'));

  const tagged = `Tagged ${token('c')}`;
  await admin.post('/import/contacts.csv', { csv: `name,tags\n${tagged},"VIP, Пилот"` });
  assert.equal((await admin.get(`/contacts?q=${tagged}`)).find(row => row.name === tagged).tags, 'VIP, Пилот');

  const staff = await api.addMember('Владелец импорта');
  const taggedCompany = `Tagged ${token('co')}`;
  await admin.post('/import/companies.csv', {
    csv: `name,tags,owner_name\n${taggedCompany},"Стратегия, VIP",Владелец импорта`,
  });
  const row = (await admin.get(`/companies?q=${taggedCompany}`)).find(item => item.name === taggedCompany);
  expectFields(row, { tags: 'Стратегия, VIP', owner_id: staff.user.id });
  const companiesCsv = await admin.get('/export/companies.csv');
  assert.ok(companiesCsv.includes('"Стратегия, VIP"'));

  const failure = await admin.post('/import/contacts.csv', { csv: 'email,phone\na@example.test,123' }, 400);
  assert.equal(failure.error, 'В CSV нужна колонка name или название записи');
});

test('экспорт контактов содержит теги с запятой в кавычках', async () => {
  const { contact } = await pair('Экспорт тегов');
  await admin.patch(`/contacts/${contact.id}`, { tags: 'ЛПР, Встреча' });
  assert.ok((await admin.get('/export/contacts.csv')).includes('"ЛПР, Встреча"'));
});
