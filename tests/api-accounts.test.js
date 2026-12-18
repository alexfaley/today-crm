// Вход, настройки рабочего пространства, сотрудники и группы, личные фильтры, макет карточки, запреты роли.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN_LOGIN, expectFields, startApi, uniq } from './api-harness.mjs';

const api = await startApi('accounts');
const { admin } = api;

test('без входа API закрыто, повторная первичная настройка отклоняется', async () => {
  const visitor = api.newClient();
  await visitor.get('/pipelines', 401);
  await visitor.post('/setup', { name: 'Second', email: 'second@example.test', password: 'second-passphrase' }, 409);
  await visitor.post('/login', { ...ADMIN_LOGIN, password: 'wrong' }, 401);
  await visitor.logIn(ADMIN_LOGIN);
  await visitor.get('/pipelines');
});

test('название рабочего пространства меняет только администратор', async () => {
  const before = await admin.get('/settings');
  assert.equal(before.name, 'today CRM');
  const title = uniq('Пилотное пространство');
  assert.equal((await admin.patch('/settings', { name: title })).name, title);

  const staff = await api.addMember('Сотрудник настроек');
  await staff.client.patch('/settings', { name: 'Чужое имя' }, 403);
  await staff.client.patch(`/users/${api.owner.id}`, { name: 'Взлом', email: ADMIN_LOGIN.email }, 403);
  assert.equal((await admin.get('/settings')).name, title);
});

test('группы сотрудников: уникальное имя, переименование отражается в списке, неверная группа отклоняется', async () => {
  const staff = await api.addMember('Группируемый');
  const profile = { name: 'Группируемый', email: staff.credentials.email };
  const groupName = uniq('Sales Team');
  const group = await admin.post('/user-groups', { name: groupName }, 201);
  await admin.post('/user-groups', { name: groupName.toUpperCase() }, 409);

  const groupOf = async () => (await admin.get('/users')).find(row => row.id === staff.user.id);
  await admin.patch(`/users/${staff.user.id}`, { ...profile, group_id: group.id });
  assert.equal((await groupOf()).group_name, groupName);

  const renamed = uniq('Account Executives');
  await admin.patch(`/user-groups/${group.id}`, { name: renamed });
  assert.equal((await groupOf()).group_name, renamed);

  await admin.patch(`/users/${staff.user.id}`, { ...profile, group_id: 999999 }, 400);
  await admin.patch(`/users/${staff.user.id}`, { ...profile, group_id: null });
  assert.equal((await groupOf()).group_id, null);

  // администратор не может сменить роль самому себе
  await admin.patch(`/users/${api.owner.id}`, { role_id: api.roleForOld(api.db, { role: 'member' }) }, 409);
});

test('сохранённые фильтры сделок: личные, без дублей по имени, с проверкой полей', async () => {
  const staff = await api.addMember('Владелец фильтров');
  const { client } = staff;
  const basic = {
    preset: 'open',
    name: '',
    owner: '',
    source: '',
    tag: '',
    stageIds: [],
    pipelineIds: [1],
    priceFrom: '',
    priceTo: '',
    createdFrom: '',
    createdTo: '',
  };
  const first = await client.post('/me/deal-filters', { name: 'Мои открытые', filter: basic });
  assert.equal((await client.get('/me/deal-filters'))[0].name, 'Мои открытые');

  // то же имя в другом регистре обновляет запись, а не создаёт вторую
  const again = await client.post('/me/deal-filters', { name: 'мои открытые', filter: { ...basic, preset: 'mine' } });
  assert.equal(again.id, first.id);
  assert.equal((await client.get('/me/deal-filters')).length, 1);
  await client.post('/me/deal-filters', { name: 'Некорректный', filter: { ...basic, preset: 'invalid' } }, 400);

  const rich = {
    ...basic,
    dateField: 'updated',
    owners: [String(staff.user.id)],
    tags: ['VIP'],
    fields: { 1: 'текст', 2: ['A', 'B'] },
    sources: ['Сайт'],
    tasks: 'overdue',
    createdBy: ['0'],
    updatedBy: [String(staff.user.id)],
  };
  const savedRich = await client.post('/me/deal-filters', { name: 'Полный', filter: rich });
  assert.deepEqual(savedRich.filter.fields, { 1: 'текст', 2: ['A', 'B'] });
  const broken = [{ tasks: 'всё' }, { owners: '1' }, { fields: { x: '1' } }, { evil: 1 }];
  for (const patch of broken) {
    await client.post('/me/deal-filters', { name: 'Плохой', filter: { ...rich, ...patch } }, 400);
  }

  // переименование: своё имя свободно, чужое занято, пустое и несуществующее отклоняются
  const renamed = await client.patch(`/me/deal-filters/${savedRich.id}`, { name: 'Полный фильтр' });
  assert.equal(renamed.name, 'Полный фильтр');
  await client.patch(`/me/deal-filters/${savedRich.id}`, { name: 'МОИ ОТКРЫТЫЕ' }, 409);
  await client.patch(`/me/deal-filters/${savedRich.id}`, { name: '  ' }, 400);
  await client.patch('/me/deal-filters/999999', { name: 'Нет' }, 404);

  // чужой фильтр не виден и не удаляется
  assert.deepEqual(await admin.get('/me/deal-filters'), []);
  await admin.del(`/me/deal-filters/${first.id}`, null, 404);
});

