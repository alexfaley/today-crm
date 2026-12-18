// Права: вкладки отчётов на сервере по правам, уведомления и причины отказа — по праву
// вместо признака администратора, перенос чужой задачи — решение политики.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';
import { computeReport } from '../server/reports.js';
import { screenReport } from '../server/report-screen.js';

const t = await startServer('access-stage3');
const { db, call, login, owner, newRole, newUser, setRole, newGroup, setGroup } = t;

const day = shift => new Date(Date.now() + shift * 86400000).toISOString().slice(0, 10);
const from = day(-30),
  to = day(1);
const pipe = await t.newPipeline('Отчётная');
const DENIED = { error: 'Нет прав на это действие' };

// сотрудник с ролью и входом
const staff = async (role, group = null) => {
  const user = await newUser();
  if (group) setGroup(user.id, group);
  await setRole(user.id, role.id);
  return { ...user, cookie: await login(user.email) };
};
// роль «Контроль»: из отчётов только «Контроль менеджера», видит все сделки
const controlRole = await newRole({ name: 'Контроль', deal_scope: 'all', rights: ['reports.control'] });
const inspector = await staff(controlRole);
const seller = await staff(await newRole({ name: 'Продавец', deal_scope: 'all', rights: ['deals.create'] }));
// данные отчёта: открытые, успешная, проигранная с причиной, просроченная задача
const open = t.newDeal('Открытая', pipe.active, seller.id);
t.newDeal('Ещё открытая', pipe.active, inspector.id);
t.newDeal('Успешная', pipe.won, seller.id);
const lost = t.newDeal('Проигранная', pipe.lost, seller.id);
db.prepare("UPDATE deals SET loss_reason='Дорого' WHERE id=?").run(lost);
db.prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES ('Просрочена',?,?,'2020-01-01T10:00:00Z')").run(
  open,
  seller.id,
);
const query = `pipeline_ids=${pipe.id}&from=${from}&to=${to}`;
const report = (cookie, extra = '') => call(cookie, 'GET', `/reports?${query}${extra}`);

test('вкладки отчётов: только «Контроль» — tab=control 200 без ceo, funnel, managers; tab=ceo и tab=rop — 403', async () => {
  const r = await report(inspector.cookie, '&tab=control');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const body = r.body;
  assert.ok('control_people' in body);
  assert.ok('control' in body && 'period' in body && 'settings' in body);
  assert.ok(!('ceo' in body));
  assert.ok(!('funnel' in body));
  assert.ok(!('managers' in body));
  assert.ok(!('abandoned' in body) && !('lost_reasons' in body));
  // экранный ответ частями — тоже только своя вкладка
  const parts = await report(inspector.cookie, '&tab=control&parts=1');
  assert.equal(parts.status, 200);
  assert.ok('control_facets' in parts.body && parts.body.rows_token);
  for (const key of ['ceo', 'funnel', 'managers', 'abandoned', 'abandoned_total', 'lost_reasons'])
    assert.ok(!(key in parts.body), key);
  for (const tab of ['ceo', 'rop']) {
    const denied = await report(inspector.cookie, `&tab=${tab}`);
    assert.deepEqual([denied.status, denied.body], [403, DENIED], tab);
  }
  // администратор: вкладка «Директору» — только её ключи и общие
  const ceo = await report(owner, '&tab=ceo');
  assert.equal(ceo.status, 200);
  assert.deepEqual(Object.keys(ceo.body).sort(), [
    'by_month',
    'ceo',
    'outbound',
    'period',
    'pipeline_names',
    'scope',
    'settings',
  ]);
});

