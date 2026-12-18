// Задачи: создание на сделке, контакте и компании, закрытие, массовые действия, время, корзина.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectFields, hasId, startApi, uniq, uniqueToken } from './api-harness.mjs';

const api = await startApi('tasks');
const { admin } = api;
const stageId = api.stages[0].id;
const tasksOf = () => admin.get('/tasks?state=all');
const taskRow = async id => (await tasksOf()).find(row => row.id === id);

async function dealWithContact(label = 'Сделка') {
  const tag = uniqueToken();
  const company = await admin.post('/companies', { name: `${tag} Ltd` }, 201);
  const contact = await admin.post('/contacts', { name: `${tag} Person`, company_id: company.id }, 201);
  const deal = await admin.post(
    '/deals',
    { name: `${label} ${tag}`, stage_id: stageId, company_id: company.id, contact_id: contact.id },
    201,
  );
  return { tag, company, contact, deal };
}

test('задача на сделке закрывается без результата и с результатом, это видно в карточках', async () => {
  const { contact, deal } = await dealWithContact();
  const task = await admin.post(
    '/tasks',
    { title: uniq('Позвонить клиенту'), task_type: 'Встреча', deal_id: deal.id, owner_id: api.owner.id },
    201,
  );
  await admin.patch(`/tasks/${task.id}`, { completed: true });
  const outcome = 'Созвонились и согласовали следующий шаг';
  await admin.patch(`/tasks/${task.id}`, { completed: true, result: outcome });
  await admin.post(
    '/tasks',
    {
      title: 'Просроченный звонок',
      deal_id: deal.id,
      owner_id: api.owner.id,
      due_at: new Date(Date.now() - 3600000).toISOString(),
    },
    201,
  );

  const card = await admin.get(`/deals/${deal.id}`);
  assert.ok(card.next_task_at);
  assert.ok(card.activity.some(row => row.event.includes(outcome)));
  assert.ok(card.tasks.some(row => row.completed_at));
  assert.equal(card.open_tasks_count, 1);
  assert.equal(card.overdue_tasks_count, 1);
  const row = await taskRow(task.id);
  expectFields(row, { task_type: 'Встреча', completion_result: outcome, stage_name: api.stages[0].name });
  const onContact = (await admin.get(`/contacts/${contact.id}`)).tasks.find(item => item.id === task.id);
  assert.equal(onContact.owner_name, 'Owner');
});

test('закрытая задача без результата открывается снова, результат сбрасывается', async () => {
  const { deal } = await dealWithContact();
  const task = await admin.post(
    '/tasks',
    { title: uniq('Назначить встречу'), deal_id: deal.id, owner_id: api.owner.id },
    201,
  );
  await admin.patch(`/tasks/${task.id}`, { completed: true, result: 'Встреча назначена' });
  assert.equal((await taskRow(task.id)).completion_result, 'Встреча назначена');
  await admin.patch(`/tasks/${task.id}`, { completed: false });
  assert.equal((await taskRow(task.id)).completion_result, '');
});

test('массовые действия с задачами: все или ничего, владелец, тип, дата, закрытие, удаление', async () => {
  const { deal } = await dealWithContact();
  const task = await admin.post('/tasks', { title: uniq('Позвонить'), deal_id: deal.id, owner_id: api.owner.id }, 201);
  const staff = await api.addMember('Исполнитель задач');
  const bulk = (body, status) => admin.post('/tasks/bulk', { ids: [task.id], ...body }, status);

  await admin.post('/tasks/bulk', { ids: [task.id, 999999], action: 'delete' }, 404);
  assert.ok(hasId(await tasksOf(), task.id));
  await bulk({ action: 'owner', owner_id: staff.user.id });
  await bulk({ action: 'type', task_type: 'Письмо' });
  await bulk({ action: 'date', due_at: '2026-10-20T10:00:00.000Z', duration_minutes: 30, all_day: false });
  expectFields(await taskRow(task.id), { owner_id: staff.user.id, task_type: 'Письмо', duration_minutes: 30 });

  // закрыть можно без результата, закрытую повторно закрыть нельзя
  await bulk({ action: 'complete', result: '' });
  assert.equal((await taskRow(task.id)).completion_result, '');
  await bulk({ action: 'complete', result: 'Отправили письмо' }, 400);
  await bulk({ action: 'delete' });
  assert.equal(hasId(await tasksOf(), task.id), false);
});