test('макет карточки воронки: значения по умолчанию, замена, ошибки и запрет сотруднику', async () => {
  const { pipeline } = await api.addPipeline();
  const url = `/pipelines/${pipeline.id}/card-layout`;
  const initial = await admin.get(url);
  assert.deepEqual(initial.fields, ['client', 'updated', 'tags', 'task']);
  assert.equal(initial.show_avatar, false);

  const chosen = await admin.put(url, { fields: ['client', 'price', 'task'] });
  assert.deepEqual(chosen.fields, ['client', 'price', 'task']);
  assert.deepEqual((await admin.get(url)).fields, ['client', 'price', 'task']);
  const shown = await admin.put(url, { fields: ['client', 'last_communication'], show_avatar: false });
  assert.equal(shown.show_avatar, false);
  assert.equal((await admin.get(url)).show_avatar, false);
  await admin.put(url, { fields: ['client'], show_avatar: 'false' }, 400);
  await admin.put(url, { fields: ['client', 'price', 'task'], show_avatar: false });
  await admin.put(url, { fields: ['client', 'client'] }, 400);
  await admin.put(url, { fields: [] }, 400);

  const staff = await api.addMember('Читатель макета');
  assert.deepEqual((await staff.client.get(url)).fields, ['client', 'price', 'task']);
  await staff.client.put(url, { fields: ['owner'] }, 403);
});

test('название воронки меняется и сразу видно в списке', async () => {
  const { pipeline } = await api.addPipeline();
  const title = uniq('Основная');
  await admin.patch(`/pipelines/${pipeline.id}`, { name: title });
  const names = (await admin.get('/pipelines')).map(row => row.name);
  assert.ok(names.includes(title));
});

test('роль без прав запрещает сотруднику создавать, менять, удалять и выгружать записи', async () => {
  const owned = await api.addMember('Своя область', {
    role: 'member',
    deal_access: 'own',
    task_access: 'own',
    contact_access: 'own',
    company_access: 'own',
  });
  const { user, client } = owned;
  const dealName = uniq('Своя сделка');
  const mine = await client.post('/deals', { name: dealName, stage_id: api.stages[0].id, owner_id: user.id }, 201);
  const myTask = await client.post('/tasks', { title: uniq('Своя задача'), deal_id: mine.id, owner_id: user.id }, 201);
  const company = await admin.post('/companies', { name: uniq('Закрытая компания'), owner_id: user.id }, 201);
  const contact = await admin.post('/contacts', { name: uniq('Закрытый контакт'), owner_id: user.id }, 201);

  const denied = {
    deal: { create: false, edit: false, delete: false, export: false },
    contact: { create: false, edit: false, delete: false, export: false },
    company: { create: false, edit: false, delete: false, export: false },
    task: { create: false, edit: false, delete: false },
  };
  await api.setRights(user, {
    role: 'member',
    deal_access: 'own',
    task_access: 'own',
    contact_access: 'own',
    company_access: 'own',
    permissions_json: JSON.stringify(denied),
  });
  // права задаёт роль: прежние поля сервер не принимает
  await admin.patch(`/users/${user.id}`, { permissions: { deal: { create: 'no' } } }, 400);

  const forbidden = [
    () => client.post('/deals', { name: 'Blocked', stage_id: api.stages[0].id, owner_id: user.id }, 403),
    () => client.patch(`/deals/${mine.id}`, { name: 'Blocked' }, 403),
    () => client.del(`/deals/${mine.id}`, null, 403),
    () => client.post('/deals/bulk', { ids: [mine.id], action: 'delete' }, 403),
    () => client.get('/export/deals.csv', 403),
    () => client.post('/contacts', { name: 'Blocked' }, 403),
    () => client.patch(`/contacts/${contact.id}`, { name: 'Blocked' }, 403),
    () => client.del(`/contacts/${contact.id}`, null, 403),
    () => client.post('/companies', { name: 'Blocked' }, 403),
    () => client.patch(`/companies/${company.id}`, { name: 'Blocked' }, 403),
    () =>
      client.post('/entities/bulk', { kind: 'company', ids: [company.id], action: 'owner', owner_id: user.id }, 403),
    () => client.del(`/companies/${company.id}`, null, 403),
    () => client.post('/entities/bulk-delete', { kind: 'company', ids: [company.id] }, 403),
    () => client.get('/export/contacts.csv', 403),
    () => client.get('/export/companies.csv', 403),
    () => client.post('/tasks', { title: 'Blocked' }, 403),
    () => client.patch(`/tasks/${myTask.id}`, { title: 'Blocked' }, 403),
    () => client.del(`/tasks/${myTask.id}`, null, 403),
    () => client.post('/entities/bulk-task', { kind: 'company', ids: [company.id], title: 'Blocked' }, 403),
  ];
  for (const attempt of forbidden) await attempt();
  expectFields(await admin.get(`/deals/${mine.id}`), { name: dealName });
});
