// Сотрудник с областью «только свои» по контактам и компаниям: что видно, что скрыто, что можно создать.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectFields, hasId, peek, startApi, uniq, uniqueToken } from './api-harness.mjs';

const api = await startApi('scope');
const { admin, db } = api;
const stageId = api.stages[0].id;

// сотрудник, администратор-владелец записей и сделка сотрудника, связанная с контактом и компанией
// у каждой компании свой телефон: одинаковый — дубль, его база не запишет (server/duplicate-guard.js)
let companies = 0;
const companyPhone = () => `+7 000 000-${String(++companies).padStart(2, '0')}-01`;

async function scenario(label, extraRights = {}) {
  const tag = uniqueToken();
  const staff = await api.addMember(`Сотрудник ${label}`, {
    role: 'member',
    contact_access: 'own',
    company_access: 'own',
    ...extraRights,
  });
  const phone = companyPhone();
  const company = { ...(await admin.post('/companies', { name: `${tag} Ltd`, phone }, 201)), phone };
  const contact = await admin.post('/contacts', { name: `${tag} Person`, company_id: company.id }, 201);
  const deal = await admin.post(
    '/deals',
    { name: `${tag} deal`, stage_id: stageId, contact_id: contact.id, company_id: company.id, owner_id: staff.user.id },
    201,
  );
  const task = await admin.post(
    '/tasks',
    { title: `${tag} task`, contact_id: contact.id, owner_id: staff.user.id },
    201,
  );
  return { tag, staff, company, contact, deal, task, me: staff.client };
}

test('без «Базы» видны свои записи и связанные с видимой сделкой', async () => {
  const s = await scenario('visible');
  assert.deepEqual(
    (await s.me.get('/contacts')).map(row => row.id),
    [s.contact.id],
  );
  assert.deepEqual(
    (await s.me.get('/companies')).map(row => row.id),
    [s.company.id],
  );
  assert.equal((await s.me.get(`/entity-list?kind=all&q=${s.tag}`)).total, 2);
  assert.deepEqual(
    (await s.me.get(`/search?q=${s.tag}`)).contacts.map(row => row.id),
    [s.contact.id],
  );
  // сделка находится и по видимому контакту, задача на нём тоже видна
  assert.ok(hasId((await s.me.get(`/search?q=${s.tag}`)).deals, s.deal.id));
  assert.ok(hasId(await s.me.get('/tasks?state=all'), s.task.id));
});

test('карточка видимой сделки показывает контакт и компанию, копия сделки их сохраняет', async () => {
  const s = await scenario('card');
  const card = await s.me.get(`/deals/${s.deal.id}`);
  expectFields(card, {
    contact_name: `${s.tag} Person`,
    company_name: `${s.tag} Ltd`,
    company_phone: s.company.phone,
  });
  assert.deepEqual(
    card.contacts.map(row => row.id),
    [s.contact.id],
  );

  const copy = await s.me.post(`/deals/${s.deal.id}/duplicate`, null, 201);
  const copied = await s.me.get(`/deals/${copy.id}`);
  expectFields(copied, { company_id: s.company.id, contact_id: s.contact.id });
  assert.deepEqual(
    copied.contacts.map(row => row.id),
    [s.contact.id],
  );
});

test('быстрая сделка сотрудника: чужой владелец нового контакта или компании даёт 403', async () => {
  const s = await scenario('quick');
  const foreignOwner = { stage_id: stageId, owner_id: api.owner.id };
  await s.me.post('/deals/quick', { name: 'Wrong contact owner', ...foreignOwner, contact_name: 'New Person' }, 403);
  await s.me.post('/deals/quick', { name: 'Wrong company owner', ...foreignOwner, company_name: 'New Company' }, 403);
});