test('без вкладки — как раньше: у кого все три права, ответ совпадает с прежним; у роли «Контроль» — 403', async () => {
  const args = { pipelineIds: [pipe.id], from, to, ownerIds: [], drill: '', scope: 'all', lang: 'ru' };
  const r = await report(owner);
  assert.equal(r.status, 200);
  // снимок прежнего ответа: тот же расчёт на тех же данных, целиком
  assert.deepEqual(r.body, JSON.parse(JSON.stringify(computeReport(db, args))));
  assert.ok('ceo' in r.body && 'funnel' in r.body && 'control_people' in r.body && 'roles' in r.body);
  // экранный ответ частями без вкладки — прежний экранный ответ целиком
  const parts = await report(owner, '&parts=1');
  assert.equal(parts.status, 200);
  const old = screenReport(computeReport(db, args), parts.body.rows_token).payload;
  assert.deepEqual(parts.body, JSON.parse(new TextDecoder().decode(old)));
  // сотрудник со всеми тремя правами без администратора — тоже целиком
  const allThree = await staff(
    await newRole({ name: 'Три отчёта', deal_scope: 'all', rights: ['reports.ceo', 'reports.rop', 'reports.control'] }),
  );
  const staffFull = await report(allThree.cookie);
  assert.equal(staffFull.status, 200);
  assert.deepEqual(Object.keys(staffFull.body).sort(), Object.keys(r.body).sort());
  const denied = await report(inspector.cookie);
  assert.deepEqual([denied.status, denied.body], [403, DENIED]);
});

test('цифра за карточкой: ctl.* с reports.control — 200, m.all.leads без ceo и rop — 403', async () => {
  const ctl = await report(inspector.cookie, `&tab=control&drill=ctl.${seller.id}.overdue`);
  assert.equal(ctl.status, 200, JSON.stringify(ctl.body));
  assert.ok(Array.isArray(ctl.body.deals));
  assert.ok(ctl.body.deals.some(d => d.id === open));
  const leads = await report(inspector.cookie, '&drill=m.all.leads');
  assert.deepEqual([leads.status, leads.body], [403, DENIED]);
  // вкладка в адресе права не расширяет: право — по ключу цифры
  const sneaky = await report(inspector.cookie, '&tab=control&drill=m.all.leads');
  assert.deepEqual([sneaky.status, sneaky.body], [403, DENIED]);
  // «Директору» без «Контроля» — ctl.* закрыт
  const ceoOnly = await staff(await newRole({ name: 'Только директору', deal_scope: 'all', rights: ['reports.ceo'] }));
  assert.equal((await report(ceoOnly.cookie, '&drill=m.all.leads')).status, 200);
  const ctlDenied = await report(ceoOnly.cookie, `&drill=ctl.${seller.id}.overdue`);
  assert.deepEqual([ctlDenied.status, ctlDenied.body], [403, DENIED]);
});

test('страницы списков: list=control — 200, list=abandoned — 403', async () => {
  const parts = await report(inspector.cookie, '&tab=control&parts=1');
  const token = parts.body.rows_token;
  const rows = list => call(inspector.cookie, 'GET', `/report-rows?token=${token}&list=${list}`);
  const control = await rows('control');
  assert.equal(control.status, 200, JSON.stringify(control.body));
  assert.ok(control.body.items.some(c => c.id === open));
  for (const list of ['abandoned', 'reason']) {
    const denied = await rows(list);
    assert.deepEqual([denied.status, denied.body], [403, DENIED], list);
  }
  // снимок вкладки «Контроль» не отдаёт брошенные и тому, у кого есть право «Руководителю продаж»
  const both = await staff(
    await newRole({ name: 'Контроль и продажи', deal_scope: 'all', rights: ['reports.control', 'reports.rop'] }),
  );
  const own = await report(both.cookie, '&tab=control&parts=1');
  const other = await call(both.cookie, 'GET', `/report-rows?token=${own.body.rows_token}&list=abandoned`);
  assert.equal(other.status, 410);
  const ropParts = await report(both.cookie, '&tab=rop&parts=1');
  const abandoned = await call(both.cookie, 'GET', `/report-rows?token=${ropParts.body.rows_token}&list=abandoned`);
  assert.equal(abandoned.status, 200);
  const notControl = await call(both.cookie, 'GET', `/report-rows?token=${ropParts.body.rows_token}&list=control`);
  assert.equal(notControl.status, 410);
});

test('tab=xyz — 400 «Проверьте вкладку отчёта»', async () => {
  for (const cookie of [owner, inspector.cookie]) {
    const r = await report(cookie, '&tab=xyz');
    assert.deepEqual([r.status, r.body], [400, { error: 'Проверьте вкладку отчёта' }]);
  }
  // вкладки без серверного разделения — тоже ошибка вкладки
  assert.equal((await report(owner, '&tab=compare')).status, 400);
});

