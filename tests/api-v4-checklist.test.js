// Пункты чек-листа задачи в API v4 на чтение: GET /api/v4/tasks?with=checklist.
// Красная зона: пункты отдаются по тем же правилам, что GET /api/tasks/:id/checklist — задача видна (тот же отбор, что
// у /api/v4/tasks), без see.notes пунктов нет, без see.contact_details телефоны и почты в тексте пункта — «скрыто».
// Общий ключ API читает как «Интеграция» (вся видимость), поэтому правила ролей проверяются на том же
// куске ответа (taskChecklists) с читателем-сотрудником: личный ключ подставляет сотрудника-владельца сюда же
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const t = await startServer('api-v4-checklist');
const { db, call, login, owner, newRole, newUser, newDeal } = t;
const { taskChecklists, toUnix } = await import('../server/api-v4.js');
const { taskQuery } = await import('../server/task-query.js');
const { CHECKLISTS_OF_TASKS_SQL } = await import('../server/task-checklist.js');

const admin = (await call(owner, 'GET', '/me')).body;
const keyed = await call(owner, 'POST', '/integrations/keys', { name: 'Чек-листы', scopes: ['crm:read'] });
assert.equal(keyed.status, 201, JSON.stringify(keyed.body));
const v4 = async path => {
  const response = await fetch(t.base + path, { headers: { Authorization: `Bearer ${keyed.body.token}` } });
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : null };
};
const stage = db.prepare("SELECT id FROM stages WHERE kind='active' ORDER BY id LIMIT 1").pluck().get();
const newTask = async body => {
  const r = await call(owner, 'POST', '/tasks', { title: 'Собрать КП', ...body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
const itemsOf = taskId =>
  db.prepare('SELECT * FROM task_checklist_items WHERE task_id=? ORDER BY sort_order,id').all(taskId);
const tasksOf = body => Object.fromEntries(body._embedded.tasks.map(x => [x.id, x]));

// поля задачи API v4 до чек-листов (снимок ответа до правки): без with ответ не меняется
const V4_TASK_KEYS = [
  'id',
  'created_by',
  'updated_by',
  'created_at',
  'updated_at',
  'responsible_user_id',
  'group_id',
  'entity_id',
  'entity_type',
  'duration',
  'is_completed',
  'task_type_id',
  'task_type_name',
  'text',
  'result',
  'complete_till',
  'completed_at',
  'all_day',
  'is_important',
  'account_id',
];

const deal = newDeal('Сделка API v4 с чек-листом', stage, admin.id);
const withList = await newTask({ deal_id: deal, owner_id: admin.id, checklist: ['Цены', 'Фото'] });
const plain = await newTask({ deal_id: deal, owner_id: admin.id, title: 'Позвонить' });
const ticked = await call(owner, 'PATCH', `/tasks/${withList.id}/checklist/${itemsOf(withList.id)[0].id}`, {
  done: true,
});
assert.equal(ticked.status, 200, JSON.stringify(ticked.body));

test('with=checklist: пункты задачи по порядку, is_done, done_at и done_by, время в unix-секундах', async () => {
  const r = await v4(`/v4/tasks?filter[id]=${withList.id},${plain.id}&with=checklist`);
  assert.equal(r.status, 200, r.text);
  const tasks = tasksOf(r.body);
  const [first, second] = itemsOf(withList.id);
  assert.deepEqual(tasks[withList.id]._embedded, {
    checklist: [
      { id: first.id, text: 'Цены', is_done: true, done_at: toUnix(first.done_at), done_by: admin.id },
      { id: second.id, text: 'Фото', is_done: false, done_at: null, done_by: null },
    ],
  });
  const doneAt = tasks[withList.id]._embedded.checklist[0].done_at;
  assert.ok(Number.isSafeInteger(doneAt) && Math.abs(doneAt - Date.now() / 1000) < 120, 'unix-секунды: ' + doneAt);
  assert.deepEqual(tasks[plain.id]._embedded, { checklist: [] }, 'задача без пунктов — пустой список');
  // остальные поля задачи те же, что без with
  assert.deepEqual(Object.keys(tasks[withList.id]), [...V4_TASK_KEYS, '_embedded']);
});

test('без with=checklist в ответе нет пунктов и прежние ключи; with=checklist добавляет только _embedded.checklist', async () => {
  const before = await v4(`/v4/tasks?filter[id]=${withList.id},${plain.id}`);
  assert.equal(before.status, 200, before.text);
  assert.ok(!before.text.includes('checklist') && !before.text.includes('Цены'), before.text);
  for (const task of before.body._embedded.tasks) assert.deepEqual(Object.keys(task), V4_TASK_KEYS);
  // тот же ответ с with=checklist без пунктов и без with в ссылках — тот же текст
  const after = await v4(`/v4/tasks?filter[id]=${withList.id},${plain.id}&with=checklist`);
  for (const task of after.body._embedded.tasks) delete task._embedded;
  const unlink = body => JSON.stringify({ ...body, _links: null });
  assert.equal(unlink(after.body), unlink(before.body));
  // другие значения with пунктов не добавляют
  const other = await v4(`/v4/tasks?filter[id]=${withList.id}&with=leads`);
  assert.ok(!other.text.includes('checklist'), other.text);
});

test('выполненная задача: пункты отдаются как данные, чтение ничего не меняет', async () => {
  const done = await newTask({ deal_id: deal, owner_id: admin.id, checklist: ['Отправить КП'] });
  const completed = await call(owner, 'PATCH', `/tasks/${done.id}`, { completed: true, result: 'готово' });
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  const rows = itemsOf(done.id);
  const r = await v4(`/v4/tasks?filter[id]=${done.id}&filter[is_completed]=1&with=checklist`);
  assert.equal(r.status, 200, r.text);
  const task = r.body._embedded.tasks[0];
  assert.equal(task.is_completed, true);
  assert.deepEqual(task._embedded.checklist, [
    { id: rows[0].id, text: 'Отправить КП', is_done: false, done_at: null, done_by: null },
  ]);
  assert.deepEqual(itemsOf(done.id), rows, 'пункты в базе те же');
});

test('невидимая задача не отдаётся вовсе: корзина и задача удалённой сделки', async () => {
  const trashed = await newTask({ deal_id: deal, owner_id: admin.id, checklist: ['В корзине'] });
  assert.equal((await call(owner, 'DELETE', `/tasks/${trashed.id}`)).status, 200);
  const gone = await v4(`/v4/tasks?filter[id]=${trashed.id}&with=checklist`);
  assert.equal(gone.status, 204, gone.text);
  // задачи корзины (with=only_deleted) — без пунктов: окно задачи в корзине их тоже не показывает (404)
  const bin = await v4(`/v4/tasks?filter[id]=${trashed.id}&with=only_deleted,checklist`);
  assert.equal(bin.status, 200, bin.text);
  assert.deepEqual(bin.body._embedded.tasks[0]._embedded, { checklist: [] });
  assert.ok(!bin.text.includes('В корзине'), bin.text);

  const otherDeal = newDeal('Сделка в корзине', stage, admin.id);
  const orphan = await newTask({ deal_id: otherDeal, owner_id: admin.id, checklist: ['Сделки нет'] });
  assert.equal((await call(owner, 'DELETE', `/deals/${otherDeal}`, { reason: 'Дубль сделки' })).status, 200);
  const hidden = await v4(`/v4/tasks?filter[id]=${orphan.id}&with=checklist`);
  assert.equal(hidden.status, 204, hidden.text);
});

// правила ролей на куске ответа with=checklist: строки страницы отбирает taskQuery тем же читателем, пункты —
// taskChecklists. Читатель — сотрудник с ролью, как будет у личного ключа
const CHECK_RIGHTS = ['deals.create', 'deals.edit', 'tasks.create', 'tasks.edit', 'section.base'];
const PHONE = '+7 999 000-77-33',
  MAIL = 'kanareyka@example.test';
const viewerOf = (user, query = {}) => ({ query: { state: 'all', ...query }, user: { id: user.id } });
const pageOf = (viewer, ids) => {
  const query = taskQuery({ ...viewer, query: { ...viewer.query, ids: ids.join(',') } });
  return db.prepare(`${query.select} ORDER BY t.id`).all(query.params);
};
const rawTask = (title, ownerId, dealId, texts) => {
  const id = Number(
    db
      .prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES (?,?,?,'2099-01-01T10:00:00Z')")
      .run(title, dealId, ownerId).lastInsertRowid,
  );
  const insert = db.prepare('INSERT INTO task_checklist_items (task_id,text,sort_order) VALUES (?,?,?)');
  texts.forEach((text, i) => insert.run(id, text, i + 1));
  return id;
};

test('без see.notes: задача видна, пунктов нет; администратор их видит', async () => {
  const role = await newRole({ name: 'API без примечаний', deal_scope: 'all', rights: CHECK_RIGHTS });
  const user = await newUser(role.id);
  const task = rawTask('Своя задача', user.id, newDeal('Сделка без примечаний', stage, user.id), ['Цены', 'Фото']);
  const viewer = viewerOf(user);
  const rows = pageOf(viewer, [task]);
  assert.deepEqual(
    rows.map(r => r.id),
    [task],
    'задача видна',
  );
  const lists = taskChecklists(viewer, rows);
  assert.deepEqual([...lists.entries()], [[task, []]]);
  assert.ok(!JSON.stringify([...lists.values()]).includes('Цены'));
  // контроль: администратор видит оба пункта
  const adminViewer = viewerOf(admin);
  assert.deepEqual(
    taskChecklists(adminViewer, pageOf(adminViewer, [task]))
      .get(task)
      .map(i => i.text),
    ['Цены', 'Фото'],
  );
});

test('без see.contact_details: телефон и почта в пункте скрыты так же, как в /api/tasks/:id/checklist', async () => {
  const role = await newRole({
    name: 'API без контактов',
    deal_scope: 'all',
    rights: [...CHECK_RIGHTS, 'see.notes'],
  });
  const user = await newUser(role.id);
  const texts = ['Позвонить ' + PHONE, 'Написать на ' + MAIL, 'Встреча 2026-12-03 10:00'];
  const task = rawTask('Обзвон', user.id, newDeal('Сделка без контактов', stage, user.id), texts);
  const viewer = viewerOf(user);
  const items = taskChecklists(viewer, pageOf(viewer, [task])).get(task);
  assert.deepEqual(
    items.map(i => i.text),
    ['Позвонить скрыто', 'Написать на скрыто', 'Встреча 2026-12-03 10:00'],
  );
  const window = await call(await login(user.email), 'GET', `/tasks/${task}/checklist`);
  assert.equal(window.status, 200);
  assert.deepEqual(
    items.map(i => i.text),
    window.body.items.map(i => i.text),
    'как в окне задачи',
  );
  assert.ok(!JSON.stringify(items).includes(PHONE) && !JSON.stringify(items).includes(MAIL));
});

test('задача, невидимая сотруднику, в страницу не попадает, её пунктов нет', async () => {
  const role = await newRole({ name: 'API свои', deal_scope: 'own', rights: [...CHECK_RIGHTS, 'see.notes'] });
  const user = await newUser(role.id);
  const mate = await newUser(role.id);
  const theirs = rawTask('Задача коллеги', mate.id, newDeal('Сделка коллеги', stage, mate.id), ['Чужой пункт']);
  const mine = rawTask('Моя задача', user.id, newDeal('Моя сделка', stage, user.id), ['Свой пункт']);
  const viewer = viewerOf(user);
  const rows = pageOf(viewer, [theirs, mine]);
  assert.deepEqual(
    rows.map(r => r.id),
    [mine],
  );
  const lists = taskChecklists(viewer, rows);
  assert.deepEqual([...lists.keys()], [mine]);
  assert.ok(!JSON.stringify([...lists.values()]).includes('Чужой пункт'));
  // контроль: окно задачи коллеги этому сотруднику — 404
  const window = await call(await login(user.email), 'GET', `/tasks/${theirs}/checklist`);
  assert.equal(window.status, 404);
});

test('пункты страницы — один запрос по индексу номера задачи', () => {
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN ${CHECKLISTS_OF_TASKS_SQL}`)
    .all({ ids: JSON.stringify([withList.id, plain.id]) })
    .map(r => r.detail);
  assert.ok(
    plan.some(d => /SEARCH ci USING (COVERING )?INDEX idx_task_checklist_task/.test(d)) &&
      plan.every(d => !/^SCAN ci\b/.test(d)),
    plan.join('; '),
  );
});