test('после отвязки сделки контакт и компания снова чужие: ссылки на них отклоняются', async () => {
  const s = await scenario('detach');
  await s.me.get(`/contacts/${s.contact.id}`);
  await s.me.get(`/companies/${s.company.id}`);
  await s.me.patch(`/deals/${s.deal.id}`, { contact_id: null, company_id: null });

  // невидимые контакт и компания в теле запроса ведут себя как несуществующие
  await s.me.post('/deals/quick', { name: 'Hidden contact', stage_id: stageId, contact_id: s.contact.id }, 400);
  await s.me.post('/deals/quick', { name: 'Hidden company', stage_id: stageId, company_id: s.company.id }, 400);
  await s.me.post('/tasks', { title: 'Hidden client', contact_id: s.contact.id }, 400);
  await s.me.patch(`/deals/${s.deal.id}`, { contact_id: s.contact.id }, 400);
  await s.me.post(`/deals/${s.deal.id}/contacts`, { contact_id: s.contact.id }, 400);

  await s.me.get(`/contacts/${s.contact.id}`, 404);
  await s.me.get(`/companies/${s.company.id}`, 404);
  await s.me.patch(`/contacts/${s.contact.id}`, { name: 'Changed' }, 404);
  await s.me.del(`/companies/${s.company.id}`, null, 404);
  await s.me.post(`/entity-notes/contact/${s.contact.id}`, { body: 'secret' }, 404);
  const hidden = { kind: 'contact', ids: [s.contact.id] };
  await s.me.post('/entities/bulk', { ...hidden, action: 'tags', mode: 'add', tags: 'secret' }, 404);
  await s.me.post('/entities/bulk-delete', { kind: 'company', ids: [s.company.id] }, 404);
  await s.me.post('/entities/bulk-task', { ...hidden, title: 'Hidden task' }, 404);
});

test('своя задача на скрытом контакте видна, правится, но связь с контактом остаётся', async () => {
  const s = await scenario('keeplink');
  await s.me.patch(`/deals/${s.deal.id}`, { contact_id: null, company_id: null });
  await s.me.patch(`/tasks/${s.task.id}`, { title: 'Changed', contact_id: null });
  assert.deepEqual(peek(db, 'SELECT title,contact_id FROM tasks WHERE id=?', s.task.id), {
    title: 'Changed',
    contact_id: s.contact.id,
  });
  await s.me.del(`/tasks/${s.task.id}`);
  await s.me.post(`/tasks/${s.task.id}/restore`);
});

test('контакт из карточки сделки сотрудника достаётся ему; пустое имя отклоняется', async () => {
  const s = await scenario('fromdeal');
  await s.me.patch(`/deals/${s.deal.id}`, { contact_id: null, company_id: null });
  const countContacts = () => peek(db, 'SELECT COUNT(*) count FROM contacts').count;
  const before = countContacts();
  await s.me.post(`/deals/${s.deal.id}/contacts/new`, { name: '   ' }, 400);
  assert.equal(countContacts(), before);

  const created = await s.me.post(
    `/deals/${s.deal.id}/contacts/new`,
    { name: 'Created from deal', phone: '+7 999 111-22-33', email: 'deal-contact@example.test', position: 'Buyer' },
    201,
  );
  expectFields(await s.me.get(`/contacts/${created.id}`), {
    owner_id: s.staff.user.id,
    company_id: null,
    position: 'Buyer',
  });
  const card = await s.me.get(`/deals/${s.deal.id}`);
  assert.equal(card.contact_id, created.id);
  assert.ok(hasId(card.contacts, created.id));
});

test('сотрудник «только свои» не может назначить владельцем кого-то другого', async () => {
  const s = await scenario('owner');
  await s.me.patch(`/deals/${s.deal.id}`, { contact_id: null, company_id: null });
  await s.me.post('/contacts', { name: 'Someone else', owner_id: api.owner.id }, 403);
  await s.me.post('/companies', { name: 'Someone else', owner_id: api.owner.id }, 403);
});