test('задачи на компаниях: массовое создание, правка, неоднозначная привязка отклоняется', async () => {
  const { company, contact, tag } = await dealWithContact();
  const second = await admin.post('/companies', { name: `${tag} Second` }, 201);
  const title = uniq('Check account');
  const staff = { owner_id: api.owner.id };

  await admin.post('/entities/bulk-task', { kind: 'company', ids: [company.id, 999999], title, ...staff }, 404);
  assert.ok(!(await tasksOf()).some(row => row.title === title));
  await admin.post('/entities/bulk-task', { kind: 'company', ids: [company.id, second.id], title, ...staff }, 201);
  assert.ok(
    (await admin.get(`/companies/${company.id}`)).tasks.some(
      row => row.title === title && row.company_id === company.id,
    ),
  );
  assert.equal((await tasksOf()).filter(row => row.title === title && row.company_name).length, 2);

  const direct = await admin.post('/tasks', { title: 'Call company', company_id: company.id, ...staff }, 201);
  await admin.patch(`/tasks/${direct.id}`, { title: 'Call company again' });
  const onCompany = (await admin.get(`/companies/${company.id}`)).tasks;
  assert.ok(onCompany.some(row => row.id === direct.id && row.title === 'Call company again'));
  await admin.post('/tasks', { title: 'Ambiguous', company_id: company.id, contact_id: contact.id }, 400);

  const another = await admin.post('/contacts', { name: `${tag} Another` }, 201);
  const followUp = uniq('Contact follow-up');
  await admin.post(
    '/entities/bulk-task',
    { kind: 'contact', ids: [contact.id, another.id], title: followUp, ...staff },
    201,
  );
  assert.ok((await admin.get(`/contacts/${another.id}`)).tasks.some(row => row.title === followUp));
});

test('время задачи: длительность, весь день, недопустимые значения', async () => {
  const { deal } = await dealWithContact();
  const task = await admin.post(
    '/tasks',
    {
      title: uniq('Timed meeting'),
      deal_id: deal.id,
      due_at: '2026-10-20T10:00:00.000Z',
      duration_minutes: 45,
      all_day: false,
    },
    201,
  );
  assert.equal((await taskRow(task.id)).duration_minutes, 45);
  await admin.patch(`/tasks/${task.id}`, { due_at: '2026-10-21T20:59:00.000Z', duration_minutes: 0, all_day: true });
  assert.equal((await taskRow(task.id)).all_day, 1);
  await admin.patch(`/tasks/${task.id}`, { duration_minutes: -1 }, 400);
  await admin.post('/tasks', { title: 'Invalid day', all_day: true }, 400);
});

test('задача на контакте уходит в корзину, возвращается и скрыта от правок пока удалена', async () => {
  const { contact } = await dealWithContact();
  const task = await admin.post('/tasks', { title: uniq('Restore with contact'), contact_id: contact.id }, 201);
  await admin.del(`/tasks/${task.id}`);
  assert.ok(!hasId(await tasksOf(), task.id));
  assert.ok(!hasId((await admin.get(`/contacts/${contact.id}`)).tasks, task.id));
  assert.ok(hasId(await admin.get('/trash/tasks'), task.id));
  await admin.patch(`/tasks/${task.id}`, { title: 'Hidden' }, 404);
  await admin.post(`/tasks/${task.id}/restore`);
  assert.ok(hasId(await tasksOf(), task.id));
  assert.ok(hasId((await admin.get(`/contacts/${contact.id}`)).tasks, task.id));
});

test('сотрудник создаёт задачи по компании только на себя и не видит чужие', async () => {
  const { company } = await dealWithContact();
  const own = await api.addMember('Своя компания', {
    role: 'member',
    deal_access: 'own',
    task_access: 'own',
    contact_access: 'own',
    company_access: 'own',
  });
  const adminTitle = uniq('Check account');
  await admin.post(
    '/entities/bulk-task',
    { kind: 'company', ids: [company.id], title: adminTitle, owner_id: api.owner.id },
    201,
  );
  await admin.patch(`/companies/${company.id}`, { owner_id: own.user.id });

  await own.client.post(
    '/entities/bulk-task',
    { kind: 'company', ids: [company.id], title: 'Blocked', owner_id: api.owner.id },
    403,
  );
  const mineTitle = uniq('My account follow-up');
  await own.client.post(
    '/entities/bulk-task',
    { kind: 'company', ids: [company.id], title: mineTitle, owner_id: own.user.id },
    201,
  );
  const tasks = (await admin.get(`/companies/${company.id}`)).tasks;
  assert.ok(tasks.some(row => row.title === mineTitle));
  const seen = (await own.client.get(`/companies/${company.id}`)).tasks;
  assert.ok(seen.some(row => row.title === mineTitle));
  assert.ok(!seen.some(row => row.title === adminTitle));
});