test('уведомления и причины отказа — по праву, без признака администратора', async () => {
  // корзина: запись, которая удалится навсегда в ближайшие дни
  const ago = days => new Date(Date.now() - days * 86400000).toISOString();
  db.prepare('INSERT INTO deals (name,stage_id,deleted_at) VALUES (?,?,?)').run('В корзине', pipe.active, ago(95));
  const keeper = await staff(
    await newRole({ name: 'Обслуживание', deal_scope: 'all', rights: ['settings.maintenance'] }),
  );
  const notes = await call(keeper.cookie, 'GET', '/notifications');
  assert.equal(notes.status, 200);
  assert.ok(
    notes.body.some(n => n.id === 'trash'),
    JSON.stringify(notes.body),
  );
  assert.deepEqual((await call(seller.cookie, 'GET', '/notifications')).body, []);
  assert.ok((await call(owner, 'GET', '/notifications')).body.some(n => n.id === 'trash'));

  // причины отказа: архивная причина и число сделок у каждой — тому, кто настраивает воронки
  const created = await call(owner, 'POST', '/loss-reasons', { name: 'Архивная причина' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal((await call(owner, 'PATCH', `/loss-reasons/${created.body.id}`, { hidden: true })).status, 200);
  const tuner = await staff(await newRole({ name: 'Воронки', deal_scope: 'all', rights: ['settings.pipelines'] }));
  const full = await call(tuner.cookie, 'GET', '/loss-reasons');
  assert.equal(full.status, 200);
  const archived = full.body.find(x => x.name === 'Архивная причина');
  assert.ok(archived && archived.hidden, JSON.stringify(full.body));
  assert.ok(
    full.body.every(x => typeof x.deals === 'number'),
    'число сделок у каждой причины',
  );
  assert.equal(full.body.find(x => x.name === 'Дорого')?.deals, 1);
  // без права — список для выбора, как раньше: без чисел сделок
  const plain = await call(seller.cookie, 'GET', '/loss-reasons');
  assert.equal(plain.status, 200);
  assert.ok(plain.body.every(x => !('deals' in x)));
  assert.deepEqual(
    plain.body.map(x => x.name),
    full.body.map(x => x.name),
  );
});

test('перенос чужой задачи — администратор и исполнитель; руководитель отдела — 403, как сейчас', async () => {
  const group = newGroup('Отдел переноса');
  const lead = await newRole({
    name: 'Руководитель отдела переноса',
    deal_scope: 'group',
    rights: ['deals.edit', 'tasks.create', 'tasks.edit', 'see.notes'],
  });
  const boss = await staff(lead, group),
    mate = await staff(lead, group);
  const deal = t.newDeal('Сделка отдела', pipe.active, mate.id);
  const task = Number(
    db
      .prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES ('Задача коллеги',?,?,'2099-01-01T10:00:00Z')")
      .run(deal, mate.id).lastInsertRowid,
  );
  const move = due => ({ due_at: due, all_day: false, duration_minutes: 0 });
  const RESCHEDULE = { error: 'Срок и исполнителя меняет администратор или исполнитель задачи' };
  const bossPatch = await call(boss.cookie, 'PATCH', `/tasks/${task}`, move('2099-02-01T10:00:00.000Z'));
  assert.deepEqual([bossPatch.status, bossPatch.body], [403, RESCHEDULE]);
  const bossBulk = await call(boss.cookie, 'POST', '/tasks/bulk', {
    ids: [task],
    action: 'date',
    ...move('2099-02-01T10:00:00.000Z'),
  });
  assert.deepEqual([bossBulk.status, bossBulk.body], [403, RESCHEDULE]);
  // руководитель отдела видит задачу и правит её прочее
  assert.equal((await call(boss.cookie, 'PATCH', `/tasks/${task}`, { important: true })).status, 200);
  const due = () => db.prepare('SELECT due_at FROM tasks WHERE id=?').get(task).due_at;
  assert.ok(due().startsWith('2099-01-01'));
  assert.equal((await call(mate.cookie, 'PATCH', `/tasks/${task}`, move('2099-03-01T10:00:00.000Z'))).status, 200);
  assert.ok(due().startsWith('2099-03-01'));
  assert.equal((await call(owner, 'PATCH', `/tasks/${task}`, move('2099-04-01T10:00:00.000Z'))).status, 200);
  assert.ok(due().startsWith('2099-04-01'));
});