test('импорт CSV сотрудником записывает контакты и компании на него', async () => {
  const s = await scenario('import');
  await s.me.patch(`/deals/${s.deal.id}`, { contact_id: null, company_id: null });
  const person = `Imported ${s.tag}`;
  const result = await s.me.post('/import/contacts.csv', {
    csv: `name,company_name,owner_name\n${person},${s.tag} Ltd,Owner`,
  });
  assert.equal(result.imported, 1);
  const row = (await s.me.get(`/contacts?q=${person}`))[0];
  assert.equal(row.owner_id, s.staff.user.id);
  assert.ok(row.company_id !== s.company.id, 'импорт не привязал контакт к чужой компании');
  assert.equal((await s.me.get(`/companies/${row.company_id}`)).owner_id, s.staff.user.id);
});

test('передача записей сотруднику открывает их ему и показывает владельца администратору', async () => {
  const s = await scenario('handover');
  await s.me.patch(`/deals/${s.deal.id}`, { contact_id: null, company_id: null });
  await s.me.get(`/contacts/${s.contact.id}`, 404);
  await admin.patch(`/companies/${s.company.id}`, { owner_id: s.staff.user.id });
  await admin.patch(`/contacts/${s.contact.id}`, { owner_id: s.staff.user.id });

  expectFields(await s.me.get(`/contacts/${s.contact.id}`), { name: `${s.tag} Person` });
  expectFields(await s.me.get(`/companies/${s.company.id}`), { name: `${s.tag} Ltd` });
  assert.equal((await admin.get(`/companies/${s.company.id}`)).owner_name, `Сотрудник handover`);
  assert.equal((await admin.get(`/contacts/${s.contact.id}`)).owner_id, s.staff.user.id);
  const listed = await admin.get(`/entity-list?kind=all&q=${s.tag}`);
  assert.ok(listed.items.every(row => row.owner_name === 'Сотрудник handover'));
});

test('сотрудник «только свои» по сделкам и задачам видит только своё и закрытое не трогает', async () => {
  const own = await api.addMember('Только свои', {
    role: 'member',
    deal_access: 'own',
    task_access: 'own',
    contact_access: 'own',
    company_access: 'own',
  });
  const foreignName = uniq('Чужая');
  const foreign = await admin.post(
    '/deals',
    { name: foreignName, stage_id: stageId, owner_id: api.owner.id, price: 500 },
    201,
  );
  const foreignTask = await admin.post(
    '/tasks',
    { title: uniq('Чужая задача'), deal_id: foreign.id, owner_id: api.owner.id },
    201,
  );
  const mineName = uniq('Моя');
  const mine = await own.client.post(
    '/deals',
    { name: mineName, stage_id: stageId, owner_id: own.user.id, price: 7000 },
    201,
  );
  const myTask = await own.client.post(
    '/tasks',
    { title: uniq('Моя задача'), deal_id: mine.id, owner_id: own.user.id },
    201,
  );

  // чужая сделка отвечает как несуществующая, вместе с задачами и файлами
  await own.client.get(`/deals/${foreign.id}`, 404);
  await own.client.patch(`/deals/${foreign.id}`, { name: 'Blocked' }, 404);
  await own.client.post(`/deals/${foreign.id}/duplicate`, null, 404);
  await own.client.del(`/deals/${foreign.id}`, null, 404);
  await own.client.post(`/deals/${foreign.id}/notes`, { body: 'Blocked' }, 404);
  await own.client.patch(`/tasks/${foreignTask.id}`, { completed: false }, 404);
  await own.client.post('/deals/bulk', { ids: [mine.id, foreign.id], action: 'delete' }, 404);
  await own.client.post('/tasks', { title: 'Blocked', deal_id: foreign.id }, 400);
  assert.equal((await own.client.get(`/deals/${mine.id}`)).name, mineName);
  assert.doesNotMatch(await own.client.get('/export/deals.csv'), new RegExp(foreignName));

  const pipelineId = api.pipeline.id;
  const visibleDeals = (await own.client.get(`/deals?pipeline_id=${pipelineId}`)).map(row => row.id);
  assert.deepEqual(visibleDeals, [mine.id]);
  assert.deepEqual(
    (await own.client.get('/tasks?state=all')).map(row => row.id),
    [myTask.id],
  );

  // своя сделка: удаление, корзина и восстановление
  await own.client.del(`/deals/${mine.id}`, { reason: 'Не целевой' });
  assert.deepEqual(
    (await own.client.get('/trash/deals')).map(row => row.id),
    [mine.id],
  );
  await own.client.post(`/deals/${mine.id}/restore`);
  assert.equal((await own.client.get(`/deals/${mine.id}`)).name, mineName);
  await own.client.post('/deals', { name: 'Blocked', stage_id: stageId, owner_id: api.owner.id }, 403);
  await own.client.post('/tasks', { title: 'Blocked', owner_id: api.owner.id }, 403);
});

test('карточки сотрудника «только свои» не показывают чужие сделки и задачи, свои показывают', async () => {
  const s = await scenario('cards', { deal_access: 'own', task_access: 'own' });
  const mineDeal = await s.me.post(
    '/deals',
    {
      name: `${s.tag} own`,
      stage_id: stageId,
      owner_id: s.staff.user.id,
      company_id: s.company.id,
      contact_id: s.contact.id,
      price: 7000,
    },
    201,
  );
  // сделка из сценария принадлежит сотруднику; чужую (администратора) заводим отдельно и привязываем к тем же записям
  const foreign = await admin.post(
    '/deals',
    {
      name: `${s.tag} foreign`,
      stage_id: stageId,
      owner_id: api.owner.id,
      company_id: s.company.id,
      contact_id: s.contact.id,
    },
    201,
  );
  await s.me.patch(`/deals/${s.deal.id}`, { contact_id: null, company_id: null });
  await admin.patch(`/companies/${s.company.id}`, { owner_id: s.staff.user.id });
  await admin.patch(`/contacts/${s.contact.id}`, { owner_id: s.staff.user.id });

  assert.equal((await s.me.get('/me')).deal_scope, 'own');
  assert.ok(!hasId(await s.me.get(`/deals?pipeline_id=${api.pipeline.id}`), foreign.id));
  assert.ok(hasId(await s.me.get(`/deals?pipeline_id=${api.pipeline.id}`), mineDeal.id));
  const contactCard = await s.me.get(`/contacts/${s.contact.id}`);
  assert.ok(hasId(contactCard.deals, mineDeal.id));
  assert.ok(!hasId(contactCard.deals, foreign.id));
  assert.ok(!hasId((await s.me.get(`/companies/${s.company.id}`)).deals, foreign.id));
  const foreignTask = await admin.post('/tasks', { title: 'Чужая', deal_id: foreign.id, owner_id: api.owner.id }, 201);
  assert.ok(!(await s.me.get(`/contacts/${s.contact.id}`)).tasks.some(row => row.id === foreignTask.id));
});

test('сотрудник не видит связанные сделки, чужие для него', async () => {
  const own = await api.addMember('Связанные сделки', { role: 'member', deal_access: 'own', task_access: 'own' });
  const client = await admin.post('/contacts', { name: uniq('Общий контакт') }, 201);
  const open = await admin.post(
    '/deals',
    { name: uniq('Открытая'), stage_id: stageId, contact_id: client.id, owner_id: api.owner.id },
    201,
  );
  const mine = await admin.post(
    '/deals',
    { name: uniq('Моя'), stage_id: stageId, contact_id: client.id, owner_id: own.user.id },
    201,
  );
  const sibling = await admin.post(
    '/deals',
    { name: 'Follow-up pilot', stage_id: stageId, contact_id: client.id, owner_id: api.owner.id, price: 10000 },
    201,
  );
  await admin.patch(`/deals/${sibling.id}`, { stage_id: api.lostStage.id, loss_reason: 'Долго не отвечает' });

  const related = (await admin.get(`/deals/${open.id}`)).related_deals;
  assert.ok(related.some(row => row.id === sibling.id && row.name === 'Follow-up pilot'));
  assert.ok(hasId((await admin.get(`/deals/${sibling.id}`)).related_deals, open.id));
  const seen = (await own.client.get(`/deals/${mine.id}`)).related_deals;
  assert.ok(!seen.some(row => row.id === open.id || row.id === sibling.id));
});
