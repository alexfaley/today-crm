// Права: сделки по видимости отдела и назначенных воронок — карточка, списки, доска, корзина, теги.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';
import { taskListSql, taskScopeSql } from '../server/access/policy.js';
import { parseCsv } from '../server/csv.js';
import { dropDuplicateChecks } from './dup-legacy.mjs';

const t = await startServer('access-stage2');
const { db, call, login, owner, newRole, newUser, setRole, setPipelines, newGroup, setGroup, disable } = t;
// тест прав: заготовки нарочно повторяют один телефон и почту-метку во многих записях — проверка дублей здесь снята
// (сама она — tests/duplicate-guard.test.js)
dropDuplicateChecks(db);

const DEAL_RIGHTS = [
  'contacts.create',
  'deals.create',
  'deals.edit',
  'deals.delete',
  'tasks.create',
  'settings.pipelines',
  'see.notes',
];
// роль на назначенных воронках не настраивает воронки (settings.pipelines требует всех воронок)
const PIPED_RIGHTS = DEAL_RIGHTS.filter(code => code !== 'settings.pipelines');
const groupRole = await newRole({ name: 'Отдел', deal_scope: 'group', rights: DEAL_RIGHTS });
const pipeA = await t.newPipeline('Воронка А');
const pipeB = await t.newPipeline('Воронка Б');
const groupA = newGroup('Продажи'),
  groupB = newGroup('Склад');
const staff = async (group, role = groupRole) => {
  const user = await newUser();
  setGroup(user.id, group);
  await setRole(user.id, role.id);
  return { ...user, cookie: await login(user.email) };
};
const boss = await staff(groupA);
const mate = await staff(groupA);
const gone = await staff(groupA);
const stranger = await staff(groupB);
disable(gone.id);
const dealOf = (name, ownerUser, stage = pipeA.active) => t.newDeal(name, stage, ownerUser.id);

test('отдел: руководитель видит сделки отдела на доске, в списке и карточке; сделка другого отдела — 404', async () => {
  const mine = dealOf('Сделка коллеги', mate),
    foreign = dealOf('Сделка чужого отдела', stranger),
    ghost = dealOf('Сделка отключённого', gone);
  const list = await call(boss.cookie, 'GET', `/deals?pipeline_id=${pipeA.id}`);
  const ids = list.body.map(d => d.id);
  assert.ok(ids.includes(mine) && ids.includes(ghost), 'видны сделки отдела, в том числе отключённого');
  assert.ok(!ids.includes(foreign), 'сделка чужого отдела не видна в списке');
  const board = await call(boss.cookie, 'GET', `/deals/board?pipeline_id=${pipeA.id}`);
  assert.equal(board.status, 200);
  const cards = board.body.stages.flatMap(s => s.items.map(d => d.id));
  assert.ok(cards.includes(mine) && !cards.includes(foreign), 'доска по охвату');
  assert.equal(board.body.count, ids.length, 'числа колонок считают те же сделки');
  assert.equal((await call(boss.cookie, 'GET', `/deals/${mine}`)).status, 200);
  const hidden = await call(boss.cookie, 'GET', `/deals/${foreign}`);
  const missing = await call(boss.cookie, 'GET', '/deals/99999999');
  assert.deepEqual([hidden.status, hidden.body], [missing.status, missing.body]);
  assert.equal(hidden.status, 404);
});

test('отдел: руководитель переназначает сделку отключённого сотрудника на включённого коллегу; на сотрудника другого отдела — 403 «Можно назначать только сотрудникам своего отдела»; на отключённого — 400 прежней проверки', async () => {
  const ghost = dealOf('Сделка отключённого для переназначения', gone);
  const toStranger = await call(boss.cookie, 'PATCH', `/deals/${ghost}`, { owner_id: stranger.id });
  assert.deepEqual(
    [toStranger.status, toStranger.body],
    [403, { error: 'Можно назначать только сотрудникам своего отдела' }],
  );
  const bulkStranger = await call(boss.cookie, 'POST', '/deals/bulk', {
    ids: [ghost],
    action: 'owner',
    owner_id: stranger.id,
  });
  assert.equal(bulkStranger.status, 403);
  const toGone = await call(boss.cookie, 'PATCH', `/deals/${dealOf('Для отключённого', mate)}`, { owner_id: gone.id });
  assert.equal(toGone.status, 400, 'отключённого прежняя проверка не пускает');
  assert.deepEqual(toGone.body, { error: 'Проверьте данные сделки' });
  // правка без смены ответственного: отключённый остаётся
  const keep = await call(boss.cookie, 'PATCH', `/deals/${ghost}`, { name: 'Переименована' });
  assert.equal(keep.status, 200, JSON.stringify(keep.body));
  const moved = await call(boss.cookie, 'PATCH', `/deals/${ghost}`, { owner_id: mate.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(db.prepare('SELECT owner_id FROM deals WHERE id=?').get(ghost).owner_id, mate.id);
  const second = dealOf('Вторая отключённого', gone);
  const bulk = await call(boss.cookie, 'POST', '/deals/bulk', { ids: [second], action: 'owner', owner_id: mate.id });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
  const created = await call(boss.cookie, 'POST', '/deals', {
    name: 'Новая',
    stage_id: pipeA.active,
    owner_id: stranger.id,
  });
  assert.deepEqual(
    [created.status, created.body],
    [403, { error: 'Можно назначать только сотрудникам своего отдела' }],
  );
  const quick = await call(boss.cookie, 'POST', '/deals/quick', {
    name: 'Быстрая',
    stage_id: pipeA.active,
    owner_id: mate.id,
    contact_name: 'Иван Тест',
  });
  assert.equal(quick.status, 403, 'контакт без «Базы» создаётся только на себя');
  assert.deepEqual(quick.body, { error: 'Можно назначать только себе' });
});

test('назначенные воронки: доска и список чужой воронки — 404; создание и перенос сделки в этап чужой воронки — 400 «Этап не найден», сделка осталась в своём этапе', async () => {
  const assignedRole = await newRole({
    name: 'Назначенные',
    pipeline_scope: 'assigned',
    deal_scope: 'all',
    rights: PIPED_RIGHTS,
  });
  const user = await staff(null, assignedRole);
  await setPipelines(user.id, [pipeA.id]);
  const mineDeal = dealOf('В своей воронке', user);
  dealOf('В чужой воронке', mate, pipeB.active);
  const NOT_FOUND = { error: 'Воронка не найдена' };
  for (const path of ['/deals', '/deals/board', '/deals/facets']) {
    const foreign = await call(user.cookie, 'GET', `${path}?pipeline_id=${pipeB.id}`);
    assert.deepEqual([foreign.status, foreign.body], [404, NOT_FOUND], path);
    assert.equal((await call(user.cookie, 'GET', `${path}?pipeline_id=${pipeA.id}`)).status, 200, path);
  }
  const all = await call(user.cookie, 'GET', '/deals?pipeline_id=all');
  assert.ok(
    all.body.every(d => d.pipeline_id === pipeA.id),
    'в общем списке только назначенные воронки',
  );
  const STAGE = { error: 'Этап не найден' };
  const created = await call(user.cookie, 'POST', '/deals', { name: 'Не туда', stage_id: pipeB.active });
  assert.deepEqual([created.status, created.body], [400, STAGE]);
  const quick = await call(user.cookie, 'POST', '/deals/quick', { name: 'Не туда', stage_id: pipeB.active });
  assert.deepEqual([quick.status, quick.body], [400, STAGE]);
  const patched = await call(user.cookie, 'PATCH', `/deals/${mineDeal}`, { stage_id: pipeB.active });
  assert.deepEqual([patched.status, patched.body], [400, STAGE]);
  const bulk = await call(user.cookie, 'POST', '/deals/bulk', {
    ids: [mineDeal],
    action: 'stage',
    stage_id: pipeB.active,
  });
  assert.deepEqual([bulk.status, bulk.body], [400, STAGE]);
  assert.equal(db.prepare('SELECT stage_id FROM deals WHERE id=?').get(mineDeal).stage_id, pipeA.active);
  const ok = await call(user.cookie, 'POST', '/deals', { name: 'Туда', stage_id: pipeA.active });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
});

test('теги: переименование ролью «отдел» меняет тег только в видимых сделках', async () => {
  const own = dealOf('Тег свой', mate),
    foreign = dealOf('Тег чужой', stranger);
  db.prepare('UPDATE deals SET tags=? WHERE id IN (?,?)').run('vip, срочно', own, foreign);
  db.prepare("INSERT OR REPLACE INTO tag_colors (tag_key,color) VALUES ('vip','#112233')").run();
  const r = await call(boss.cookie, 'POST', '/deal-tags/rename', { from: 'vip', to: 'gold' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, 1);
  assert.equal(db.prepare('SELECT tags FROM deals WHERE id=?').get(own).tags, 'gold, срочно');
  assert.equal(db.prepare('SELECT tags FROM deals WHERE id=?').get(foreign).tags, 'vip, срочно');
  assert.equal(db.prepare("SELECT color FROM tag_colors WHERE tag_key='vip'").get()?.color, '#112233', 'цвет остался');
  assert.equal(db.prepare("SELECT 1 FROM tag_colors WHERE tag_key='gold'").get(), undefined);
  // удаление: чужая сделка сохраняет тег, цвет остаётся
  const del = await call(boss.cookie, 'POST', '/deal-tags/delete', { tag: 'срочно' });
  assert.equal(del.body.changed, 1);
  assert.equal(db.prepare('SELECT tags FROM deals WHERE id=?').get(foreign).tags, 'vip, срочно');
  // администратор видит все сделки: цвет переезжает вместе с тегом
  const all = await call(owner, 'POST', '/deal-tags/rename', { from: 'vip', to: 'gold' });
  assert.equal(all.status, 200);
  assert.equal(db.prepare('SELECT color FROM tag_colors WHERE tag_key=?').get('gold')?.color, '#112233');
  assert.equal(db.prepare("SELECT 1 FROM tag_colors WHERE tag_key='vip'").get(), undefined);
});

test('карточка сделки: контакт без «Базы» виден через видимую сделку; счётчик задач считает задачи видимой сделки', async () => {
  const contact = Number(
    db
      .prepare("INSERT INTO contacts (name,first_name,last_name,owner_id) VALUES ('Анна Клиент','Анна','Клиент',?)")
      .run(stranger.id).lastInsertRowid,
  );
  const hiddenContact = Number(
    db
      .prepare("INSERT INTO contacts (name,first_name,last_name,owner_id) VALUES ('Чужой Контакт','Чужой','Контакт',?)")
      .run(stranger.id).lastInsertRowid,
  );
  const deal = dealOf('Сделка с контактом', mate);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(contact, deal);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(deal, contact);
  const foreignDeal = dealOf('Чужая сделка с тем же контактом', stranger);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(foreignDeal, hiddenContact);
  for (const assignee of [stranger.id, mate.id])
    db.prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES ('Позвонить',?,?,'2099-01-01T10:00:00Z')").run(
      deal,
      assignee,
    );
  db.prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES ('Чужая',?,?,'2099-01-01T10:00:00Z')").run(
    foreignDeal,
    stranger.id,
  );
  const card = await call(boss.cookie, 'GET', `/deals/${deal}`);
  assert.equal(card.status, 200);
  assert.deepEqual(
    card.body.contacts.map(c => c.id),
    [contact],
    'контакт чужого отдела виден через видимую сделку',
  );
  assert.equal(card.body.contact_name, 'Анна Клиент');
  assert.equal(card.body.open_tasks_count, 2, 'обе задачи видимой сделки');
  assert.equal(card.body.tasks.length, 2);
  const list = await call(boss.cookie, 'GET', `/deals?pipeline_id=${pipeA.id}`);
  assert.equal(list.body.find(d => d.id === deal).open_tasks_count, 2);
  // без «Примечаний, задач и истории» — только назначенные мне
  const narrow = await newRole({ name: 'Отдел без примечаний', deal_scope: 'group', rights: ['deals.edit'] });
  const narrowUser = await staff(groupA, narrow);
  const narrowCard = await call(narrowUser.cookie, 'GET', `/deals/${deal}`);
  assert.equal(narrowCard.body.open_tasks_count, 0);
  assert.equal(narrowCard.body.tasks.length, 0);
});

test('корзина и восстановление: по охвату отдела', async () => {
  const own = dealOf('Корзина своя', mate),
    foreign = dealOf('Корзина чужая', stranger);
  db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id IN (?,?)').run(own, foreign);
  const trash = await call(boss.cookie, 'GET', '/trash/deals');
  const ids = trash.body.map(d => d.id);
  assert.ok(ids.includes(own) && !ids.includes(foreign));
  assert.equal((await call(boss.cookie, 'POST', `/deals/${foreign}/restore`)).status, 404);
  assert.equal((await call(boss.cookie, 'POST', `/deals/${own}/restore`)).status, 200);
});

test('снять ответственного: роли «отдел» и «свои» — 403, администратор — можно', async () => {
  const ownRole = await newRole({ name: 'Свои', deal_scope: 'own', rights: DEAL_RIGHTS });
  const solo = await staff(null, ownRole);
  for (const [who, user] of [
    ['отдел', boss],
    ['свои', solo],
  ]) {
    const deal = dealOf('Снять ' + who, user);
    const r = await call(user.cookie, 'PATCH', `/deals/${deal}`, { owner_id: null });
    assert.equal(r.status, 403, who);
    assert.equal(db.prepare('SELECT owner_id FROM deals WHERE id=?').get(deal).owner_id, user.id);
  }
  const deal = dealOf('Снять админом', mate);
  const r = await call(owner, 'PATCH', `/deals/${deal}`, { owner_id: null });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(db.prepare('SELECT owner_id FROM deals WHERE id=?').get(deal).owner_id, null);
});

test('массовая задача под ролью «отдел»: коллега можно, другой отдел — 403', async () => {
  const deal = dealOf('Задача пачкой', mate);
  const task = who => ({ ids: [deal], action: 'task', title: 'Позвонить', due_at: '2099-01-01T10:00', owner_id: who });
  const ok = await call(boss.cookie, 'POST', '/deals/bulk', task(mate.id));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const denied = await call(boss.cookie, 'POST', '/deals/bulk', task(stranger.id));
  assert.deepEqual([denied.status, denied.body], [403, { error: 'Можно назначать только сотрудникам своего отдела' }]);
});

// --- задачи, контакты, компании и дубли ---
const entRole = await newRole({
  name: 'Отдел с контактами',
  deal_scope: 'group',
  // дубли сводятся по почте только с see.contact_details
  rights: [...DEAL_RIGHTS, 'contacts.edit', 'contacts.delete', 'see.contact_details'],
});
const newContact = (name, ownerId, extra = {}) =>
  Number(
    db
      .prepare('INSERT INTO contacts (name,first_name,owner_id,email,phone) VALUES (?,?,?,?,?)')
      .run(name, name, ownerId, extra.email ?? '', extra.phone ?? '').lastInsertRowid,
  );

test('своя задача на невидимой сделке видна в списке задач без номера и названия сделки', async () => {
  const ownRole = await newRole({ name: 'Свои для задач', deal_scope: 'own', rights: DEAL_RIGHTS });
  const solo = await staff(null, ownRole);
  const foreignDeal = dealOf('Сделка коллеги для задач', mate);
  const soloDeal = dealOf('Сделка solo', solo);
  const insert = db.prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES (?,?,?,'2099-01-01T10:00:00Z')");
  const mine = Number(insert.run('Моя на чужой', foreignDeal, solo.id).lastInsertRowid);
  const theirs = Number(insert.run('Чужая на чужой', foreignDeal, mate.id).lastInsertRowid);
  const onOwn = Number(insert.run('На моей', soloDeal, mate.id).lastInsertRowid);
  const list = await call(solo.cookie, 'GET', '/tasks?state=all&limit=3000');
  assert.equal(list.status, 200);
  const row = list.body.find(x => x.id === mine);
  assert.ok(row, 'своя задача на невидимой сделке есть в списке');
  assert.equal(row.deal_id, null);
  assert.equal(row.deal_name, null);
  assert.equal(row.stage_name, null);
  assert.equal(row.pipeline_id, null);
  assert.ok(!list.body.some(x => x.id === theirs), 'чужая задача невидимой сделки скрыта');
  const own = list.body.find(x => x.id === onOwn);
  assert.equal(own?.deal_id, soloDeal, 'задача моей сделки — со сделкой');
  assert.equal(own.deal_name, 'Сделка solo');
});

test('руководитель видит и ставит задачи сотрудникам отдела; сотруднику другого отдела — 403', async () => {
  const mateDeal = dealOf('Сделка для задач руководителя', mate);
  const strangerDeal = dealOf('Чужая для задач руководителя', stranger);
  const insert = db.prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES (?,?,?,'2099-01-01T10:00:00Z')");
  const ofMate = Number(insert.run('Задача коллеги', null, mate.id).lastInsertRowid);
  const ofStranger = Number(insert.run('Задача чужого', null, stranger.id).lastInsertRowid);
  const onMateDeal = Number(insert.run('Чужого на нашей сделке', mateDeal, stranger.id).lastInsertRowid);
  const onStrangerDeal = Number(insert.run('Коллеги на чужой сделке', strangerDeal, mate.id).lastInsertRowid);
  const list = await call(boss.cookie, 'GET', '/tasks?state=all&limit=3000');
  const ids = list.body.map(x => x.id);
  assert.ok(
    ids.includes(ofMate) && ids.includes(onMateDeal) && ids.includes(onStrangerDeal),
    'свои, отдела, видимой сделки',
  );
  assert.ok(!ids.includes(ofStranger), 'задача сотрудника другого отдела вне сделок отдела скрыта');
  const task = who => ({ title: 'Позвонить', due_at: '2099-01-01T10:00', owner_id: who });
  const ok = await call(boss.cookie, 'POST', '/tasks', task(mate.id));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const denied = await call(boss.cookie, 'POST', '/tasks', task(stranger.id));
  assert.deepEqual([denied.status, denied.body], [403, { error: 'Можно назначать только сотрудникам своего отдела' }]);
  const counts = await call(boss.cookie, 'GET', '/tasks/counts');
  assert.equal(counts.status, 200);
  const listed = await call(boss.cookie, 'GET', '/tasks?state=open&limit=3000');
  assert.equal(counts.body.open, listed.body.length, 'счётчик «открытые» равен длине списка');
  assert.ok(counts.body.open >= 3, JSON.stringify(counts.body));
  assert.deepEqual(Object.keys(counts.body).sort(), ['done', 'open', 'overdue', 'today']);
  const facets = await call(boss.cookie, 'GET', '/tasks/facets');
  assert.ok(!facets.body.stages.some(s => s.pipeline_id === pipeB.id), 'в фильтрах нет воронок без видимых сделок');
});

test('контакт без «Базы»: виден через видимую сделку, в карточке — только видимые сделки и задачи; без связи — 404', async () => {
  const lead = await staff(groupA, entRole);
  const linked = newContact('Связанный контакт', stranger.id);
  const free = newContact('Контакт без связи', stranger.id);
  const visibleDeal = dealOf('Видимая сделка контакта', mate);
  const hiddenDeal = dealOf('Невидимая сделка контакта', stranger);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(linked, visibleDeal);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(hiddenDeal, linked);
  const insert = db.prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES (?,?,?,'2099-01-01T10:00:00Z')");
  insert.run('Задача видимой', visibleDeal, mate.id);
  insert.run('Задача невидимой', hiddenDeal, stranger.id);
  const card = await call(lead.cookie, 'GET', `/contacts/${linked}`);
  assert.equal(card.status, 200, JSON.stringify(card.body));
  assert.deepEqual(
    card.body.deals.map(d => d.id),
    [visibleDeal],
    'только видимые сделки',
  );
  assert.deepEqual(
    card.body.tasks.map(x => x.title),
    ['Задача видимой'],
    'только видимые задачи',
  );
  assert.equal((await call(lead.cookie, 'GET', `/contacts/${free}`)).status, 404);
  const list = await call(lead.cookie, 'GET', '/contacts?limit=500');
  const ids = list.body.map(c => c.id);
  assert.ok(ids.includes(linked) && !ids.includes(free), 'в списке — связанный, без связи нет');
  const entityList = await call(lead.cookie, 'GET', '/entity-list?kind=contact');
  assert.ok(entityList.body.items.some(c => c.id === linked) && !entityList.body.items.some(c => c.id === free));
  // ответственного не меняют на другого, но запись с прежним чужим ответственным правится
  const same = await call(lead.cookie, 'PATCH', `/contacts/${linked}`, { position: 'Директор', owner_id: stranger.id });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  const other = await call(lead.cookie, 'PATCH', `/contacts/${linked}`, { owner_id: mate.id });
  assert.deepEqual([other.status, other.body], [403, { error: 'Можно назначать только себе' }]);
  const mine = await call(lead.cookie, 'PATCH', `/contacts/${linked}`, { owner_id: lead.id });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
});

test('контакт без «Базы» с назначенными воронками: своя сделка невидимой воронки в карточке не показывается', async () => {
  const pipesRole = await newRole({
    name: 'Воронки для контактов',
    deal_scope: 'own',
    pipeline_scope: 'assigned',
    rights: PIPED_RIGHTS,
  });
  const user = await newUser();
  await setRole(user.id, pipesRole.id);
  await setPipelines(user.id, [pipeA.id]);
  const cookie = await login(user.email);
  const contact = newContact('Контакт воронок', user.id);
  const inA = dealOf('Своя в А', user, pipeA.active);
  const inB = dealOf('Своя в Б', user, pipeB.active);
  db.prepare('UPDATE deals SET contact_id=? WHERE id IN (?,?)').run(contact, inA, inB);
  const card = await call(cookie, 'GET', `/contacts/${contact}`);
  assert.equal(card.status, 200);
  assert.deepEqual(
    card.body.deals.map(d => d.id),
    [inA],
  );
});

test('дубли и объединения: пары только из видимых контактов', async () => {
  const dupBoss = await staff(groupA, entRole);
  const a1 = newContact('Дубль А1', dupBoss.id, { email: 'dup-a@example.test' });
  const a2 = newContact('Дубль А2', dupBoss.id, { email: 'dup-a@example.test' });
  const b1 = newContact('Дубль Б1', stranger.id, { email: 'dup-b@example.test' });
  const b2 = newContact('Дубль Б2', stranger.id, { email: 'dup-b@example.test' });
  const m1 = newContact('Дубль М1', dupBoss.id, { email: 'dup-m@example.test' });
  const m2 = newContact('Дубль М2', stranger.id, { email: 'dup-m@example.test' });
  // чужой контакт, привязанный к видимой сделке, входит в видимые: пара с моим контактом показывается
  const v1 = newContact('Дубль В1', dupBoss.id, { email: 'dup-v@example.test' });
  const v2 = newContact('Дубль В2', stranger.id, { email: 'dup-v@example.test' });
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(v2, dealOf('Сделка с контактом В2', mate));
  const groupsOf = r => r.body.map(g => g.ids.slice().sort((x, y) => x - y));
  const mine = await call(dupBoss.cookie, 'GET', '/duplicates?kind=contact');
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.deepEqual(
    groupsOf(mine).sort((x, y) => x[0] - y[0]),
    [
      [a1, a2],
      [v1, v2],
    ],
    'только пары из видимых; чужая пара и половина смешанной не видны',
  );
  const all = await call(owner, 'GET', '/duplicates?kind=contact');
  const every = groupsOf(all).map(String);
  for (const pair of [
    [a1, a2],
    [b1, b2],
    [m1, m2],
  ])
    assert.ok(every.includes(String(pair)), 'администратор видит ' + pair);
  const similar = await call(dupBoss.cookie, 'GET', '/duplicates/similar?kind=contact&email=dup-m@example.test');
  assert.deepEqual(
    similar.body.map(x => x.id),
    [m1],
  );
  const hidden = await call(dupBoss.cookie, 'GET', '/duplicates/similar?kind=contact&email=dup-b@example.test');
  assert.deepEqual(hidden.body, []);
  const insertMerge = db.prepare(
    "INSERT INTO entity_merges (kind,target_id,source_ids_json,label,snapshot_json,user_id) VALUES ('contact',?,?,?,'{}',?)",
  );
  insertMerge.run(a1, JSON.stringify([a2]), 'Видимое объединение', 1);
  insertMerge.run(b1, JSON.stringify([b2]), 'Невидимое объединение', 1);
  const history = await call(dupBoss.cookie, 'GET', '/merges?kind=contact');
  assert.deepEqual(
    history.body.map(x => x.label),
    ['Видимое объединение'],
  );
  const dismiss = await call(dupBoss.cookie, 'POST', '/duplicates/dismiss', { kind: 'contact', ids: [m1, m2] });
  assert.equal(dismiss.status, 404, 'невидимая запись пары — как несуществующая');
});

test('массовые действия с контактами и корзина: невидимая запись — 404, ответственный вне прав — 403, задача чужому отделу — 403', async () => {
  const lead = await staff(groupA, entRole);
  const mine = newContact('Свой для пачки', lead.id);
  const free = newContact('Чужой для пачки', stranger.id);
  const viaDeal = newContact('Через сделку для пачки', stranger.id);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(viaDeal, dealOf('Сделка для пачки', mate));
  const bulk = (path, body) => call(lead.cookie, 'POST', '/entities/' + path, { kind: 'contact', ...body });
  const hidden = await bulk('bulk', { ids: [mine, free], action: 'tags', mode: 'add', tags: 'x' });
  assert.deepEqual([hidden.status, hidden.body], [404, { error: 'Одна из записей не найдена' }]);
  const toMate = await bulk('bulk', { ids: [mine, viaDeal], action: 'owner', owner_id: mate.id });
  assert.deepEqual([toMate.status, toMate.body], [403, { error: 'Можно назначать только себе' }]);
  const toSelf = await bulk('bulk', { ids: [mine, viaDeal], action: 'owner', owner_id: lead.id });
  assert.equal(toSelf.status, 200, JSON.stringify(toSelf.body));
  const task = who => ({ ids: [mine], title: 'Позвонить', owner_id: who });
  assert.equal((await bulk('bulk-task', task(mate.id))).status, 201);
  const denied = await bulk('bulk-task', task(stranger.id));
  assert.deepEqual([denied.status, denied.body], [403, { error: 'Можно назначать только сотрудникам своего отдела' }]);
  assert.equal((await bulk('bulk-delete', { ids: [free] })).status, 404);
  assert.equal((await bulk('bulk-delete', { ids: [mine] })).status, 200);
  const trash = await call(lead.cookie, 'GET', '/trash/entities?kind=contact');
  assert.deepEqual(
    trash.body.map(x => x.id),
    [mine],
  );
  assert.equal((await call(lead.cookie, 'POST', `/contacts/${free}/restore`)).status, 404);
  assert.equal((await call(lead.cookie, 'POST', `/contacts/${mine}/restore`)).status, 200);
});

test('своя задача на чужом контакте без «Базы» видна без имени и номера контакта; счётчики её считают', async () => {
  const worker = await staff(
    null,
    await newRole({ name: 'Свои для контактов задач', deal_scope: 'own', rights: DEAL_RIGHTS }),
  );
  const foreign = newContact('Чужой контакт задачи', stranger.id);
  const trashed = newContact('Контакт в корзине', worker.id);
  db.prepare('UPDATE contacts SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(trashed);
  const insert = db.prepare(
    "INSERT INTO tasks (title,contact_id,owner_id,due_at) VALUES (?,?,?,'2099-01-01T10:00:00Z')",
  );
  const mine = Number(insert.run('Моя на чужом контакте', foreign, worker.id).lastInsertRowid);
  const inTrash = Number(insert.run('Моя на контакте из корзины', trashed, worker.id).lastInsertRowid);
  const before = await call(worker.cookie, 'GET', '/tasks/counts');
  const list = await call(worker.cookie, 'GET', '/tasks?state=open&limit=3000');
  const row = list.body.find(x => x.id === mine);
  assert.ok(row, 'задача на чужом контакте есть в списке');
  assert.equal(row.contact_id, null);
  assert.equal(row.contact_name, null);
  assert.ok(!list.body.some(x => x.id === inTrash), 'задача на контакте из корзины скрыта, как раньше');
  assert.equal(before.body.open, list.body.length);
  assert.equal(before.body.open, 1);
  // фильтр по номеру невидимого контакта не подтверждает связь
  assert.equal((await call(worker.cookie, 'GET', '/tasks?state=open&contact_ids=' + foreign)).body.length, 0);
});

test('карточки и корзина: номер невидимой сделки задачи не выдаётся', async () => {
  const lead = await staff(groupA, entRole);
  const contact = newContact('Контакт карточки', lead.id);
  const foreignDeal = dealOf('Чужая сделка карточки', stranger);
  const task = Number(
    db
      .prepare(
        "INSERT INTO tasks (title,deal_id,contact_id,owner_id,due_at) VALUES ('Моя',?,?,?,'2099-01-01T10:00:00Z')",
      )
      .run(foreignDeal, contact, lead.id).lastInsertRowid,
  );
  const card = await call(lead.cookie, 'GET', `/contacts/${contact}`);
  const row = card.body.tasks.find(x => x.id === task);
  assert.ok(row);
  assert.deepEqual([row.deal_id, row.deal_name], [null, null]);
  db.prepare('UPDATE tasks SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(task);
  const trash = await call(lead.cookie, 'GET', '/trash/tasks');
  assert.equal(trash.body.find(x => x.id === task)?.deal_id, null);
});

test('список задач по наборам номеров: тот же ответ, что построчная проверка, и без SCAN tasks', async () => {
  const noNotes = await newRole({ name: 'Отдел без задач', deal_scope: 'group', rights: ['deals.edit'] });
  const ownRole = await newRole({ name: 'Свои для набора', deal_scope: 'own', rights: DEAL_RIGHTS });
  const pipesRole = await newRole({
    name: 'Свои и воронка',
    deal_scope: 'own',
    pipeline_scope: 'assigned',
    rights: PIPED_RIGHTS,
  });
  const piped = await staff(null, pipesRole);
  await setPipelines(piped.id, [pipeA.id]);
  const people = [boss, mate, stranger, await staff(groupA, noNotes), await staff(null, ownRole), piped];
  const insert = db.prepare(
    "INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES ('Набор',?,?,'2099-01-01T10:00:00Z')",
  );
  for (const who of people) {
    const inA = dealOf('Набор А', who, pipeA.active),
      inB = dealOf('Набор Б', who, pipeB.active);
    for (const deal of [inA, inB, null]) for (const assignee of [who, mate, stranger]) insert.run(deal, assignee.id);
  }
  db.prepare("UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE name='Набор Б' AND owner_id=?").run(mate.id);
  for (const who of people) {
    const req = { user: { id: who.id } };
    const row = taskScopeSql(req, 't'),
      list = taskListSql(req, 't');
    const ids = scope => db.prepare(`SELECT t.id FROM tasks t WHERE ${scope.sql}`).pluck().all(scope.params);
    assert.deepEqual(ids(list), ids(row), `сотрудник ${who.id}: набор номеров совпадает с построчной проверкой`);
    if (list.sql !== row.sql) {
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM tasks t WHERE t.deleted_at IS NULL AND ${list.sql}`)
        .all(list.params)
        .map(r => r.detail)
        .join('\n');
      assert.ok(!/\bSCAN t\b/.test(plan), plan);
    }
  }
  assert.notEqual(taskListSql({ user: { id: people[4].id } }).sql, taskScopeSql({ user: { id: people[4].id } }).sql);
});

// --- поиск, файлы, выгрузка, «Входящие», справочники воронок ---
const newCompany = (name, ownerId) =>
  Number(db.prepare('INSERT INTO companies (name,owner_id) VALUES (?,?)').run(name, ownerId).lastInsertRowid);
const assignedRole = await newRole({
  name: 'Назначенные для задачи 5',
  pipeline_scope: 'assigned',
  deal_scope: 'all',
  // раздел «Файлы» требует see.files
  rights: [...PIPED_RIGHTS, 'section.inbox', 'section.files', 'see.files'],
});
const piped5 = await staff(null, assignedRole);
await setPipelines(piped5.id, [pipeA.id]);

test('поиск: руководитель находит сделку коллеги, сделку другого отдела — нет; назначенные воронки — только их', async () => {
  const ofMate = dealOf('Поискоцвет коллеги', mate),
    ofMateB = dealOf('Поискоцвет коллеги в Б', mate, pipeB.active),
    ofStranger = dealOf('Поискоцвет чужого', stranger),
    ofStrangerB = dealOf('Поискоцвет чужого в Б', stranger, pipeB.active);
  // контакт без «Базы» виден через видимую сделку, контакт без связи — нет
  const linked = newContact('Поискоцвет Связанный', stranger.id),
    free = newContact('Поискоцвет Свободный', stranger.id);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(linked, ofMate);
  const search = async who => {
    const r = await call(who.cookie, 'GET', `/search?q=${encodeURIComponent('Поискоцвет')}&limit=50`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.totals.deals, r.body.deals.length);
    return { deals: r.body.deals.map(d => d.id).sort(), contacts: r.body.contacts.map(c => c.id) };
  };
  const lead = await search(boss);
  assert.deepEqual(
    lead.deals,
    [ofMate, ofMateB].sort((a, b) => a - b),
    'отдел — во всех воронках, другой отдел — нет',
  );
  assert.ok(
    lead.contacts.includes(linked) && !lead.contacts.includes(free),
    'контакт видимой сделки — да, без связи — нет',
  );
  const piped = await search(piped5);
  assert.deepEqual(
    piped.deals,
    [ofMate, ofStranger].sort((a, b) => a - b),
    'назначенные воронки — только их сделки',
  );
  assert.ok(!piped.deals.includes(ofStrangerB) && !piped.deals.includes(ofMateB));
  // фильтр чужой воронки на странице поиска ничего не открывает
  const foreign = await call(
    piped5.cookie,
    'GET',
    `/search?q=${encodeURIComponent('Поискоцвет')}&pipelines=${pipeB.id}`,
  );
  assert.deepEqual(foreign.body.deals, []);
});

test('файлы: список, цели и скачивание — по видимости записи', async () => {
  const fileRole = await newRole({
    name: 'Отдел с файлами',
    deal_scope: 'group',
    rights: [...DEAL_RIGHTS, 'section.files', 'see.files', 'deals.export', 'contacts.export', 'files.upload'],
  });
  const lead = await staff(groupA, fileRole);
  const ofMate = dealOf('Файлоцвет коллеги', mate),
    ofStranger = dealOf('Файлоцвет чужого', stranger);
  const linked = newContact('Файлоцвет Связанный', stranger.id),
    free = newContact('Файлоцвет Свободный', stranger.id);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(linked, ofMate);
  const upload = async (type, id, name) => {
    const r = await fetch(`${t.base}/attachments/${type}/${id}`, {
      method: 'POST',
      headers: { Cookie: owner, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) },
      body: Buffer.from('файл ' + name),
    });
    const text = await r.text();
    assert.equal(r.status, 201, text);
    return JSON.parse(text).id;
  };
  const mateFile = await upload('deal', ofMate, 'файлоцвет-коллеги.txt'),
    strangerFile = await upload('deal', ofStranger, 'файлоцвет-чужого.txt'),
    linkedFile = await upload('contact', linked, 'файлоцвет-связанного.txt'),
    freeFile = await upload('contact', free, 'файлоцвет-свободного.txt');
  const list = await call(lead.cookie, 'GET', '/files?q=файлоцвет&page_size=100');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual(
    list.body.items.map(f => f.id).sort((a, b) => a - b),
    [mateFile, linkedFile].sort((a, b) => a - b),
  );
  assert.equal(list.body.total, 2);
  // SQLite lower() не меняет кириллицу: ищем без заглавной буквы
  const targets = async kind =>
    (await call(lead.cookie, 'GET', `/file-targets?kind=${kind}&q=айлоцвет`)).body.map(r => r.id);
  assert.deepEqual(await targets('deal'), [ofMate]);
  assert.deepEqual(await targets('contact'), [linked]);
  const download = id => call(lead.cookie, 'GET', `/attachments/${id}/download`);
  assert.equal((await download(mateFile)).status, 200);
  assert.equal((await download(linkedFile)).status, 200);
  const hidden = await download(strangerFile),
    missing = await download(99999999);
  assert.deepEqual([hidden.status, hidden.body], [missing.status, missing.body]);
  assert.equal(hidden.status, 404);
  assert.equal((await download(freeFile)).status, 404);
  // назначенные воронки: файл сделки чужой воронки не виден
  const ofB = dealOf('Файлоцвет в Б', mate, pipeB.active);
  const bFile = await upload('deal', ofB, 'файлоцвет-б.txt');
  const pipedList = await call(piped5.cookie, 'GET', '/files?q=файлоцвет&page_size=100');
  const pipedIds = pipedList.body.items.map(f => f.id);
  assert.ok(pipedIds.includes(mateFile) && pipedIds.includes(strangerFile) && !pipedIds.includes(bFile));
  const pipedDeals = (await call(piped5.cookie, 'GET', '/file-targets?kind=deal&q=айлоцвет')).body.map(r => r.id);
  assert.ok(!pipedDeals.includes(ofB) && pipedDeals.includes(ofStranger));
});

test('выгрузка CSV: только видимые сделки и контакты', async () => {
  const csvRole = await newRole({
    name: 'Отдел с выгрузкой',
    deal_scope: 'group',
    rights: [...DEAL_RIGHTS, 'deals.export', 'contacts.export', 'deals.import', 'contacts.import'],
  });
  const lead = await staff(groupA, csvRole);
  const ofMate = dealOf('Выгрузкоцвет коллеги', mate);
  dealOf('Выгрузкоцвет чужого', stranger);
  const linked = newContact('Выгрузкоцвет Связанный', stranger.id);
  newContact('Выгрузкоцвет Свободный', stranger.id);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(linked, ofMate);
  const csv = async path => {
    const r = await fetch(t.base + path, { headers: { Cookie: lead.cookie } });
    assert.equal(r.status, 200);
    return r.text();
  };
  const deals = await csv('/export/deals.csv');
  assert.ok(deals.includes('Выгрузкоцвет коллеги') && !deals.includes('Выгрузкоцвет чужого'));
  assert.ok(deals.includes('Выгрузкоцвет Связанный'), 'контакт видимой сделки — в строке сделки');
  // больше одной пачки (500 строк): видимые номера идут отрезками, ни одна запись не теряется и не повторяется
  const many = db.transaction(() =>
    Array.from({ length: 1200 }, (_, i) => newContact(`Пачкоцвет ${i}`, i % 2 ? lead.id : stranger.id)),
  )();
  db.prepare('UPDATE contacts SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(many[1]);
  const contacts = await csv('/export/contacts.csv');
  assert.ok(contacts.includes('Выгрузкоцвет Связанный') && !contacts.includes('Выгрузкоцвет Свободный'));
  const batchRows = contacts.split('\r\n').filter(line => line.includes('Пачкоцвет '));
  assert.equal(batchRows.length, 599, 'свои живые контакты — все, по одному разу');
  assert.equal(new Set(batchRows).size, 599);
  const pipedRole = await newRole({
    name: 'Воронка с выгрузкой',
    pipeline_scope: 'assigned',
    deal_scope: 'all',
    rights: [...PIPED_RIGHTS, 'deals.export'],
  });
  const piped = await staff(null, pipedRole);
  await setPipelines(piped.id, [pipeB.id]);
  dealOf('Выгрузкоцвет в Б', stranger, pipeB.active);
  const r = await fetch(t.base + '/export/deals.csv', { headers: { Cookie: piped.cookie } });
  const pipedCsv = await r.text();
  assert.ok(pipedCsv.includes('Выгрузкоцвет в Б') && !pipedCsv.includes('Выгрузкоцвет чужого'));

  // загрузка: компания ищется среди видимых, ответственный — только тот, кого можно назначить
  const seen = newCompany('Видимая компания загрузки', stranger.id),
    hidden = newCompany('Невидимая компания загрузки', stranger.id);
  db.prepare('UPDATE deals SET company_id=? WHERE id=?').run(seen, ofMate);
  const mateName = db.prepare('SELECT name FROM users WHERE id=?').pluck().get(mate.id),
    strangerName = db.prepare('SELECT name FROM users WHERE id=?').pluck().get(stranger.id);
  const imported = await call(lead.cookie, 'POST', '/import/deals.csv', {
    pipeline_id: pipeA.id,
    csv: [
      'name,company_name,owner_name',
      `Загружена коллеге,Видимая компания загрузки,${mateName}`,
      `Загружена чужому,Невидимая компания загрузки,${strangerName}`,
    ].join('\n'),
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  const row = name => db.prepare('SELECT owner_id,company_id FROM deals WHERE name=?').get(name);
  assert.deepEqual(row('Загружена коллеге'), { owner_id: mate.id, company_id: seen });
  const other = row('Загружена чужому');
  assert.equal(other.owner_id, lead.id, 'сотрудник другого отдела не назначается — ответственный я');
  assert.notEqual(other.company_id, hidden, 'невидимая компания не находится по имени');
  assert.equal(db.prepare('SELECT owner_id FROM companies WHERE id=?').pluck().get(other.company_id), lead.id);
  // загрузка в чужую воронку — как в несуществующую
  const foreign = await call(piped.cookie, 'POST', '/import/deals.csv', { pipeline_id: pipeA.id, csv: 'name\nА' });
  const nowhere = await call(piped.cookie, 'POST', '/import/deals.csv', { pipeline_id: 99999999, csv: 'name\nА' });
  assert.deepEqual([foreign.status, foreign.body], [nowhere.status, nowhere.body]);
});

test('Входящие: чужая воронка — 400 «Укажите воронку», заявка чужой воронки — 404', async () => {
  const lead = await staff(
    groupA,
    await newRole({
      name: 'Отдел с заявками',
      deal_scope: 'group',
      rights: [...DEAL_RIGHTS, 'section.inbox'],
    }),
  );
  const addLead = (title, pipelineId, status = 'pending', resolvedBy = null) =>
    Number(
      db
        .prepare('INSERT INTO inbox_leads (pipeline_id,title,contact_name,status,resolved_by) VALUES (?,?,?,?,?)')
        .run(pipelineId, title, 'Заявитель', status, resolvedBy).lastInsertRowid,
    );
  const inA = addLead('Заявка А', pipeA.id),
    inB = addLead('Заявка Б', pipeB.id),
    byMate = addLead('Разобрана коллегой', pipeA.id, 'rejected', mate.id),
    byStranger = addLead('Разобрана чужим', pipeA.id, 'rejected', stranger.id);
  const WANT = [400, { error: 'Укажите воронку' }];
  for (const pid of [pipeB.id, 99999999]) {
    const r = await call(piped5.cookie, 'GET', `/inbox?pipeline_id=${pid}&state=all`);
    assert.deepEqual([r.status, r.body], WANT, String(pid));
  }
  const own = await call(piped5.cookie, 'GET', `/inbox?pipeline_id=${pipeA.id}&state=all`);
  assert.equal(own.status, 200);
  assert.ok(own.body.some(l => l.id === inA));
  const hidden = await call(piped5.cookie, 'POST', `/inbox/${inB}/reject`),
    missing = await call(piped5.cookie, 'POST', '/inbox/99999999/reject');
  assert.deepEqual([hidden.status, hidden.body], [missing.status, missing.body]);
  assert.equal(hidden.status, 404);
  const created = await call(piped5.cookie, 'POST', '/inbox', { pipeline_id: pipeB.id, title: 'Не туда', phone: '1' });
  assert.deepEqual([created.status, created.body], [400, { error: 'Проверьте данные заявки' }]);
  const forms = await call(piped5.cookie, 'GET', `/pipelines/${pipeB.id}/forms`);
  assert.deepEqual([forms.status, forms.body], [404, { error: 'Воронка не найдена' }]);

  // отдел: разобранные сотрудником отдела видны, другим отделом — нет
  const list = await call(lead.cookie, 'GET', `/inbox?pipeline_id=${pipeA.id}&state=all`);
  const ids = list.body.map(l => l.id);
  assert.ok(ids.includes(inA) && ids.includes(byMate) && !ids.includes(byStranger), JSON.stringify(ids));
  assert.equal((await call(lead.cookie, 'POST', `/inbox/${byStranger}/restore`)).status, 404);
  assert.equal((await call(lead.cookie, 'POST', `/inbox/${byMate}/restore`)).status, 200);
  // принять заявку на коллегу — можно, на сотрудника другого отдела — 403
  const toStranger = await call(lead.cookie, 'POST', `/inbox/${inA}/accept`, {
    stage_id: pipeA.active,
    owner_id: stranger.id,
  });
  assert.deepEqual(
    [toStranger.status, toStranger.body],
    [403, { error: 'Можно назначать только сотрудникам своего отдела' }],
  );
  const toMate = await call(lead.cookie, 'POST', `/inbox/${inA}/accept`, { stage_id: pipeA.active, owner_id: mate.id });
  assert.equal(toMate.status, 200, JSON.stringify(toMate.body));
});

test('справочники: при назначенных воронках /api/pipelines и /api/stages — только назначенные; формы чужой воронки — 404', async () => {
  const pipes = await call(piped5.cookie, 'GET', '/pipelines');
  assert.deepEqual(
    pipes.body.map(p => p.id),
    [pipeA.id],
  );
  const stagesB = await call(piped5.cookie, 'GET', `/stages?pipeline_id=${pipeB.id}`);
  assert.deepEqual([stagesB.status, stagesB.body], [200, []]);
  const stagesA = await call(piped5.cookie, 'GET', `/stages?pipeline_id=${pipeA.id}`);
  assert.ok(stagesA.body.length > 0);
  const all = await call(piped5.cookie, 'GET', '/stages?pipeline_id=all');
  assert.ok(all.body.length > 0 && all.body.every(s => s.pipeline_id === pipeA.id));
  for (const tail of ['forms', 'automations', 'triggers', 'card-layout']) {
    const hidden = await call(piped5.cookie, 'GET', `/pipelines/${pipeB.id}/${tail}`),
      missing = await call(piped5.cookie, 'GET', `/pipelines/99999999/${tail}`);
    assert.deepEqual([hidden.status, hidden.body], [missing.status, missing.body], tail);
    assert.equal(hidden.status, 404, tail);
    assert.equal((await call(piped5.cookie, 'GET', `/pipelines/${pipeA.id}/${tail}`)).status, 200, tail);
  }
  // администратор и все воронки — без изменений
  const ownerPipes = await call(owner, 'GET', '/pipelines');
  assert.ok(ownerPipes.body.some(p => p.id === pipeB.id));
  assert.equal((await call(boss.cookie, 'GET', `/pipelines/${pipeB.id}/forms`)).status, 200);
});

// Защита от дублей: второй контакт с тем же телефоном не заводится — заявка
// привязывается к найденному контакту, даже невидимому принимающему; дальше он виден через сделку по правилам ролей.
// Компания с тем же названием — не дубль: невидимая по названию не привязывается, как раньше
test('Входящие: невидимый контакт с тем же телефоном привязывается, невидимая компания по названию — нет', async () => {
  const ownRole = await newRole({
    name: 'Свои с заявками',
    deal_scope: 'own',
    rights: [...DEAL_RIGHTS, 'section.inbox'],
  });
  const noCreate = await newRole({
    name: 'Свои с заявками без создания',
    deal_scope: 'own',
    rights: ['deals.create', 'section.inbox'],
  });
  const solo = await staff(null, ownRole),
    bare = await staff(null, noCreate);
  const hiddenContact = newContact('Тайный Контакт', stranger.id, { phone: '+7 (900) 555-11-22' });
  const hiddenCompany = newCompany('ООО «Тайная компания»', stranger.id);
  const seenContact = newContact('Мой Контакт', solo.id, { phone: '+7 (900) 555-33-44' });
  const addLead = (title, extra) =>
    Number(
      db
        .prepare('INSERT INTO inbox_leads (pipeline_id,title,contact_name,phone,company_name) VALUES (?,?,?,?,?)')
        .run(pipeA.id, title, extra.contact_name ?? 'Заявитель', extra.phone ?? '', extra.company_name ?? '')
        .lastInsertRowid,
    );
  const accept = (who, id) => call(who.cookie, 'POST', `/inbox/${id}/accept`, { stage_id: pipeA.active });
  const dealOfLead = id => db.prepare('SELECT deal_id FROM inbox_leads WHERE id=?').pluck().get(id);
  const dealRow = id => db.prepare('SELECT contact_id,company_id FROM deals WHERE id=?').get(dealOfLead(id));

  // ответ того же вида, что без совпадения
  const hidden = await accept(solo, addLead('С тайным', { phone: '8 900 555 11 22', company_name: 'Тайная компания' }));
  const fresh = await accept(
    solo,
    addLead('Без совпадения', { phone: '8 900 777 00 00', company_name: 'Новая фирма' }),
  );
  assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.deepEqual(Object.keys(hidden.body).sort(), Object.keys(fresh.body).sort());
  const linked = db.prepare('SELECT contact_id,company_id,owner_id FROM deals WHERE id=?').get(hidden.body.deal_id);
  assert.equal(linked.contact_id, hiddenContact, 'контакт с тем же телефоном привязан, второй не заведён');
  assert.equal(db.prepare('SELECT owner_id FROM contacts WHERE id=?').pluck().get(hiddenContact), stranger.id);
  assert.notEqual(linked.company_id, hiddenCompany, 'невидимая компания по названию не привязана');
  // новая компания — на того, кого можно поставить ответственным записи (без «Базы» — на себя)
  assert.equal(db.prepare('SELECT owner_id FROM companies WHERE id=?').pluck().get(linked.company_id), solo.id);
  // видимое совпадение привязывается, как раньше
  const seenLead = addLead('Со своим', { phone: '8 (900) 555-33-44' });
  assert.equal((await accept(solo, seenLead)).status, 200);
  assert.equal(dealRow(seenLead).contact_id, seenContact);

  // без права создавать контакт: найденный контакт создавать не нужно — заявка принимается с ним; новый — 403
  const linkedHidden = addLead('Тайный без права', { phone: '+79005551122' });
  assert.equal((await accept(bare, linkedHidden)).status, 200);
  assert.equal(dealRow(linkedHidden).contact_id, hiddenContact);
  const deniedFresh = await accept(bare, addLead('Новый без права', { phone: '+79005559999' }));
  assert.equal(deniedFresh.status, 403);
});

test('Входящие: администратор и сотрудник с «Базой» по-прежнему находят существующий контакт', async () => {
  const hiddenContact = newContact('Общий Контакт', stranger.id, { phone: '+7 (900) 444-11-22' });
  const id = Number(
    db
      .prepare('INSERT INTO inbox_leads (pipeline_id,title,contact_name,phone) VALUES (?,?,?,?)')
      .run(pipeA.id, 'Для администратора', 'Заявитель', '89004441122').lastInsertRowid,
  );
  const r = await call(owner, 'POST', `/inbox/${id}/accept`, { stage_id: pipeA.active });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(db.prepare('SELECT contact_id FROM deals WHERE id=?').pluck().get(r.body.deal_id), hiddenContact);
});

test('поиск дубля для заявки без проверки видимости — ошибка, а не чужая запись', async () => {
  const { duplicates } = await import('../server/core.js');
  assert.throws(() => duplicates.existing('contact', { name: '', phone: '+79001112233', email: '' }), /видимости/);
});

// --- отчёты, «Мой день», журнал ---
const REPORT_RIGHTS = ['reports.ceo', 'reports.rop', 'reports.compare', 'reports.day', 'reports.journal'];
const reportGroupRole = await newRole({
  name: 'Руководитель с отчётами',
  deal_scope: 'group',
  rights: [...DEAL_RIGHTS, ...REPORT_RIGHTS],
});
const reportAssignedRole = await newRole({
  name: 'Назначенные с отчётами',
  deal_scope: 'all',
  pipeline_scope: 'assigned',
  rights: [...PIPED_RIGHTS, ...REPORT_RIGHTS],
});
const chief = await staff(groupA, reportGroupRole);
const pipedR = await staff(null, reportAssignedRole);
await setPipelines(pipedR.id, [pipeA.id]);
const pipeR = await t.newPipeline('Воронка отчётов');
const mskDay = shift => new Date(Date.now() + 3 * 3600000 + shift * 86400000).toISOString().slice(0, 10);
const period = `from=${mskDay(-1)}&to=${mskDay(1)}`;

test('отчёты: руководитель видит цифры отдела, сотрудники другого отдела из owner_ids отброшены', async () => {
  const ofMate = t.newDeal('Отчётная коллеги', pipeR.active, mate.id),
    ofStranger = t.newDeal('Отчётная чужого отдела', pipeR.active, stranger.id);
  const drill = async (cookie, extra = '') => {
    const r = await call(cookie, 'GET', `/reports?pipeline_ids=${pipeR.id}&${period}${extra}&drill=m.all.leads`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.deals.map(d => d.id);
  };
  // администратор видит обе
  const all = await drill(owner);
  assert.ok(all.includes(ofMate) && all.includes(ofStranger));
  // руководитель: без отбора — весь отдел; чужой сотрудник в owner_ids отброшен
  for (const extra of ['', `&owner_ids=${mate.id},${stranger.id}`, `&owner_ids=${stranger.id}`]) {
    const ids = await drill(chief.cookie, extra);
    assert.ok(ids.includes(ofMate), 'сделка коллеги в отчёте ' + extra);
    assert.ok(!ids.includes(ofStranger), 'сделки другого отдела нет ' + extra);
  }
  // без вкладки нужны все три права отчётов: у роли нет «Контроля» — вкладка «Руководителю продаж»
  const full = await call(chief.cookie, 'GET', `/reports?pipeline_ids=${pipeR.id}&${period}&tab=rop`);
  assert.equal(full.status, 200);
  const managers = full.body.managers.map(m => m.id);
  assert.ok(managers.includes(mate.id) && !managers.includes(stranger.id), JSON.stringify(managers));
});

test('сравнение: ячейка сотрудника другого отдела — 404 «Сотрудник не найден»', async () => {
  const q = `/reports/compare?pipeline_ids=${pipeR.id}&${period}`;
  const foreign = await call(chief.cookie, 'GET', `${q}&drill=c.${stranger.id}.moves`);
  assert.deepEqual([foreign.status, foreign.body], [404, { error: 'Сотрудник не найден' }]);
  const ofMate = await call(chief.cookie, 'GET', `${q}&drill=c.${mate.id}.moves`);
  assert.equal(ofMate.status, 200, JSON.stringify(ofMate.body));
  // таблица: запрошенный чужой сотрудник отброшен
  const table = await call(chief.cookie, 'GET', `${q}&owner_ids=${mate.id},${stranger.id}`);
  assert.equal(table.status, 200);
  assert.deepEqual(
    table.body.managers.map(m => m.id),
    [mate.id],
  );
  // сделка невидимой сделки в ячейке коллеги не показывается: коллега двигал сделку другого отдела
  const hidden = t.newDeal('Чужая, двигал коллега', pipeR.active, stranger.id);
  db.prepare(
    "INSERT INTO deal_stage_history (deal_id,from_pipeline_id,from_stage_id,to_pipeline_id,to_stage_id,to_stage_name,user_id) VALUES (?,?,?,?,?,'Этап',?)",
  ).run(hidden, pipeR.id, pipeR.active, pipeR.id, pipeR.active, mate.id);
  const moved = await call(owner, 'GET', `${q}&drill=c.${mate.id}.moves`);
  assert.ok(
    moved.body.deals.some(d => d.id === hidden),
    'администратор видит сделку в ячейке',
  );
  const movedChief = await call(chief.cookie, 'GET', `${q}&drill=c.${mate.id}.moves`);
  assert.ok(!movedChief.body.deals.some(d => d.id === hidden), 'руководитель — без невидимой сделки');
});

test('Мой день: руководитель открывает день сотрудника отдела; задач на контакте и компании в корзине нет', async () => {
  const due = new Date(Date.now() - 3600000).toISOString();
  const trashed = newContact('Контакт в корзине', chief.id);
  db.prepare("UPDATE contacts SET deleted_at='2026-01-01' WHERE id=?").run(trashed);
  const foreignContact = newContact('Контакт чужого отдела', stranger.id);
  const ownContact = newContact('Контакт руководителя', chief.id);
  const trashedCompany = newCompany('Компания в корзине', chief.id);
  db.prepare("UPDATE companies SET deleted_at='2026-01-01' WHERE id=?").run(trashedCompany);
  const deal = t.newDeal('Сделка дня коллеги', pipeR.active, mate.id);
  const addTask = (title, extra) =>
    db
      .prepare(
        'INSERT INTO tasks (title,due_at,owner_id,deal_id,contact_id,company_id) VALUES (@title,@due,@owner,@deal,@contact,@company)',
      )
      .run({ title, due, owner: mate.id, deal: null, contact: null, company: null, ...extra });
  addTask('На контакте в корзине', { contact: trashed });
  addTask('На чужом контакте', { contact: foreignContact });
  addTask('На своём контакте', { contact: ownContact });
  addTask('На компании в корзине', { company: trashedCompany });
  addTask('По сделке коллеги', { deal });
  // задачи без сделки видны, когда отмечены все воронки
  const allPipes = db
    .prepare('SELECT id FROM pipelines')
    .all()
    .map(p => p.id)
    .join(',');
  const day = await call(chief.cookie, 'GET', `/reports/day?pipeline_ids=${allPipes}&owner_id=${mate.id}`);
  assert.equal(day.status, 200, JSON.stringify(day.body));
  assert.equal(day.body.owner.id, mate.id, 'день сотрудника отдела');
  const item = title => day.body.overdue.items.find(i => i.title === title);
  // задача на записи из корзины никем не правится (404) и в списке задач скрыта — в «Моём дне» её нет, вместе с номером
  // и именем записи (раньше была без номера и имени)
  assert.equal(item('На контакте в корзине'), undefined);
  assert.deepEqual([item('На чужом контакте').contact_id, item('На чужом контакте').contact_name], [null, null]);
  assert.deepEqual(
    [item('На своём контакте').contact_id, item('На своём контакте').contact_name],
    [ownContact, 'Контакт руководителя'],
  );
  assert.equal(item('На компании в корзине'), undefined);
  assert.equal(item('По сделке коллеги').deal_id, deal);
  // день сотрудника другого отдела не открывается — свой день
  const foreign = await call(chief.cookie, 'GET', `/reports/day?pipeline_ids=${pipeR.id}&owner_id=${stranger.id}`);
  assert.equal(foreign.status, 200);
  assert.equal(foreign.body.owner.id, chief.id);
  // администратор: задачи на контакте в корзине тоже нет
  const admin = await call(owner, 'GET', `/reports/day?pipeline_ids=${allPipes}&owner_id=${mate.id}`);
  assert.equal(
    admin.body.overdue.items.find(i => i.title === 'На контакте в корзине'),
    undefined,
  );
  assert.ok(admin.body.overdue.items.find(i => i.title === 'По сделке коллеги'));
});

test('журнал: руководитель — действия отдела только по видимым записям; назначенные воронки — только их записи; без see.notes — 403', async () => {
  // метка без цифр: у ролей отчётов нет see.contact_details, слово с цифрой выбрасывается из поиска,
  // длинное число скрывается в тексте как телефон
  const mark = 'Журнал-шесть-метка';
  const mateDeal = t.newDeal('Журнальная коллеги', pipeA.active, mate.id),
    strangerDeal = t.newDeal('Журнальная чужого отдела', pipeA.active, stranger.id),
    otherPipeDeal = t.newDeal('Журнальная воронки Б', pipeB.active, mate.id);
  const seenContact = newContact('Журнальный свой', chief.id),
    hiddenContact = newContact('Журнальный чужой', stranger.id);
  const act = (deal, user, text) =>
    db.prepare('INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,?)').run(deal, user, `${mark} ${text}`);
  const entityAct = (contact, user, text) =>
    db
      .prepare("INSERT INTO entity_activity (entity_type,entity_id,user_id,event) VALUES ('contact',?,?,?)")
      .run(contact, user, `${mark} ${text}`);
  act(mateDeal, mate.id, 'коллега по своей сделке');
  act(strangerDeal, mate.id, 'коллега по сделке чужого отдела');
  act(mateDeal, stranger.id, 'чужой по сделке коллеги');
  act(otherPipeDeal, mate.id, 'коллега в воронке Б');
  entityAct(seenContact, mate.id, 'коллега по видимому контакту');
  entityAct(hiddenContact, mate.id, 'коллега по невидимому контакту');
  const events = async (cookie, extra = '') => {
    const r = await call(cookie, 'GET', `/reports/journal?q=${encodeURIComponent(mark)}&limit=500${extra}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.map(i => i.event.replace(mark + ' ', '')).sort();
  };
  assert.equal((await events(owner)).length, 6, 'администратор видит все');
  assert.deepEqual(await events(chief.cookie), [
    'коллега в воронке Б',
    'коллега по видимому контакту',
    'коллега по своей сделке',
  ]);
  // чужой сотрудник в отборе отброшен
  assert.deepEqual(await events(chief.cookie, `&user_ids=${stranger.id}`), await events(chief.cookie));
  // сводка: только сотрудники отдела
  const summary = await call(chief.cookie, 'GET', `/reports/journal/summary?from=${mskDay(-1)}&to=${mskDay(1)}`);
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  const names = summary.body.users.map(u => u.user_id);
  assert.ok(names.includes(mate.id) && !names.includes(stranger.id), JSON.stringify(names));
  // назначенные воронки: только записи сделок воронки А (любых сотрудников); контакт без видимой сделки — нет
  assert.deepEqual(await events(pipedR.cookie), [
    'коллега по своей сделке',
    'коллега по сделке чужого отдела',
    'чужой по сделке коллеги',
  ]);
  // без see.notes — 403
  const noNotesRole = await newRole({
    name: 'Журнал без примечаний',
    deal_scope: 'all',
    rights: ['reports.journal'],
  });
  const reader = await newUser(noNotesRole.id);
  const cookie = await login(reader.email);
  for (const path of ['/reports/journal', '/reports/journal/summary']) {
    const r = await call(cookie, 'GET', path);
    assert.deepEqual([r.status, r.body], [403, { error: 'Нет прав на это действие' }], path);
  }
});

test('отчёты: чужая воронка в pipeline_ids — 400 «Выберите воронку»', async () => {
  const bad = { status: 400, body: { error: 'Выберите воронку' } };
  for (const path of [
    `/reports?pipeline_ids=${pipeA.id},${pipeB.id}&${period}&tab=rop`,
    `/reports/compare?pipeline_ids=${pipeB.id}&${period}`,
    `/reports/day?pipeline_ids=${pipeB.id}`,
  ]) {
    const r = await call(pipedR.cookie, 'GET', path);
    assert.deepEqual({ status: r.status, body: r.body }, bad, path);
    const missing = await call(pipedR.cookie, 'GET', path.replace(String(pipeB.id), '99999999'));
    assert.deepEqual({ status: missing.status, body: missing.body }, bad, 'как несуществующая: ' + path);
  }
  assert.equal((await call(pipedR.cookie, 'GET', `/reports?pipeline_ids=${pipeA.id}&${period}&tab=rop`)).status, 200);
  // настройки отчёта чужой воронки (этапы и их роли) — как несуществующей
  const settings = await call(pipedR.cookie, 'GET', `/reports/settings?pipeline_id=${pipeB.id}`);
  const none = await call(pipedR.cookie, 'GET', '/reports/settings?pipeline_id=99999999');
  assert.deepEqual([settings.status, settings.body], [none.status, none.body]);
  assert.equal(settings.status, 404);
  assert.equal((await call(pipedR.cookie, 'GET', `/reports/settings?pipeline_id=${pipeA.id}`)).status, 200);
});

test('Мой день без see.notes: изменения за сутки и сделки без задач пусты', async () => {
  const withNotes = await newRole({ name: 'День с примечаниями', rights: ['reports.day', 'see.notes'] });
  const withoutNotes = await newRole({ name: 'День без примечаний', rights: ['reports.day'] });
  const dayOf = async role => {
    const user = await newUser(role.id);
    const deal = t.newDeal('Сделка дня ' + role.name, pipeR.active, user.id);
    db.prepare("INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,'Коллега сдвинул этап')").run(deal, mate.id);
    const cookie = await login(user.email);
    const day = await call(cookie, 'GET', `/reports/day?pipeline_ids=${pipeR.id}`);
    assert.equal(day.status, 200, JSON.stringify(day.body));
    const drill = await call(cookie, 'GET', `/reports/day?pipeline_ids=${pipeR.id}&drill=day.${user.id}.changes`);
    return { day: day.body, drill: drill.body };
  };
  const seen = await dayOf(withNotes);
  assert.equal(seen.day.changes.total, 1);
  assert.equal(seen.day.no_task.total, 1);
  assert.equal(seen.drill.deals.length, 1);
  const hidden = await dayOf(withoutNotes);
  assert.equal(hidden.day.changes.total, 0);
  assert.deepEqual(hidden.day.changes.items, []);
  assert.equal(hidden.day.no_task.total, 0);
  assert.deepEqual(hidden.day.no_task.items, []);
  assert.deepEqual(hidden.drill.deals, []);
});

// --- скрытые поля (present) ---

const KANAR_PHONE = '+7 999 000-77-33',
  KANAR_MAIL = 'kanareyka@example.test';
const pipeP = await t.newPipeline('Воронка скрытых полей');
const tgField = (
  await call(owner, 'POST', '/custom-fields', { entity_type: 'contact', name: 'Telegram', field_type: 'text' })
).body.id;
const cityField = (
  await call(owner, 'POST', '/custom-fields', { entity_type: 'contact', name: 'Город', field_type: 'text' })
).body.id;
const waField = (
  await call(owner, 'POST', '/custom-fields', { entity_type: 'company', name: 'WhatsApp', field_type: 'text' })
).body.id;
const DATA_RIGHTS = [
  'section.base',
  'deals.create',
  'deals.edit',
  'contacts.create',
  'contacts.edit',
  'tasks.create',
  'tasks.edit',
  'notes.create',
];
// запись с телефонами и почтами везде: компания, контакт, сделка, примечание, переписка, история, задача
const kanarSetup = () => {
  const company = Number(
    db
      .prepare("INSERT INTO companies (name,phone,email,notes) VALUES ('ООО Канарейка',?,?,?)")
      .run(KANAR_PHONE, KANAR_MAIL, 'Бухгалтерия ' + KANAR_PHONE).lastInsertRowid,
  );
  const contact = Number(
    db
      .prepare(
        "INSERT INTO contacts (name,first_name,last_name,company_id,phone,work_phone,email,notes) VALUES ('Анна Канарейка','Анна','Канарейка',?,?,?,?,?)",
      )
      .run(company, KANAR_PHONE, '+7 999 000-11-22', KANAR_MAIL, 'Почта ' + KANAR_MAIL).lastInsertRowid,
  );
  db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(
    tgField,
    contact,
    '@kanareyka_tg',
  );
  db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(
    cityField,
    contact,
    'Москва',
  );
  db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(
    waField,
    company,
    '+7 999 000-55-66',
  );
  const deal = t.newDeal('Сделка Канарейки', pipeP.active, mate.id);
  db.prepare('UPDATE deals SET contact_id=?,company_id=? WHERE id=?').run(contact, company, deal);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(deal, contact);
  db.prepare('INSERT INTO notes (deal_id,user_id,body) VALUES (?,?,?)').run(deal, mate.id, 'Звонил ' + KANAR_PHONE);
  db.prepare(
    "INSERT INTO deal_communications (deal_id,user_id,kind,direction,subject,body) VALUES (?,?,'email','outgoing',?,?)",
  ).run(deal, mate.id, 'Письмо ' + KANAR_MAIL, 'Перезвоните ' + KANAR_PHONE);
  db.prepare('INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,?)').run(
    deal,
    mate.id,
    'Телефон ' + KANAR_PHONE,
  );
  for (const [type, id] of [
    ['contact', contact],
    ['company', company],
  ]) {
    db.prepare('INSERT INTO entity_activity (entity_type,entity_id,user_id,event) VALUES (?,?,?,?)').run(
      type,
      id,
      mate.id,
      'Поле «Почта»: — → ' + KANAR_MAIL,
    );
    db.prepare('INSERT INTO entity_notes (entity_type,entity_id,user_id,body) VALUES (?,?,?,?)').run(
      type,
      id,
      mate.id,
      'Заметка ' + KANAR_PHONE,
    );
    // правка своего поля-мессенджера пишет в историю значение (custom-fields.js): ник маской не ловится
    db.prepare('INSERT INTO entity_activity (entity_type,entity_id,user_id,event) VALUES (?,?,?,?)').run(
      type,
      id,
      mate.id,
      `Поле «${type === 'contact' ? 'Telegram' : 'WhatsApp'}»: — → @kanareyka_tg`,
    );
  }
  // контакт без имени: быстрая сделка и принятие заявки называют его телефоном (deals.js, inbox.js)
  const phoneNamed = Number(
    db
      .prepare('INSERT INTO contacts (name,first_name,last_name,phone) VALUES (?,?,?,?)')
      .run(PHONE_NAME, PHONE_NAME, '', PHONE_NAME).lastInsertRowid,
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(deal, phoneNamed);
  return { company, contact, deal, phoneNamed };
};
const PHONE_NAME = '+7 999 000-88-99';
const LEAKS = ['000-77-33', '0007733', 'kanareyka@', 'kanareyka_tg', '000-11-22', '000-55-66', '000-88-99'];
const leaksIn = body => LEAKS.filter(needle => JSON.stringify(body).includes(needle));

test('роль без контактных данных: карточки сделки, контакта, компании, списки и задачи без телефонов и почт', async () => {
  const { company, contact, deal, phoneNamed } = kanarSetup();
  const role = await newRole({
    name: 'Без контактных данных',
    deal_scope: 'all',
    rights: [...DATA_RIGHTS, 'see.notes', 'see.files'],
  });
  const user = await newUser(role.id);
  const cookie = await login(user.email);
  db.prepare(
    "INSERT INTO tasks (title,deal_id,contact_id,owner_id,due_at) VALUES (?,?,?,?,'2099-01-01T10:00:00Z')",
  ).run('Позвонить ' + KANAR_PHONE, deal, contact, user.id);
  db.prepare("INSERT INTO tasks (title,contact_id,owner_id,due_at) VALUES ('Уточнить',?,?,'2099-01-01T10:00:00Z')").run(
    phoneNamed,
    user.id,
  );
  const paths = [
    `/contacts/${phoneNamed}`,
    `/deals/${deal}`,
    `/deals?pipeline_id=${pipeP.id}`,
    `/deals/board?pipeline_id=${pipeP.id}`,
    `/deals/${deal}/activity`,
    `/deals/${deal}/related`,
    `/contacts/${contact}`,
    `/contacts/${contact}/activity`,
    `/contacts?ids=${contact}`,
    `/companies/${company}`,
    `/companies/${company}/activity`,
    `/companies?ids=${company}`,
    '/entity-list?kind=all&page=1&page_size=100',
    '/entity-list?kind=contact&page=1&page_size=100',
    '/entity-list?kind=company&page=1&page_size=100',
    '/tasks',
  ];
  // контроль: администратор видит всё это
  const adminSeen = new Set();
  for (const path of paths) {
    const r = await call(owner, 'GET', path);
    assert.equal(r.status, 200, path);
    for (const needle of leaksIn(r.body)) adminSeen.add(needle);
  }
  assert.deepEqual(
    [...adminSeen].sort(),
    LEAKS.filter(needle => needle !== '0007733').sort(),
    'администратор видит телефоны, почты и мессенджеры',
  );
  for (const path of paths) {
    const r = await call(cookie, 'GET', path);
    assert.equal(r.status, 200, path);
    assert.deepEqual(leaksIn(r.body), [], path);
  }
  // ключи на месте, значения пусты; видимое — видно
  const card = (await call(cookie, 'GET', `/deals/${deal}`)).body;
  assert.deepEqual([card.company_phone, card.company_email], ['', '']);
  assert.equal(card.contacts[0].name, 'Анна Канарейка');
  assert.deepEqual([card.contacts[0].phone, card.contacts[0].email], ['', '']);
  assert.equal(card.notes[0].body, 'Звонил скрыто');
  assert.equal(card.communications[0].body, 'Перезвоните скрыто');
  assert.equal(card.activity[0].event, 'Телефон скрыто');
  const person = (await call(cookie, 'GET', `/contacts/${contact}`)).body;
  assert.deepEqual([person.phone, person.work_phone, person.email], ['', '', '']);
  assert.deepEqual(
    person.custom_fields.filter(f => [tgField, cityField].includes(f.id)).map(f => f.value),
    ['', 'Москва'],
  );
  const listed = (await call(cookie, 'GET', '/entity-list?kind=contact&page=1&page_size=100')).body.items.find(
    r => r.id === contact,
  );
  assert.ok(!(String(tgField) in JSON.parse(listed.custom_values)));
  assert.equal(JSON.parse(listed.custom_values)[cityField], 'Москва');
  const task = (await call(cookie, 'GET', '/tasks')).body.find(r => r.deal_id === deal);
  assert.deepEqual([task.title, task.contact_phone], ['Позвонить скрыто', '']);
  // имя-телефон — «скрыто» в карточке, строке списка и задаче; обычные имена как есть
  assert.deepEqual(
    card.contacts.map(c => c.name),
    ['Анна Канарейка', 'скрыто'],
  );
  const row = (await call(cookie, 'GET', `/deals?pipeline_id=${pipeP.id}`)).body.find(d => d.id === deal);
  assert.equal(row.contact_name, 'Анна Канарейка');
  assert.equal(row.contact_names, 'Анна Канарейка скрыто');
  const named = (await call(cookie, 'GET', '/tasks')).body.find(r => r.contact_id === phoneNamed);
  assert.equal(named.contact_name, 'скрыто');
  // своё поле-мессенджер, записанное через API v4: в истории «Поле «Telegram» через API («ключ»): — → значение»
  const key = await call(owner, 'POST', '/integrations/keys', { name: 'Скрипт', scopes: ['fields:write'] });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  const v4 = await fetch(`${t.base}/v4/contacts/${contact}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.body.token}` },
    body: JSON.stringify({ custom_fields_values: [{ field_id: tgField, values: [{ value: '@kanareyka_tg_v4' }] }] }),
  });
  assert.equal(v4.status, 200, await v4.text());
  const adminHistory = await call(owner, 'GET', `/contacts/${contact}/activity`);
  assert.ok(JSON.stringify(adminHistory.body).includes('kanareyka_tg_v4'), 'контроль: значение в истории есть');
  const roleHistory = await call(cookie, 'GET', `/contacts/${contact}/activity`);
  assert.deepEqual(leaksIn(roleHistory.body), []);
  assert.ok(roleHistory.body.some(a => a.event === 'Поле «Telegram» изменено через API («Скрипт»)'));
  // история поля-мессенджера — без значения
  for (const path of [`/contacts/${contact}/activity`, `/companies/${company}/activity`]) {
    const events = (await call(cookie, 'GET', path)).body.map(a => a.event);
    assert.ok(
      events.some(e => /^Поле «(Telegram|WhatsApp)» изменено$/.test(e)),
      path + ': ' + events.join(' | '),
    );
  }
});

test('без see.notes и see.files: примечания, переписка, история, поле «Примечание» и вложения пусты', async () => {
  const { company, contact, deal } = kanarSetup();
  db.prepare(
    "INSERT INTO attachments (entity_type,entity_id,filename,mime_type,byte_size,stored_name) VALUES ('deal',?,'договор.pdf','application/pdf',1,?)",
  ).run(deal, `t7-${deal}.pdf`);
  const role = await newRole({
    name: 'Без примечаний и файлов',
    deal_scope: 'all',
    rights: [...DATA_RIGHTS, 'see.contact_details'],
  });
  const cookie = await login((await newUser(role.id)).email);
  const card = (await call(cookie, 'GET', `/deals/${deal}`)).body;
  assert.deepEqual(
    [card.notes, card.communications, card.activity, card.activity_total, card.attachments],
    [[], [], [], 0, []],
  );
  assert.equal(card.company_phone, KANAR_PHONE, 'контактные данные видны');
  const history = await call(cookie, 'GET', `/deals/${deal}/activity`);
  assert.deepEqual(history.body, []);
  for (const [path, kind] of [
    [`/contacts/${contact}`, 'contact'],
    [`/companies/${company}`, 'company'],
  ]) {
    const r = (await call(cookie, 'GET', path)).body;
    assert.deepEqual([r.notes, r.activity, r.activity_total, r.timeline_notes], ['', [], 0, []], kind);
    assert.deepEqual((await call(cookie, 'GET', `${path}/activity`)).body, [], kind);
  }
  const row = (await call(cookie, 'GET', `/deals?pipeline_id=${pipeP.id}`)).body.find(d => d.id === deal);
  assert.deepEqual([row.last_communication_kind, row.last_communication_text], [null, '']);
});

test('PATCH без права видеть не стирает: пустой телефон в теле — телефон в базе прежний; новый телефон в теле — тоже прежний', async () => {
  const { company, contact, phoneNamed } = kanarSetup();
  const role = await newRole({ name: 'Правка без контактов', deal_scope: 'all', rights: DATA_RIGHTS });
  const cookie = await login((await newUser(role.id)).email);
  const stored = () =>
    db.prepare('SELECT name,phone,work_phone,email,notes,position FROM contacts WHERE id=?').get(contact);
  const before = stored();
  // форма карточки шлёт все поля, у роли они пустые
  let r = await call(cookie, 'PATCH', `/contacts/${contact}`, {
    first_name: 'Анна',
    last_name: 'Канарейкина',
    phone: '',
    work_phone: '',
    email: '',
    notes: '',
    position: 'Директор',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(stored(), { ...before, name: 'Анна Канарейкина', position: 'Директор' });
  r = await call(cookie, 'PATCH', `/contacts/${contact}`, { phone: '+7 111 222-33-44', email: 'new@example.test' });
  assert.equal(r.status, 200);
  assert.deepEqual([stored().phone, stored().email], [before.phone, before.email]);
  // компания
  const storedCo = () => db.prepare('SELECT name,phone,email,notes FROM companies WHERE id=?').get(company);
  const co = storedCo();
  r = await call(cookie, 'PATCH', `/companies/${company}`, { name: 'ООО Канарейка+', phone: '', email: '', notes: '' });
  assert.equal(r.status, 200);
  assert.deepEqual(storedCo(), { ...co, name: 'ООО Канарейка+' });
  // своё поле-мессенджер: значение не меняется, ответ его не выдаёт; обычное поле меняется
  r = await call(cookie, 'PUT', `/custom-fields/${tgField}/values/${contact}`, { value: '' });
  assert.equal(r.status, 200);
  assert.equal(r.body.value, '');
  const tg = () =>
    db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').get(tgField, contact).value;
  assert.equal(tg(), '@kanareyka_tg');
  r = await call(cookie, 'PUT', `/custom-fields/${cityField}/values/${contact}`, { value: 'Тула' });
  assert.equal(r.status, 200);
  assert.equal(
    db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').get(cityField, contact).value,
    'Тула',
  );
  // своё поле-мессенджер нового контакта: создание принимается — первое значение пишется, ответ без значения;
  // повторная правка заполненного поля пропускается
  const fresh = await call(cookie, 'POST', '/contacts', { name: 'Новый контакт' });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  const freshTg = () =>
    db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').get(tgField, fresh.body.id)
      ?.value;
  r = await call(cookie, 'PUT', `/custom-fields/${tgField}/values/${fresh.body.id}`, { value: '@new_tg' });
  assert.deepEqual([r.status, r.body.value, freshTg()], [200, '', '@new_tg']);
  r = await call(cookie, 'PUT', `/custom-fields/${tgField}/values/${fresh.body.id}`, { value: '@other_tg' });
  assert.deepEqual([r.status, r.body.value, freshTg()], [200, '', '@new_tg']);
  // имя-телефон роль получила как «скрыто»: форма вернула его — в базе прежнее имя, остальная правка прошла
  const storedNamed = () =>
    db.prepare('SELECT name,first_name,last_name,position FROM contacts WHERE id=?').get(phoneNamed);
  r = await call(cookie, 'PATCH', `/contacts/${phoneNamed}`, {
    first_name: 'скрыто',
    last_name: '',
    position: 'Бухгалтер',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(storedNamed(), { name: PHONE_NAME, first_name: PHONE_NAME, last_name: '', position: 'Бухгалтер' });
  r = await call(cookie, 'PATCH', `/contacts/${phoneNamed}`, { name: 'скрыто' });
  assert.equal(r.status, 200);
  assert.equal(storedNamed().name, PHONE_NAME);
  // новое имя записывается
  r = await call(cookie, 'PATCH', `/contacts/${phoneNamed}`, { first_name: 'Ольга', last_name: '' });
  assert.equal(r.status, 200);
  assert.equal(storedNamed().name, 'Ольга');
  // администратор правит как раньше
  r = await call(owner, 'PATCH', `/contacts/${contact}`, { phone: '+7 111 222-33-44' });
  assert.equal(r.status, 200);
  assert.equal(stored().phone, '+7 111 222-33-44');
});

// --- скрытые поля в поиске, выгрузке, «Входящих», дублях, файлах, журнале и «Моём дне» ---

const noDetailsUser = async (name, rights, extra = {}) => {
  const role = await newRole({ name, deal_scope: 'all', rights, ...extra });
  const user = await newUser(role.id);
  return { ...user, cookie: await login(user.email) };
};
const NOTHING_FOUND = { deals: [], contacts: [], companies: [] };
const searchIds = body => ({
  deals: body.deals.map(d => d.id),
  contacts: body.contacts.map(c => c.id),
  companies: body.companies.map(c => c.id),
});

test('поиск по телефону и почте ничего не находит; по имени находит, телефон в выдаче пуст', async () => {
  const { company, contact, deal } = kanarSetup();
  const user = await noDetailsUser('Поиск без контактов', [...DATA_RIGHTS, 'see.notes']);
  db.prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES (?,?,?,'2099-01-01T10:00:00Z')").run(
    'Позвонить ' + KANAR_PHONE,
    deal,
    user.id,
  );
  const search = async (cookie, q) => {
    const r = await call(cookie, 'GET', `/search?q=${encodeURIComponent(q)}&limit=50`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  for (const q of [KANAR_PHONE, '79990007733', KANAR_MAIL, 'kanareyka@example.test Канарейка']) {
    const admin = searchIds(await search(owner, q));
    assert.ok(admin.contacts.includes(contact), 'контроль: администратор находит по ' + q);
    if (q.includes('Канарейка')) continue;
    const found = await search(user.cookie, q);
    assert.deepEqual(searchIds(found), NOTHING_FOUND, q);
    assert.deepEqual(found.totals, { deals: 0, contacts: 0, companies: 0 }, q);
  }
  // часть номера: «7733», «т7733» у роли ничего не находят, в смешанном запросе цифры ничего не меняют —
  // выдача та же, что по одному имени (номер не подтверждается); у администратора «7733» находит контакт по телефону
  for (const q of ['7733', 'Канарейка 7733'])
    assert.ok(searchIds(await search(owner, q)).contacts.includes(contact), 'контроль: администратор — ' + q);
  for (const q of ['7733', 'т7733', '000-77', '(999)']) {
    const found = await search(user.cookie, q);
    assert.deepEqual(searchIds(found), NOTHING_FOUND, q);
  }
  const byName = searchIds(await search(user.cookie, 'Канарейка'));
  for (const q of ['Канарейка 7733', 'Канарейка 0000', 'Канарейка т7733']) {
    const found = await search(user.cookie, q);
    assert.deepEqual(searchIds(found), byName, q);
    assert.deepEqual(leaksIn(found), [], q);
    assert.ok(
      found.deals.every(d => !d.match_contact || !/\d{4}/.test(d.match_contact)),
      'match_contact без цифр номера',
    );
  }
  // почта вместе с именем: почта выброшена, имя ищется
  const mixed = await search(user.cookie, 'kanareyka@example.test Канарейка');
  assert.ok(searchIds(mixed).contacts.includes(contact));
  // по имени находит: телефон и почта в выдаче пусты, ключи на месте
  const named = await search(user.cookie, 'Канарейка');
  assert.deepEqual(leaksIn(named), []);
  const person = named.contacts.find(c => c.id === contact);
  assert.deepEqual([person.name, person.phone, person.email], ['Анна Канарейка', '', '']);
  const firm = named.companies.find(c => c.id === company);
  assert.deepEqual([firm.phone, firm.email], ['', '']);
  assert.ok(named.deals.some(d => d.id === deal));
  // строка «Поиск и фильтр» списков: по телефону и почте у роли пусто, у администратора — находится
  const lists = q => [
    [`/deals?pipeline_id=${pipeP.id}&q=${encodeURIComponent(q)}`, body => body.map(d => d.id), deal],
    [
      `/entity-list?kind=all&page=1&page_size=100&q=${encodeURIComponent(q)}`,
      body => body.items.map(r => r.id),
      contact,
    ],
    [`/tasks?q=${encodeURIComponent(q)}`, body => body.map(r => r.deal_id), deal],
  ];
  for (const q of [KANAR_PHONE, KANAR_MAIL])
    for (const [path, ids, wanted] of lists(q)) {
      if (!(path.startsWith('/tasks') && q === KANAR_MAIL)) {
        const admin = await call(owner, 'GET', path);
        assert.ok(ids(admin.body).includes(wanted), 'контроль: ' + path);
      }
      const r = await call(user.cookie, 'GET', path);
      assert.equal(r.status, 200, path);
      assert.deepEqual(ids(r.body), [], path);
    }
  // номер сделки ищется и у роли без контактных данных: шестизначный номер — не телефон
  db.prepare('INSERT INTO deals (id,name,stage_id,owner_id) VALUES (654321,?,?,?)').run(
    'Сделка с длинным номером',
    pipeP.active,
    mate.id,
  );
  const byNumber = await call(user.cookie, 'GET', `/deals?pipeline_id=${pipeP.id}&q=654321`);
  assert.deepEqual(
    byNumber.body.map(d => d.id),
    [654321],
  );
});

test('выгрузка CSV сделок и контактов: столбцы телефонов и почт пустые, заголовки те же', async () => {
  const { contact, phoneNamed } = kanarSetup();
  const user = await noDetailsUser('Выгрузка без контактов', [
    ...DATA_RIGHTS,
    'see.notes',
    'deals.export',
    'contacts.export',
  ]);
  const phoneDeal = t.newDeal('Сделка имени-телефона', pipeP.active, mate.id);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(phoneNamed, phoneDeal);
  const csv = async (cookie, path) => {
    const r = await fetch(t.base + path, { headers: { Cookie: cookie } });
    assert.equal(r.status, 200, path);
    return r.text();
  };
  for (const path of ['/export/deals.csv', '/export/contacts.csv', '/export/companies.csv']) {
    const admin = await csv(owner, path),
      mine = await csv(user.cookie, path);
    assert.ok(leaksIn(admin).length > 0, 'контроль: у администратора телефоны есть — ' + path);
    assert.equal(mine.split('\r\n')[0], admin.split('\r\n')[0], 'заголовки те же: ' + path);
    assert.deepEqual(leaksIn(mine), [], path);
  }
  const rows = parseCsv(await csv(user.cookie, '/export/contacts.csv'));
  const header = rows[0].map(h => h.replace(/^\uFEFF/, ''));
  const row = Object.fromEntries(header.map((h, i) => [h, rows.find(r => r[0] === String(contact))[i]]));
  assert.deepEqual(
    [row.name, row.phone, row.work_phone, row.email, row.notes],
    ['Анна Канарейка', '', '', '', 'Почта скрыто'],
  );
  const deals = parseCsv(await csv(user.cookie, '/export/deals.csv'));
  const dealRow = deals.find(r => r[0] === String(phoneDeal));
  assert.equal(dealRow[deals[0].indexOf('contact_name')], 'скрыто');
});

test('Входящие: телефон и почта заявки пусты', async () => {
  const user = await noDetailsUser('Входящие без контактов', [...DATA_RIGHTS, 'section.inbox']);
  const insert = db.prepare(
    'INSERT INTO inbox_leads (pipeline_id,title,contact_name,company_name,phone,email,message) VALUES (?,?,?,?,?,?,?)',
  );
  const lead = Number(
    insert.run(
      pipeP.id,
      'Заявка Канарейки',
      'Анна',
      'ООО Канарейка',
      KANAR_PHONE,
      KANAR_MAIL,
      'Перезвоните ' + KANAR_PHONE,
    ).lastInsertRowid,
  );
  const phoneLead = Number(insert.run(pipeP.id, 'Заявка ' + PHONE_NAME, PHONE_NAME, '', '', '', '').lastInsertRowid);
  const path = `/inbox?pipeline_id=${pipeP.id}&state=all`;
  const admin = await call(owner, 'GET', path);
  assert.ok(leaksIn(admin.body).length > 0, 'контроль: у администратора телефоны есть');
  const r = await call(user.cookie, 'GET', path);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(leaksIn(r.body), []);
  const row = r.body.find(l => l.id === lead);
  assert.deepEqual([row.phone, row.email, row.message], ['', '', 'Перезвоните скрыто']);
  const named = r.body.find(l => l.id === phoneLead);
  assert.deepEqual([named.contact_name, named.title], ['скрыто', 'Заявка скрыто']);
  // поиск заявки по телефону и почте у роли ничего не находит
  for (const q of [KANAR_PHONE, KANAR_MAIL]) {
    const found = await call(owner, 'GET', `${path}&q=${encodeURIComponent(q)}`);
    assert.ok(
      found.body.some(l => l.id === lead),
      'контроль: ' + q,
    );
    const mine = await call(user.cookie, 'GET', `${path}&q=${encodeURIComponent(q)}`);
    assert.deepEqual(mine.body, [], q);
  }
  // часть номера и часть почты: телефон и почта заявки роли не ищутся
  for (const q of ['7733', 'kanareyka']) {
    const found = await call(owner, 'GET', `${path}&q=${encodeURIComponent(q)}`);
    assert.ok(
      found.body.some(l => l.id === lead),
      'контроль: ' + q,
    );
  }
  for (const q of ['7733', 'т7733', 'kanareyka']) {
    const mine = await call(user.cookie, 'GET', `${path}&q=${encodeURIComponent(q)}`);
    assert.deepEqual(mine.body, [], q);
  }
});

test('дубли: группа по совпавшему телефону не отдаётся; объединение — 403', async () => {
  const user = await noDetailsUser('Дубли без контактов', [...DATA_RIGHTS, 'contacts.delete']);
  const a = newContact('Дублецвет Первый', null, { phone: '+7 999 000-44-44' }),
    b = newContact('Дублецвет Второй', null, { phone: '8 (999) 000-44-44' });
  const insertCompany = db.prepare('INSERT INTO companies (name,phone) VALUES (?,?)');
  const c1 = Number(insertCompany.run('ООО «Дублецвет»', '+7 999 000-55-66').lastInsertRowid),
    c2 = Number(insertCompany.run('Дублецвет', '+7 999 000-55-66').lastInsertRowid);
  const groupOf = (body, id) => body.find(g => g.ids.includes(id));
  const adminContacts = await call(owner, 'GET', '/duplicates?kind=contact');
  assert.deepEqual(groupOf(adminContacts.body, a)?.ids, [a, b], 'контроль: администратор видит пару по телефону');
  const mine = await call(user.cookie, 'GET', '/duplicates?kind=contact');
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(groupOf(mine.body, a), undefined);
  assert.equal(groupOf(mine.body, b), undefined);
  assert.deepEqual(leaksIn(mine.body), []);
  // компании с одним названием — группа остаётся, без телефона и без причины «тот же телефон»
  const adminCompanies = await call(owner, 'GET', '/duplicates?kind=company');
  assert.deepEqual(groupOf(adminCompanies.body, c1).reasons.sort(), ['похожее название', 'тот же телефон']);
  const companies = await call(user.cookie, 'GET', '/duplicates?kind=company');
  const group = groupOf(companies.body, c1);
  assert.deepEqual([group.ids, group.reasons], [[c1, c2], ['похожее название']]);
  assert.deepEqual(
    group.items.map(i => i.phone),
    ['', ''],
  );
  assert.deepEqual(leaksIn(companies.body), []);
  // похожие при создании: телефон и почта не сравниваются
  const similar = '/duplicates/similar?kind=contact&phone=' + encodeURIComponent('+7 999 000-44-44');
  assert.deepEqual(
    (await call(owner, 'GET', similar)).body.map(x => x.id).sort((x, y) => x - y),
    [a, b],
  );
  assert.deepEqual((await call(user.cookie, 'GET', similar)).body, []);
  const similarByName = await call(user.cookie, 'GET', '/duplicates/similar?kind=company&name=Дублецвет');
  assert.deepEqual(
    similarByName.body.map(x => [x.phone, x.email]),
    [
      ['', ''],
      ['', ''],
    ],
  );
  // объединение и его откат — 403
  const merge = await call(user.cookie, 'POST', '/merge', {
    kind: 'contact',
    target_id: a,
    source_ids: [b],
    values: { name: 'Дублецвет' },
  });
  assert.deepEqual([merge.status, merge.body], [403, { error: 'Нет прав на это действие' }]);
  const merged = await call(owner, 'POST', '/merge', {
    kind: 'company',
    target_id: c1,
    source_ids: [c2],
    values: { name: 'ООО «Дублецвет»', phone: '+7 999 000-55-66' },
  });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  const undo = await call(user.cookie, 'POST', `/merges/${merged.body.id}/undo`);
  assert.deepEqual([undo.status, undo.body], [403, { error: 'Нет прав на это действие' }]);
});

test('без see.files: вложения — 404, /api/files — 403', async () => {
  const user = await noDetailsUser('Без файлов', [
    ...DATA_RIGHTS,
    'see.contact_details',
    'see.notes',
    'section.files',
    'deals.export',
    'contacts.export',
  ]);
  const deal = t.newDeal('Сделка с вложением', pipeP.active, mate.id);
  const r = await fetch(`${t.base}/attachments/deal/${deal}`, {
    method: 'POST',
    headers: {
      Cookie: owner,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent('вложение.txt'),
    },
    body: Buffer.from('вложение'),
  });
  const text = await r.text();
  assert.equal(r.status, 201, text);
  const file = JSON.parse(text).id;
  // контроль: администратор скачивает; просмотр текста — 415, не 404
  assert.equal((await call(owner, 'GET', `/attachments/${file}/download`)).status, 200);
  assert.equal((await call(owner, 'GET', `/attachments/${file}/view`)).status, 415);
  const missing = await call(user.cookie, 'GET', '/attachments/99999999/download');
  for (const action of ['view', 'preview', 'download']) {
    const got = await call(user.cookie, 'GET', `/attachments/${file}/${action}`);
    assert.deepEqual([got.status, got.body], [missing.status, missing.body], action);
    assert.equal(got.status, 404, action);
  }
  for (const path of ['/files', '/file-targets?kind=deal&q=']) {
    const got = await call(user.cookie, 'GET', path);
    assert.deepEqual([got.status, got.body], [403, { error: 'Нет прав на это действие' }], path);
  }
  assert.deepEqual((await call(user.cookie, 'GET', `/deals/${deal}`)).body.attachments, []);
});

test('журнал: телефон в тексте записи — «скрыто»', async () => {
  const { contact, deal, phoneNamed } = kanarSetup();
  db.prepare("INSERT INTO entity_activity (entity_type,entity_id,user_id,event) VALUES ('contact',?,?,?)").run(
    phoneNamed,
    mate.id,
    'Журнал8 правка имени-телефона',
  );
  const user = await noDetailsUser('Журнал без контактов', [...DATA_RIGHTS, 'reports.journal', 'see.notes']);
  const path = `/reports/journal?user_ids=${mate.id}&limit=500`;
  const admin = await call(owner, 'GET', path);
  assert.equal(admin.status, 200, JSON.stringify(admin.body));
  assert.ok(leaksIn(admin.body).length >= 3, 'контроль: ' + leaksIn(admin.body));
  const r = await call(user.cookie, 'GET', path);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(leaksIn(r.body), []);
  const events = r.body.map(i => i.event);
  assert.ok(events.includes('Телефон скрыто'), events.join(' | '));
  assert.ok(events.includes('Поле «Почта»: — → скрыто'));
  assert.ok(events.includes('Поле «Telegram» изменено'));
  const renamed = r.body.find(i => i.event === 'Журнал8 правка имени-телефона');
  assert.deepEqual([renamed.entity_id, renamed.entity_name], [phoneNamed, 'скрыто']);
  assert.ok(r.body.some(i => i.entity_id === deal && i.entity_type === 'deal'));
  assert.ok(r.body.some(i => i.entity_id === contact && i.entity_name === 'Анна Канарейка'));
  // поиск журнала по телефону у роли ничего не находит
  const q = `/reports/journal?q=${encodeURIComponent(KANAR_PHONE)}&limit=500`;
  assert.ok((await call(owner, 'GET', q)).body.length > 0, 'контроль: поиск по телефону');
  assert.deepEqual((await call(user.cookie, 'GET', q)).body, []);
  // q дважды (Express 5 собирает массив) — тот же отбор телефона
  for (const tail of ['&q=', '&q[]=x']) {
    const twice = await call(user.cookie, 'GET', `${q}${tail}`);
    assert.equal(twice.status, 200, JSON.stringify(twice.body));
    assert.deepEqual(twice.body, [], tail);
  }
  const partial = `/reports/journal?q=7733&limit=500`;
  assert.ok((await call(owner, 'GET', partial)).body.length > 0, 'контроль: часть номера');
  assert.deepEqual((await call(user.cookie, 'GET', partial)).body, []);
});

test('Мой день без контактных данных: телефон в задаче, заявке и изменениях — «скрыто»', async () => {
  const { phoneNamed } = kanarSetup();
  const user = await noDetailsUser('День без контактов', ['reports.day', 'see.notes', 'section.inbox'], {
    deal_scope: 'own',
  });
  const deal = t.newDeal('Сделка дня без контактов', pipeR.active, user.id);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(phoneNamed, deal);
  db.prepare('INSERT INTO tasks (title,due_at,owner_id,deal_id,contact_id) VALUES (?,?,?,?,?)').run(
    'Позвонить ' + KANAR_PHONE,
    new Date(Date.now() - 3600000).toISOString(),
    user.id,
    deal,
    phoneNamed,
  );
  db.prepare('INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,?)').run(
    deal,
    mate.id,
    'Клиент оставил почту ' + KANAR_MAIL,
  );
  db.prepare('INSERT INTO inbox_leads (pipeline_id,title,contact_name,phone) VALUES (?,?,?,?)').run(
    pipeR.id,
    'Заявка ' + KANAR_PHONE,
    PHONE_NAME,
    KANAR_PHONE,
  );
  const path = `/reports/day?pipeline_ids=${pipeR.id}`;
  const admin = await call(owner, 'GET', `${path}&owner_id=${user.id}`);
  assert.equal(admin.status, 200, JSON.stringify(admin.body));
  assert.deepEqual(leaksIn(admin.body).sort(), ['000-77-33', '000-88-99', 'kanareyka@'], 'контроль');
  const r = await call(user.cookie, 'GET', path);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(leaksIn(r.body), []);
  const task = r.body.overdue.items.find(i => i.deal_id === deal);
  assert.deepEqual([task.title, task.contact_name], ['Позвонить скрыто', 'скрыто']);
  assert.ok(r.body.changes.items.some(c => c.event === 'Клиент оставил почту скрыто'));
  assert.ok(r.body.requests.items.some(i => i.title === 'Заявка скрыто' && i.contact_name === 'скрыто'));
});

test('файлы без контактных данных: поиск по части номера в названии записи ничего не находит', async () => {
  const { phoneNamed } = kanarSetup();
  const user = await noDetailsUser('Файлы без контактов', [...DATA_RIGHTS, 'section.files', 'see.files']);
  const r = await fetch(`${t.base}/attachments/contact/${phoneNamed}`, {
    method: 'POST',
    headers: {
      Cookie: owner,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent('скан.txt'),
    },
    body: Buffer.from('скан'),
  });
  assert.equal(r.status, 201, await r.text());
  for (const q of ['88-99', '000-88']) {
    const admin = await call(owner, 'GET', `/files?q=${encodeURIComponent(q)}&page_size=100`);
    assert.ok(
      admin.body.items.some(f => f.entity_id === phoneNamed),
      'контроль: ' + q,
    );
    const mine = await call(user.cookie, 'GET', `/files?q=${encodeURIComponent(q)}&page_size=100`);
    assert.deepEqual([mine.status, mine.body.items], [200, []], q);
    const targets = await call(user.cookie, 'GET', `/file-targets?kind=contact&q=${encodeURIComponent(q)}`);
    assert.deepEqual(targets.body, [], q);
  }
  // по имени файла находится, название записи-телефона — «скрыто»
  const byFile = await call(user.cookie, 'GET', '/files?q=скан&page_size=100');
  const row = byFile.body.items.find(f => f.entity_id === phoneNamed);
  assert.equal(row.entity_name, 'скрыто');
  assert.deepEqual(leaksIn(byFile.body), []);
});

// часть номера в любом написании — как набрано, через знаки, с буквой спереди
const PROBES = [
  '77_33',
  '77/33',
  '77:33',
  '7,7,3,3',
  '77—33',
  '77-33,',
  'т77-33',
  'т(77)33',
  'a7.733',
  '7733',
  '%7733',
  // раскладка (layoutSwap: ю→., б→,, ж→;) — любая цифра в слове
  '77ю33',
  '7б7б3б3',
  '77ж33',
  'ж007',
  'Анна 77ю33',
  '99ю90 00ю77',
];

test('части номера в любом написании у роли без контактных данных: слово не меняет выдачу ни в одном поиске', async () => {
  const { contact, phoneNamed } = kanarSetup();
  const user = await noDetailsUser('Части номера', [
    ...DATA_RIGHTS,
    'see.notes',
    'section.inbox',
    'section.files',
    'see.files',
    'reports.journal',
  ]);
  db.prepare('INSERT INTO inbox_leads (pipeline_id,title,contact_name,phone,email) VALUES (?,?,?,?,?)').run(
    pipeP.id,
    'Заявка части номера',
    'Анна',
    KANAR_PHONE,
    KANAR_MAIL,
  );
  const r = await fetch(`${t.base}/attachments/contact/${phoneNamed}`, {
    method: 'POST',
    headers: {
      Cookie: owner,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent('опись.txt'),
    },
    body: Buffer.from('опись'),
  });
  assert.equal(r.status, 201, await r.text());
  const enc = encodeURIComponent;
  // поиск → номера найденного
  const engines = [
    ['/search', 'Канарейка', q => `/search?q=${enc(q)}&limit=50`, b => JSON.stringify(searchIds(b))],
    ['/deals', 'Канарейки', q => `/deals?pipeline_id=${pipeP.id}&q=${enc(q)}`, b => b.map(d => d.id).join()],
    ['/contacts', 'Канарейка', q => `/contacts?q=${enc(q)}&limit=500`, b => b.map(c => c.id).join()],
    ['/inbox', 'Заявка', q => `/inbox?pipeline_id=${pipeP.id}&state=all&q=${enc(q)}`, b => b.map(l => l.id).join()],
    ['/files', 'опись', q => `/files?q=${enc(q)}&page_size=100`, b => b.items.map(f => f.id).join(), '88', '99'],
    ['/file-targets', 'нна', q => `/file-targets?kind=contact&q=${enc(q)}`, b => b.map(c => c.id).join(), '88', '99'],
    ['/reports/journal', 'Телефон', q => `/reports/journal?q=${enc(q)}&limit=500`, b => b.map(i => i.key).join()],
  ];
  // все расхождения разом: какой поиск и какое слово
  const bad = [];
  for (const [name, word, url, ids, a = '77', b = '33'] of engines) {
    const get = async q => {
      const res = await call(user.cookie, 'GET', url(q));
      assert.equal(res.status, 200, `${name} ${q}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const alone = ids(await get(word));
    assert.ok(alone !== '' && alone !== JSON.stringify(NOTHING_FOUND), `${name}: по слову «${word}» что-то находится`);
    for (const raw of PROBES) {
      const probe = raw.replace('77', a).replace('33', b).replace('7,7,3,3', `${a[0]},${a[1]},${b[0]},${b[1]}`);
      // слова пробы без цифр («Анна») ищутся как обычно: выдача — как без слов с цифрами
      const rest = probe
        .split(' ')
        .filter(w => !/\p{N}/u.test(w))
        .join(' ');
      const withWord = rest ? ids(await get(`${word} ${rest}`)) : alone;
      if (ids(await get(`${word} ${probe}`)) !== withWord) bad.push(`${name}: «${word} ${probe}»`);
      const only = await get(probe);
      if (leaksIn(only).length) bad.push(`${name}: «${probe}» — утечка`);
      const nothing = name === '/search' ? JSON.stringify(NOTHING_FOUND) : '';
      if (ids(only) !== (rest ? ids(await get(rest)) : nothing)) bad.push(`${name}: «${probe}» один`);
    }
  }
  assert.deepEqual(bad, []);
  // контроль: администратор находит по части номера
  const admin = q => call(owner, 'GET', q);
  assert.ok(searchIds((await admin(`/search?q=${enc('77-33,')}`)).body).contacts.includes(contact));
  assert.ok((await admin(`/file-targets?kind=contact&q=${enc('88-99')}`)).body.some(c => c.id === phoneNamed));
  // номер сделки ищется по-прежнему
  const numbered = t.newDeal('Сделка части номера', pipeP.active, mate.id);
  const byNumber = await call(user.cookie, 'GET', `/deals?pipeline_id=${pipeP.id}&q=${numbered}`);
  assert.deepEqual(
    byNumber.body.map(d => d.id),
    [numbered],
  );
});

// чек-листы задач по политике ролей: пункты видит тот, кто видит задачу (seeTask); пункты —
// часть задачи из see.notes («примечания, задачи, история»): без него их нет; без see.contact_details телефоны
// и почты в тексте пункта — «скрыто»
const CHECK_RIGHTS = ['deals.create', 'deals.edit', 'tasks.create', 'tasks.edit', 'section.base'];
const checklistTask = (title, ownerId, dealId, texts) => {
  const id = Number(
    db
      .prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES (?,?,?,'2099-01-01T10:00:00Z')")
      .run(title, dealId, ownerId).lastInsertRowid,
  );
  const insert = db.prepare('INSERT INTO task_checklist_items (task_id,text,sort_order) VALUES (?,?,?)');
  const items = texts.map((text, i) => Number(insert.run(id, text, i + 1).lastInsertRowid));
  return { id, items };
};
const checklistRows = taskId =>
  db.prepare('SELECT text,done_at FROM task_checklist_items WHERE task_id=? ORDER BY id').all(taskId);

test('чек-лист: «свои» — пункты задачи коллеги на его сделке 404, как у несуществующей задачи; своя — можно', async () => {
  const ownRole = await newRole({
    name: 'Свои для чек-листа',
    deal_scope: 'own',
    rights: [...CHECK_RIGHTS, 'see.notes'],
  });
  const solo = await staff(null, ownRole);
  const theirs = checklistTask('Задача коллеги', mate.id, dealOf('Сделка коллеги для чек-листа', mate), ['Цены']);
  const mine = checklistTask('Моя задача', solo.id, dealOf('Сделка solo для чек-листа', solo), ['Фото']);
  const before = checklistRows(theirs.id);
  const missing = await call(solo.cookie, 'GET', '/tasks/99999999/checklist');
  assert.deepEqual([missing.status, missing.body], [404, { error: 'Задача не найдена' }]);
  for (const [method, path, body] of [
    ['GET', `/tasks/${theirs.id}/checklist`],
    ['POST', `/tasks/${theirs.id}/checklist`, { text: 'Чужой пункт' }],
    ['PATCH', `/tasks/${theirs.id}/checklist/${theirs.items[0]}`, { done: true }],
    ['PATCH', `/tasks/${theirs.id}/checklist/${theirs.items[0]}`, { text: 'Переименован' }],
    ['DELETE', `/tasks/${theirs.id}/checklist/${theirs.items[0]}`],
  ]) {
    const r = await call(solo.cookie, method, path, body);
    assert.deepEqual([r.status, r.body], [missing.status, missing.body], `${method} ${path}`);
  }
  assert.deepEqual(checklistRows(theirs.id), before, 'пункты задачи коллеги не тронуты');
  // пункт чужой задачи через номер своей — 404 пункта
  const cross = await call(solo.cookie, 'PATCH', `/tasks/${mine.id}/checklist/${theirs.items[0]}`, { done: true });
  assert.deepEqual([cross.status, cross.body], [404, { error: 'Пункт не найден' }]);
  // своя задача — читает и отмечает
  const own = await call(solo.cookie, 'GET', `/tasks/${mine.id}/checklist`);
  assert.deepEqual(
    own.body.items.map(i => i.text),
    ['Фото'],
  );
  const ticked = await call(solo.cookie, 'PATCH', `/tasks/${mine.id}/checklist/${mine.items[0]}`, { done: true });
  assert.equal(ticked.status, 200, JSON.stringify(ticked.body));
  assert.ok(ticked.body.items[0].done_at);
  // администратор видит пункты задачи коллеги
  const admin = await call(owner, 'GET', `/tasks/${theirs.id}/checklist`);
  assert.deepEqual(
    admin.body.items.map(i => i.text),
    ['Цены'],
  );
});

test('чек-лист без see.notes: пунктов нет, правка пунктов — 403 и 404, задача с пунктами — 403; администратор видит', async () => {
  const role = await newRole({ name: 'Чек-лист без примечаний', deal_scope: 'all', rights: CHECK_RIGHTS });
  const user = await newUser(role.id);
  const cookie = await login(user.email);
  const deal = dealOf('Сделка чек-листа без примечаний', mate);
  const task = checklistTask('Своя задача с пунктами', user.id, deal, ['Цены', 'Фото']);
  const before = checklistRows(task.id);
  const read = await call(cookie, 'GET', `/tasks/${task.id}/checklist`);
  assert.deepEqual([read.status, read.body], [200, { items: [] }]);
  const add = await call(cookie, 'POST', `/tasks/${task.id}/checklist`, { text: 'Новый' });
  assert.deepEqual([add.status, add.body], [403, { error: 'Нет прав на это действие' }]);
  for (const [method, body] of [['PATCH', { done: true }], ['PATCH', { text: 'Переименован' }], ['DELETE']]) {
    const r = await call(cookie, method, `/tasks/${task.id}/checklist/${task.items[0]}`, body);
    assert.deepEqual([r.status, r.body], [404, { error: 'Пункт не найден' }], method);
  }
  assert.deepEqual(checklistRows(task.id), before, 'пункты не тронуты');
  const count = () => db.prepare('SELECT COUNT(*) n FROM tasks').pluck().get();
  const tasksBefore = count();
  const created = await call(cookie, 'POST', '/tasks', { title: 'С пунктами', deal_id: deal, checklist: ['Цены'] });
  assert.deepEqual([created.status, created.body], [403, { error: 'Нет прав на это действие' }]);
  assert.equal(count(), tasksBefore, 'задачи нет');
  const plain = await call(cookie, 'POST', '/tasks', { title: 'Без пунктов', deal_id: deal });
  assert.equal(plain.status, 201, 'задача без пунктов ставится');
  // контроль: администратор видит пункты этой задачи
  const admin = await call(owner, 'GET', `/tasks/${task.id}/checklist`);
  assert.deepEqual(
    admin.body.items.map(i => i.text),
    ['Цены', 'Фото'],
  );
});

test('чек-лист без see.contact_details: телефон и почта в пункте — «скрыто»; администратор видит', async () => {
  const role = await newRole({
    name: 'Чек-лист без контактов',
    deal_scope: 'all',
    rights: [...CHECK_RIGHTS, 'see.notes'],
  });
  const user = await newUser(role.id);
  const cookie = await login(user.email);
  const task = checklistTask('Обзвон', user.id, dealOf('Сделка чек-листа без контактов', mate), [
    'Позвонить ' + KANAR_PHONE,
    'Написать на ' + KANAR_MAIL,
    'Встреча 2026-12-03 10:00',
  ]);
  const read = await call(cookie, 'GET', `/tasks/${task.id}/checklist`);
  assert.equal(read.status, 200);
  assert.deepEqual(
    read.body.items.map(i => i.text),
    ['Позвонить скрыто', 'Написать на скрыто', 'Встреча 2026-12-03 10:00'],
  );
  assert.deepEqual(leaksIn(read.body), []);
  // ответ правки — тот же чек-лист, тоже без телефона
  const ticked = await call(cookie, 'PATCH', `/tasks/${task.id}/checklist/${task.items[2]}`, { done: true });
  assert.equal(ticked.status, 200, JSON.stringify(ticked.body));
  assert.deepEqual(leaksIn(ticked.body), []);
  assert.deepEqual(checklistRows(task.id)[0].text, 'Позвонить ' + KANAR_PHONE, 'в базе текст прежний');
  const admin = await call(owner, 'GET', `/tasks/${task.id}/checklist`);
  assert.deepEqual(
    admin.body.items.map(i => i.text),
    ['Позвонить ' + KANAR_PHONE, 'Написать на ' + KANAR_MAIL, 'Встреча 2026-12-03 10:00'],
  );
});

// --- роли отдела и воронок назначаются, воронки сотрудника ---

const BY_INVITE9 = { error: 'Гостя приглашают по ссылке' };
const KIND_CHANGE9 = { error: 'Гостя нельзя перевести в сотрудники и обратно' };
const CONFLICT9 = { error: 'Это право требует видимости всех сделок и воронок' };
const DENIED9 = { error: 'Нет прав на это действие' };
const PIPES9 = { error: 'Проверьте воронки' };
const pipesOf9 = userId =>
  db.prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=? ORDER BY pipeline_id').pluck().all(userId);
const roleOf9 = userId => db.prepare('SELECT role_id FROM users WHERE id=?').pluck().get(userId);
let hire9 = 0;
const hireBody = (roleId, extra = {}) => ({
  name: `Принятый ${++hire9}`,
  email: `hire9-${hire9}@example.test`,
  password: 'member-password',
  role_id: roleId,
  ...extra,
});
const accessJournal = async () =>
  (await call(owner, 'GET', '/reports/journal?types=access&limit=200')).body.map(i => i.event);

test('назначение: «Руководитель отдела» и роль на назначенных воронках назначаются; гость — 400 (только приглашением)', async () => {
  const roles = (await call(owner, 'GET', '/roles')).body;
  const lead = roles.find(r => r.builtin === 'lead'),
    guest = roles.find(r => r.builtin === 'guest');
  const headBody = hireBody(lead.id, { group_id: groupA });
  const head = await call(owner, 'POST', '/users', headBody);
  assert.equal(head.status, 201, JSON.stringify(head.body));
  assert.equal(roleOf9(head.body.id), lead.id);
  const headMe = await call(await login(headBody.email), 'GET', '/me');
  assert.equal(headMe.body.deal_scope, 'group');
  assert.equal(headMe.body.pipeline_scope, 'all');

  const pipedRole = await newRole({
    name: 'Воронки для назначения',
    deal_scope: 'all',
    pipeline_scope: 'assigned',
    rights: ['deals.create'],
  });
  const body = hireBody(pipedRole.id, { pipeline_ids: [pipeA.id, pipeA.id] });
  const piped = await call(owner, 'POST', '/users', body);
  assert.equal(piped.status, 201, JSON.stringify(piped.body));
  assert.deepEqual(pipesOf9(piped.body.id), [pipeA.id], 'повтор не важен');
  const listed = (await call(owner, 'GET', '/users')).body.find(u => u.id === piped.body.id);
  assert.deepEqual(listed.pipeline_ids, [pipeA.id]);
  const pipedCookie = await login(body.email);
  const me = await call(pipedCookie, 'GET', '/me');
  assert.deepEqual([me.body.deal_scope, me.body.pipeline_scope, me.body.pipeline_ids], ['all', 'assigned', [pipeA.id]]);
  assert.deepEqual(
    (await call(pipedCookie, 'GET', '/pipelines')).body.map(p => p.id),
    [pipeA.id],
  );
  // список сотрудников без settings.users — без воронок
  assert.ok(!Object.hasOwn((await call(pipedCookie, 'GET', '/users')).body[0], 'pipeline_ids'));

  // смена роли и воронок правкой; журнал — «воронки: + Б, − А»
  const moved = await call(owner, 'PATCH', `/users/${piped.body.id}`, { pipeline_ids: [pipeB.id] });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(pipesOf9(piped.body.id), [pipeB.id]);
  assert.ok(
    (await accessJournal()).some(e => e === `${body.name}: воронки: + Воронка Б, − Воронка А`),
    'запись журнала о воронках',
  );
  const toLead = await call(owner, 'PATCH', `/users/${piped.body.id}`, { role_id: lead.id, group_id: groupA });
  assert.equal(toLead.status, 200, JSON.stringify(toLead.body));
  assert.equal(roleOf9(piped.body.id), lead.id);

  // гость — только приглашением
  const asGuest = await call(owner, 'POST', '/users', hireBody(guest.id));
  assert.deepEqual([asGuest.status, asGuest.body], [400, BY_INVITE9]);
  const toGuest = await call(owner, 'PATCH', `/users/${piped.body.id}`, { role_id: guest.id });
  assert.deepEqual([toGuest.status, toGuest.body], [400, KIND_CHANGE9]);
  assert.equal(roleOf9(piped.body.id), lead.id);

  // роль с несовместимым сочетанием (её нельзя сохранить через API — заведена прямо в базе) не назначается
  const broken = Number(
    db
      .prepare(
        "INSERT INTO roles (name,kind,rights_json,deal_scope,pipeline_scope,updated_at) VALUES ('Сломанная','staff','[\"settings.pipelines\"]','all','assigned',1)",
      )
      .run().lastInsertRowid,
  );
  const asBroken = await call(owner, 'POST', '/users', hireBody(broken));
  assert.deepEqual([asBroken.status, asBroken.body], [400, CONFLICT9]);
});

test('воронки сотрудника: кадровик на назначенных воронках выдаёт только свои — иначе 403; несуществующая — 400', async () => {
  const hrRole = await newRole({
    name: 'Кадровик воронок',
    deal_scope: 'all',
    pipeline_scope: 'assigned',
    rights: ['settings.users', 'deals.create'],
  });
  const hrBody = hireBody(hrRole.id, { pipeline_ids: [pipeA.id] });
  assert.equal((await call(owner, 'POST', '/users', hrBody)).status, 201);
  const hr = await login(hrBody.email);
  const target = await newRole({
    name: 'Сотрудник воронок',
    deal_scope: 'all',
    pipeline_scope: 'assigned',
    rights: ['deals.create'],
  });

  const ownPipe = await call(hr, 'POST', '/users', hireBody(target.id, { pipeline_ids: [pipeA.id] }));
  assert.equal(ownPipe.status, 201, JSON.stringify(ownPipe.body));
  assert.deepEqual(pipesOf9(ownPipe.body.id), [pipeA.id]);
  for (const ids of [[pipeB.id], [pipeA.id, pipeB.id], [99999999]]) {
    const r = await call(hr, 'POST', '/users', hireBody(target.id, { pipeline_ids: ids }));
    assert.deepEqual([r.status, r.body], [403, DENIED9], JSON.stringify(ids));
  }
  const foreign = await call(hr, 'PATCH', `/users/${ownPipe.body.id}`, { pipeline_ids: [pipeB.id] });
  assert.deepEqual([foreign.status, foreign.body], [403, DENIED9]);
  assert.deepEqual(pipesOf9(ownPipe.body.id), [pipeA.id], 'воронки прежние');

  // администратор: несуществующая воронка и не массив — 400
  for (const ids of [[99999999], 'все', [pipeA.id, 'x'], [0]]) {
    const r = await call(owner, 'PATCH', `/users/${ownPipe.body.id}`, { pipeline_ids: ids });
    assert.deepEqual([r.status, r.body], [400, PIPES9], JSON.stringify(ids));
  }
  assert.deepEqual(pipesOf9(ownPipe.body.id), [pipeA.id]);

  // сотрудник с воронкой вне набора кадровика — не его сотрудник: правка 403, воронки и роль прежние; в списке он
  // чужих номеров не видит
  assert.equal(
    (await call(owner, 'PATCH', `/users/${ownPipe.body.id}`, { pipeline_ids: [pipeA.id, pipeB.id] })).status,
    200,
  );
  const seen = (await call(hr, 'GET', '/users')).body.find(u => u.id === ownPipe.body.id);
  assert.deepEqual(seen.pipeline_ids, [pipeA.id]);
  // окну сотрудника — знак, что воронки есть и вне набора (номеров нет): по нему окно открывается только для чтения
  assert.equal(seen.pipelines_hidden, true);
  const mineOnly = (await call(hr, 'GET', '/users')).body.find(u => u.email === hrBody.email);
  assert.deepEqual(mineOnly.pipeline_ids, [pipeA.id]);
  assert.ok(!Object.hasOwn(mineOnly, 'pipelines_hidden'));
  assert.ok(
    !Object.hasOwn(
      (await call(owner, 'GET', '/users')).body.find(u => u.id === ownPipe.body.id),
      'pipelines_hidden',
    ),
  );
  const cleared = await call(hr, 'PATCH', `/users/${ownPipe.body.id}`, { pipeline_ids: [] });
  assert.deepEqual([cleared.status, cleared.body], [403, DENIED9]);
  assert.deepEqual(pipesOf9(ownPipe.body.id), [pipeA.id, pipeB.id], 'воронки прежние');
});

test('кадровик на назначенных воронках: сотрудник с чужой воронкой или ролью на всех воронках — не его (пароль, роль, отключение, перенос при удалении роли — 403); внутри своего набора — можно; администратор — всех', async () => {
  const hrRole = await newRole({
    name: 'Кадровик границ',
    deal_scope: 'all',
    pipeline_scope: 'assigned',
    rights: ['settings.users', 'settings.roles', 'deals.create', 'deals.edit'],
  });
  const hrBody = hireBody(hrRole.id, { pipeline_ids: [pipeA.id] });
  assert.equal((await call(owner, 'POST', '/users', hrBody)).status, 201);
  const hr = await login(hrBody.email);
  const narrow = await newRole({
    name: 'Узкая воронок',
    deal_scope: 'all',
    pipeline_scope: 'assigned',
    rights: ['deals.create'],
  });
  const wider = await newRole({
    name: 'Шире в пределах кадровика',
    deal_scope: 'all',
    pipeline_scope: 'assigned',
    rights: ['deals.create', 'deals.edit'],
  });
  const allPipes = await newRole({ name: 'Все воронки без прав', deal_scope: 'all', rights: ['deals.create'] });
  const hire = async (roleId, ids) => {
    const body = hireBody(roleId, ids ? { pipeline_ids: ids } : {});
    const r = await call(owner, 'POST', '/users', body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { ...r.body, email: body.email };
  };
  const state = id => ({
    role: roleOf9(id),
    pipes: pipesOf9(id),
    disabled: db.prepare('SELECT disabled_at FROM users WHERE id=?').pluck().get(id),
    hash: db.prepare('SELECT password_hash FROM users WHERE id=?').pluck().get(id),
  });
  const actions = id => [
    ['пароль', 'POST', `/users/${id}/password`, { password: 'new-password-123' }],
    ['роль', 'PATCH', `/users/${id}`, { role_id: wider.id }],
    ['воронки', 'PATCH', `/users/${id}`, { pipeline_ids: [pipeA.id] }],
    ['отключение', 'POST', `/users/${id}/disable`],
  ];
  const outside = [
    await hire(narrow.id, [pipeB.id]),
    await hire(narrow.id, [pipeA.id, pipeB.id]),
    await hire(allPipes.id),
  ];
  for (const target of outside) {
    const before = state(target.id);
    for (const [what, method, path, body] of actions(target.id)) {
      const r = await call(hr, method, path, body);
      assert.deepEqual([r.status, r.body], [403, DENIED9], `${what}: ${target.name}`);
    }
    assert.deepEqual(state(target.id), before, 'ничего не изменилось: ' + target.name);
    // старый пароль работает: вход сотрудником не перехвачен
    assert.ok(await login(target.email));
  }
  // внутри своего набора — можно (и пустой набор тоже внутри)
  for (const target of [await hire(narrow.id, [pipeA.id]), await hire(narrow.id, [])]) {
    assert.equal((await call(hr, 'PATCH', `/users/${target.id}`, { role_id: wider.id })).status, 200, target.name);
    assert.equal(
      (await call(hr, 'POST', `/users/${target.id}/password`, { password: 'new-password-123' })).status,
      200,
    );
    assert.equal((await call(hr, 'POST', `/users/${target.id}/disable`)).status, 200);
  }
  // администратор управляет и сотрудником с чужой воронкой
  assert.equal((await call(owner, 'PATCH', `/users/${outside[0].id}`, { role_id: wider.id })).status, 200);

  // перенос при удалении роли: среди сотрудников роли есть сотрудник с чужой воронкой — 403, роли прежние
  const doomed = await newRole({
    name: 'Удаляемая воронок',
    deal_scope: 'all',
    pipeline_scope: 'assigned',
    rights: ['deals.create'],
  });
  const inside = await hire(doomed.id, [pipeA.id]),
    foreignHolder = await hire(doomed.id, [pipeB.id]);
  const denied = await call(hr, 'DELETE', `/roles/${doomed.id}?move_to=${narrow.id}`);
  assert.deepEqual([denied.status, denied.body], [403, DENIED9]);
  assert.deepEqual([roleOf9(inside.id), roleOf9(foreignHolder.id)], [doomed.id, doomed.id]);
  assert.ok(db.prepare('SELECT 1 FROM roles WHERE id=?').get(doomed.id), 'роль осталась');
  // чужой ушёл с роли — кадровик переносит своего
  assert.equal((await call(owner, 'PATCH', `/users/${foreignHolder.id}`, { role_id: narrow.id })).status, 200);
  const done = await call(hr, 'DELETE', `/roles/${doomed.id}?move_to=${narrow.id}`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(roleOf9(inside.id), narrow.id);
});

test('роль: settings.pipelines при назначенных воронках и settings.integrations при видимости отдела — 400', async () => {
  const lead = (await call(owner, 'GET', '/roles')).body.find(r => r.builtin === 'lead');
  for (const [name, body] of [
    ['воронки', { rights: ['settings.pipelines'], deal_scope: 'all', pipeline_scope: 'assigned' }],
    ['ключи', { rights: ['settings.integrations'], deal_scope: 'group', pipeline_scope: 'all' }],
    ['обслуживание', { rights: ['settings.maintenance'], deal_scope: 'own', pipeline_scope: 'all' }],
    ['ключи и воронки', { rights: ['settings.integrations'], deal_scope: 'all', pipeline_scope: 'assigned' }],
  ]) {
    const r = await call(owner, 'POST', '/roles', { name: 'Сочетание ' + name, kind: 'staff', ...body });
    assert.deepEqual([r.status, r.body], [400, CONFLICT9], name);
  }
  const copy = await call(owner, 'POST', '/roles', {
    copy_of: lead.id,
    name: 'Копия на воронках',
    pipeline_scope: 'assigned',
  });
  assert.deepEqual([copy.status, copy.body], [400, CONFLICT9]);
  // отдел с настройкой воронок — можно
  const fine = await newRole({ name: 'Отдел с воронками', deal_scope: 'group', rights: ['settings.pipelines'] });
  const patched = await call(owner, 'PATCH', `/roles/${fine.id}`, { pipeline_scope: 'assigned' });
  assert.deepEqual([patched.status, patched.body], [400, CONFLICT9]);
  const maint = await call(owner, 'PATCH', `/roles/${fine.id}`, { rights: ['settings.maintenance'] });
  assert.deepEqual([maint.status, maint.body], [400, CONFLICT9]);
  assert.equal(db.prepare('SELECT pipeline_scope FROM roles WHERE id=?').pluck().get(fine.id), 'all');
  // роль с сотрудниками становится ролью отдела и воронок: это назначение, оно разрешено
  const held = await newRole({ name: 'С сотрудником (этап 2)', rights: ['deals.create'] });
  await newUser(held.id);
  assert.equal((await call(owner, 'PATCH', `/roles/${held.id}`, { deal_scope: 'group' })).status, 200);
  assert.equal((await call(owner, 'PATCH', `/roles/${held.id}`, { pipeline_scope: 'assigned' })).status, 200);
});

test('удаление роли: кадровик с видимостью отдела не переносит сотрудников другого отдела — 403, роли прежние', async () => {
  const hrRole = await newRole({
    name: 'Кадровик отдела',
    deal_scope: 'group',
    rights: ['settings.roles', 'settings.users', 'deals.create'],
  });
  const hrBody = hireBody(hrRole.id, { group_id: groupA });
  assert.equal((await call(owner, 'POST', '/users', hrBody)).status, 201);
  const hr = await login(hrBody.email);
  const doomed = await newRole({ name: 'Удаляемая отделом', rights: ['deals.create'] });
  const spare = await newRole({ name: 'Запасная отдела', rights: ['deals.create'] });
  const ours = await newUser(doomed.id, { group_id: groupA });
  const theirs = await newUser(doomed.id, { group_id: groupB });
  const denied = await call(hr, 'DELETE', `/roles/${doomed.id}?move_to=${spare.id}`);
  assert.deepEqual([denied.status, denied.body], [403, DENIED9]);
  assert.deepEqual([roleOf9(ours.id), roleOf9(theirs.id)], [doomed.id, doomed.id]);
  assert.ok(db.prepare('SELECT 1 FROM roles WHERE id=?').get(doomed.id), 'роль осталась');
  // сотрудник другого отдела ушёл с роли — кадровик удаляет и переносит своего
  assert.equal((await call(owner, 'PATCH', `/users/${theirs.id}`, { role_id: spare.id })).status, 200);
  const done = await call(hr, 'DELETE', `/roles/${doomed.id}?move_to=${spare.id}`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(roleOf9(ours.id), spare.id);
});

// --- отмена чистой постановки задач, отключённые ответственные ---
const DENIED10 = { error: 'Нет прав на это действие' };
const tasksTitled = title => db.prepare('SELECT id FROM tasks WHERE title=? ORDER BY id').pluck().all(title);
const TASK10_RIGHTS = ['deals.create', 'deals.edit', 'tasks.create', 'see.notes'];

test('отмена массовой постановки задач без tasks.delete — отказ, задачи на месте; с правом — задачи убраны', async () => {
  const noDelete = await newRole({ name: 'Ставит задачи без удаления', deal_scope: 'all', rights: TASK10_RIGHTS });
  const withDelete = await newRole({
    name: 'Ставит и удаляет задачи',
    deal_scope: 'all',
    rights: [...TASK10_RIGHTS, 'tasks.delete'],
  });
  const user = await staff(groupA, noDelete);
  const deals = [dealOf('Отмена задач 1', mate), dealOf('Отмена задач 2', mate)];
  const created = await call(user.cookie, 'POST', '/deals/bulk', {
    ids: deals,
    action: 'task',
    title: 'Задача на отмену 10',
    owner_id: user.id,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const ids = tasksTitled('Задача на отмену 10');
  assert.equal(ids.length, 2);
  // пункты чек-листа созданной задачи уходят вместе с ней (ON DELETE CASCADE)
  db.prepare("INSERT INTO task_checklist_items (task_id,text,sort_order) VALUES (?,'Пункт задачи на отмену',1)").run(
    ids[0],
  );
  const denied = await call(user.cookie, 'POST', `/undo/${created.body.undo.token}`);
  assert.deepEqual([denied.status, denied.body], [403, DENIED10]);
  assert.deepEqual(tasksTitled('Задача на отмену 10'), ids, 'задачи на месте');
  assert.equal(checklistRows(ids[0]).length, 1);
  await setRole(user.id, withDelete.id);
  const done = await call(user.cookie, 'POST', `/undo/${created.body.undo.token}`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(tasksTitled('Задача на отмену 10'), [], 'задачи убраны');
  assert.deepEqual(checklistRows(ids[0]), [], 'пункты чек-листа убраны с задачей');
});

test('отмена постановки задач: контакт задачи ушёл из видимости — отказ, задачи на месте', async () => {
  const ownRole = await newRole({
    name: 'Свои с удалением задач',
    deal_scope: 'own',
    rights: [...TASK10_RIGHTS, 'tasks.delete'],
  });
  const user = await staff(groupA, ownRole);
  const mine = newContact('Контакт для задачи 10', user.id),
    other = newContact('Второй контакт для задачи 10', user.id);
  const created = await call(user.cookie, 'POST', '/entities/bulk-task', {
    kind: 'contact',
    ids: [mine, other],
    title: 'Задача контакту 10',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(tasksTitled('Задача контакту 10').length, 2);
  // контакт передали коллеге: задача по-прежнему моя, но её контакт мне больше не виден
  db.prepare('UPDATE contacts SET owner_id=? WHERE id=?').run(mate.id, other);
  const denied = await call(user.cookie, 'POST', `/undo/${created.body.undo.token}`);
  assert.deepEqual([denied.status, denied.body], [403, DENIED10]);
  assert.equal(tasksTitled('Задача контакту 10').length, 2, 'задачи на месте');
  // контакт вернули — отмена проходит
  db.prepare('UPDATE contacts SET owner_id=? WHERE id=?').run(user.id, other);
  const done = await call(user.cookie, 'POST', `/undo/${created.body.undo.token}`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(tasksTitled('Задача контакту 10'), []);
});

test('объединение: отключённый ответственный второй записи не становится ответственным итоговой', async () => {
  const main = newContact('Слияние 10 главная', null),
    second = newContact('Слияние 10 вторая', gone.id);
  const merge = await call(owner, 'POST', '/merge', {
    kind: 'contact',
    target_id: main,
    source_ids: [second],
    values: { name: 'Слияние 10', owner_id: gone.id },
  });
  assert.deepEqual([merge.status, merge.body], [400, { error: 'Ответственный не найден' }]);
  assert.equal(db.prepare('SELECT owner_id FROM contacts WHERE id=?').pluck().get(main), null);
  assert.equal(db.prepare('SELECT deleted_at FROM contacts WHERE id=?').pluck().get(second), null, 'не объединены');
  // отключённый уже стоит в главной записи — остаётся (включённый или прежний)
  const kept = newContact('Слияние 10 у отключённого', gone.id),
    extra = newContact('Слияние 10 третья', null);
  const keep = await call(owner, 'POST', '/merge', {
    kind: 'contact',
    target_id: kept,
    source_ids: [extra],
    values: { name: 'Слияние 10 прежний', owner_id: gone.id },
  });
  assert.equal(keep.status, 200, JSON.stringify(keep.body));
  assert.equal(db.prepare('SELECT owner_id FROM contacts WHERE id=?').pluck().get(kept), gone.id);
});

test('задача ответственному сделки: отключённый ответственный — 400, задач нет', async () => {
  const deals = [dealOf('Задача ответственному 10 а', mate), dealOf('Задача ответственному 10 б', gone)];
  const body = { ids: deals, action: 'task', title: 'Задача ответственному 10', owner_mode: 'deal' };
  const one = await call(owner, 'POST', '/deals/bulk', body);
  assert.deepEqual(
    [one.status, one.body],
    [400, { error: 'У 1 сделки ответственный отключён — выберите исполнителя' }],
  );
  const two = await call(owner, 'POST', '/deals/bulk', {
    ...body,
    ids: [...deals, dealOf('Задача ответственному 10 в', gone)],
  });
  assert.deepEqual(
    [two.status, two.body],
    [400, { error: 'У 2 сделок ответственный отключён — выберите исполнителя' }],
  );
  // руководитель отдела получает тот же ответ раньше проверки охвата
  const boss10 = await call(boss.cookie, 'POST', '/deals/bulk', body);
  assert.deepEqual(boss10.body, { error: 'У 1 сделки ответственный отключён — выберите исполнителя' });
  assert.deepEqual(tasksTitled('Задача ответственному 10'), [], 'задачи не поставлены');
  // сделки только с включёнными ответственными — задачи ставятся
  const fine = await call(owner, 'POST', '/deals/bulk', { ...body, ids: [deals[0]] });
  assert.equal(fine.status, 200, JSON.stringify(fine.body));
  assert.equal(tasksTitled('Задача ответственному 10').length, 1);
});

// API v1 и v4 ответственного не пишут вовсе: v4 — только свои поля, v1 — этап сделки и заявка во «Входящие».
// Ответственный из тела запроса пропускается — отключённого через API не поставить
test('API v4: ответственным нельзя поставить отключённого', async () => {
  const key = await call(owner, 'POST', '/integrations/keys', {
    name: 'Ключ задачи 10',
    scopes: ['fields:write', 'deals:write'],
  });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  const api = async (method, path, body) => {
    const response = await fetch(t.base + path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.body.token}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const field = await call(owner, 'POST', '/custom-fields', {
    entity_type: 'deal',
    name: 'Поле API 10',
    field_type: 'text',
  });
  assert.equal(field.status, 201, JSON.stringify(field.body));
  const deal = dealOf('Сделка API 10', mate);
  const ownerOf = () => db.prepare('SELECT owner_id FROM deals WHERE id=?').pluck().get(deal);
  const values = [{ field_id: field.body.id, values: [{ value: 'да' }] }];
  const one = await api('PATCH', `/v4/leads/${deal}`, { responsible_user_id: gone.id, custom_fields_values: values });
  assert.equal(one.status, 200, JSON.stringify(one.body));
  const batch = await api('PATCH', '/v4/leads', [
    { id: deal, responsible_user_id: gone.id, custom_fields_values: values },
  ]);
  assert.equal(batch.status, 200, JSON.stringify(batch.body));
  const only = await api('PATCH', `/v4/leads/${deal}`, { responsible_user_id: gone.id });
  assert.equal(only.status, 400, 'без своих полей запись не принимается');
  const stage = await api('PATCH', `/v1/deals/${deal}/stage`, { stage_id: pipeA.won, owner_id: gone.id });
  assert.equal(stage.status, 200, JSON.stringify(stage.body));
  assert.equal(ownerOf(), mate.id, 'ответственный прежний');
});

// --- финальная проверка: правки ---

test('своя задача на невидимой сделке и чужом контакте: «свои» выполняет, переносит и отмечает важной, связь остаётся; новая невидимая связь — как несуществующая', async () => {
  const role = await newRole({
    name: 'Свои: действия с задачей',
    deal_scope: 'own',
    rights: [...PIPED_RIGHTS, 'tasks.edit', 'tasks.delete'],
  });
  const solo = await staff(null, role);
  const foreignDeal = dealOf('Чужая сделка своей задачи', mate),
    otherDeal = dealOf('Ещё одна чужая сделка', mate);
  const foreignContact = newContact('Чужой контакт своей задачи', stranger.id),
    otherContact = newContact('Ещё один чужой контакт', stranger.id);
  const insert = db.prepare(
    "INSERT INTO tasks (title,deal_id,contact_id,owner_id,due_at) VALUES (?,?,?,?,'2099-01-01T10:00:00Z')",
  );
  const add = (title, deal, contact, who = solo.id) => Number(insert.run(title, deal, contact, who).lastInsertRowid);
  const row = id =>
    db
      .prepare('SELECT deal_id,contact_id,completed_at,completion_result,important,due_at,title FROM tasks WHERE id=?')
      .get(id);
  const onDeal = add('Своя на чужой сделке', foreignDeal, null),
    onContact = add('Своя на чужом контакте', null, foreignContact);
  for (const [id, link] of [
    [onDeal, { deal_id: foreignDeal, contact_id: null }],
    [onContact, { deal_id: null, contact_id: foreignContact }],
  ]) {
    let r = await call(solo.cookie, 'PATCH', `/tasks/${id}`, { important: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await call(solo.cookie, 'PATCH', `/tasks/${id}`, {
      due_at: '2099-02-01T10:00:00.000Z',
      all_day: false,
      duration_minutes: 0,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    // окно задачи шлёт связи такими, какими их показал список: невидимая — пустая. Связь в базе остаётся
    r = await call(solo.cookie, 'PATCH', `/tasks/${id}`, {
      title: 'Переименована',
      deal_id: null,
      contact_id: null,
      company_id: null,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await call(solo.cookie, 'PATCH', `/tasks/${id}`, { completed: true, result: 'Готово' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const saved = row(id);
    assert.deepEqual({ deal_id: saved.deal_id, contact_id: saved.contact_id }, link);
    assert.deepEqual(
      [saved.important, saved.completion_result, saved.title, !!saved.completed_at],
      [1, 'Готово', 'Переименована', true],
    );
    assert.ok(saved.due_at.startsWith('2099-02-01'), saved.due_at);
  }
  // массовые действия над своими задачами на невидимой сделке и чужом контакте
  const bulkIds = [
    add('Массовая на чужой сделке', foreignDeal, null),
    add('Массовая на чужом контакте', null, otherContact),
  ];
  for (const body of [
    { action: 'important', important: true },
    { action: 'date', due_at: '2099-03-01T10:00:00.000Z', all_day: false, duration_minutes: 0 },
    { action: 'complete', result: 'Сделано' },
  ]) {
    const r = await call(solo.cookie, 'POST', '/tasks/bulk', { ids: bulkIds, ...body });
    assert.equal(r.status, 200, `${body.action}: ${JSON.stringify(r.body)}`);
  }
  for (const id of bulkIds) assert.deepEqual([row(id).important, row(id).completion_result], [1, 'Сделано']);
  const toTrash = add('Своя в корзину', foreignDeal, null);
  assert.equal((await call(solo.cookie, 'DELETE', `/tasks/${toTrash}`)).status, 200);
  assert.equal((await call(solo.cookie, 'POST', `/tasks/${toTrash}/restore`)).status, 200);
  // новая связь с невидимой сделкой или контактом — как с несуществующей; связь прежняя
  const fresh = add('Своя без связи', null, null);
  for (const [id, body, missingBody] of [
    [fresh, { deal_id: otherDeal }, { deal_id: 99999999 }],
    [fresh, { contact_id: otherContact }, { contact_id: 99999999 }],
    [onDeal, { deal_id: otherDeal }, { deal_id: 99999999 }],
  ]) {
    const before = row(id);
    const hidden = await call(solo.cookie, 'PATCH', `/tasks/${id}`, body);
    const missing = await call(solo.cookie, 'PATCH', `/tasks/${id}`, missingBody);
    assert.deepEqual([hidden.status, hidden.body], [missing.status, missing.body], JSON.stringify(body));
    assert.deepEqual([hidden.status, hidden.body], [400, { error: 'Проверьте задачу' }]);
    assert.deepEqual(row(id), before);
  }
  // чужая задача на невидимой сделке — по-прежнему как несуществующая
  const theirs = add('Чужая на чужой сделке', foreignDeal, null, mate.id);
  const NOT_FOUND = { error: 'Задача не найдена' };
  for (const [method, path, body] of [
    ['PATCH', `/tasks/${theirs}`, { important: true }],
    ['DELETE', `/tasks/${theirs}`, undefined],
  ]) {
    const r = await call(solo.cookie, method, path, body);
    assert.deepEqual([r.status, r.body], [404, NOT_FOUND], method);
  }
  const bulkTheirs = await call(solo.cookie, 'POST', '/tasks/bulk', {
    ids: [theirs],
    action: 'important',
    important: true,
  });
  assert.deepEqual([bulkTheirs.status, bulkTheirs.body], [404, { error: 'Одна из задач не найдена' }]);
  assert.equal(row(theirs).important, 0);
  // контроль: администратор правит ту же задачу
  assert.equal((await call(owner, 'PATCH', `/tasks/${theirs}`, { important: true })).status, 200);
  // задача на сделке или контакте из корзины — как раньше, 404 и у исполнителя, и у администратора
  const trashedDeal = dealOf('Своя сделка в корзине', solo);
  const onTrashed = add('Своя на сделке в корзине', trashedDeal, null);
  const trashedContact = newContact('Свой контакт в корзине', solo.id);
  const onTrashedContact = add('Своя на контакте в корзине', null, trashedContact);
  db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(trashedDeal);
  db.prepare('UPDATE contacts SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(trashedContact);
  for (const id of [onTrashed, onTrashedContact])
    for (const cookie of [solo.cookie, owner]) {
      const r = await call(cookie, 'PATCH', `/tasks/${id}`, { important: true });
      assert.deepEqual([r.status, r.body], [404, NOT_FOUND]);
      const bulk = await call(cookie, 'POST', '/tasks/bulk', { ids: [id], action: 'important', important: true });
      assert.equal(bulk.status, 404);
    }
});

test('текст со скрытыми телефонами и почтами: тот же текст со «скрыто» — в базе прежний; правка рядом со «скрыто» — 409; текст без «скрыто» записывается', async () => {
  const { company, contact, deal } = kanarSetup();
  const role = await newRole({
    name: 'Правка текста без контактов',
    deal_scope: 'all',
    rights: [...DATA_RIGHTS, 'see.notes'],
  });
  const user = await newUser(role.id);
  const cookie = await login(user.email);
  const HIDDEN_TEXT = { error: 'В тексте есть скрытые контактные данные — правка недоступна' };
  // поле «Примечание» контакта и компании: форма карточки шлёт его таким, каким показала
  for (const [path, table, id] of [
    ['contacts', 'contacts', contact],
    ['companies', 'companies', company],
  ]) {
    const notesOf = () => db.prepare(`SELECT notes FROM ${table} WHERE id=?`).pluck().get(id);
    const before = notesOf();
    const shown = (await call(cookie, 'GET', `/${path}/${id}`)).body.notes;
    assert.ok(shown.includes('скрыто') && !leaksIn(shown).length, `${path}: ${shown}`);
    let r = await call(cookie, 'PATCH', `/${path}/${id}`, { notes: shown, tags: 'правка' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(notesOf(), before, `${path}: тот же текст — прежний`);
    r = await call(cookie, 'PATCH', `/${path}/${id}`, { notes: shown + ' и ещё' });
    assert.deepEqual([r.status, r.body], [409, HIDDEN_TEXT], path);
    assert.equal(notesOf(), before);
    r = await call(cookie, 'PATCH', `/${path}/${id}`, { notes: 'Новый текст' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(notesOf(), 'Новый текст', `${path}: текст без «скрыто» записан`);
  }
  // название и результат задачи
  const task = Number(
    db
      .prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES (?,?,?,'2099-01-01T10:00:00Z')")
      .run('Позвонить ' + KANAR_PHONE, deal, user.id).lastInsertRowid,
  );
  const taskRow = () => db.prepare('SELECT title,completion_result,important FROM tasks WHERE id=?').get(task);
  const listed = (await call(cookie, 'GET', '/tasks?state=all&limit=3000')).body.find(x => x.id === task);
  assert.equal(listed.title, 'Позвонить скрыто');
  // окно задачи шлёт все поля
  let r = await call(cookie, 'PATCH', `/tasks/${task}`, {
    title: listed.title,
    task_type: listed.task_type,
    deal_id: listed.deal_id,
    contact_id: listed.contact_id,
    company_id: listed.company_id,
    owner_id: listed.owner_id,
    due_at: listed.due_at,
    all_day: listed.all_day,
    duration_minutes: listed.duration_minutes,
    important: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([taskRow().title, taskRow().important], ['Позвонить ' + KANAR_PHONE, 1]);
  r = await call(cookie, 'PATCH', `/tasks/${task}`, { title: 'Позвонить скрыто завтра' });
  assert.deepEqual([r.status, r.body], [409, HIDDEN_TEXT]);
  assert.equal(taskRow().title, 'Позвонить ' + KANAR_PHONE);
  r = await call(cookie, 'PATCH', `/tasks/${task}`, { completed: true, result: 'Дозвонился ' + KANAR_MAIL });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(leaksIn(r.body), [], 'ответ без почты');
  r = await call(cookie, 'PATCH', `/tasks/${task}`, { completed: true, result: 'Дозвонился скрыто' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(leaksIn(r.body), []);
  assert.equal(taskRow().completion_result, 'Дозвонился ' + KANAR_MAIL, 'результат прежний');
  r = await call(cookie, 'PATCH', `/tasks/${task}`, { completed: true, result: 'Дозвонился скрыто, жду' });
  assert.deepEqual([r.status, r.body], [409, HIDDEN_TEXT]);
  assert.equal(taskRow().completion_result, 'Дозвонился ' + KANAR_MAIL);
  r = await call(cookie, 'PATCH', `/tasks/${task}`, { title: 'Позвонить завтра' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(taskRow().title, 'Позвонить завтра', 'название без «скрыто» записано');
  // пункт чек-листа
  const list = checklistTask('Обзвон с правкой', user.id, deal, ['Позвонить ' + KANAR_PHONE]);
  const itemText = () => checklistRows(list.id)[0].text;
  const shownItem = (await call(cookie, 'GET', `/tasks/${list.id}/checklist`)).body.items[0].text;
  assert.equal(shownItem, 'Позвонить скрыто');
  r = await call(cookie, 'PATCH', `/tasks/${list.id}/checklist/${list.items[0]}`, { text: shownItem, done: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(itemText(), 'Позвонить ' + KANAR_PHONE);
  r = await call(cookie, 'PATCH', `/tasks/${list.id}/checklist/${list.items[0]}`, { text: 'Позвонить скрыто срочно' });
  assert.deepEqual([r.status, r.body], [409, HIDDEN_TEXT]);
  assert.equal(itemText(), 'Позвонить ' + KANAR_PHONE);
  r = await call(cookie, 'PATCH', `/tasks/${list.id}/checklist/${list.items[0]}`, { text: 'Позвонить в обед' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(itemText(), 'Позвонить в обед');
  // примечание и переписка сделки: правка — только отметки, текст не приходит и не меняется
  const note = db.prepare('SELECT id,body FROM notes WHERE deal_id=?').get(deal);
  const letter = db.prepare('SELECT id,subject,body FROM deal_communications WHERE deal_id=?').get(deal);
  assert.equal(
    (await call(cookie, 'PATCH', `/deals/${deal}/notes/${note.id}`, { pinned: true, body: 'скрыто' })).status,
    200,
  );
  assert.equal(
    (await call(cookie, 'PATCH', `/deals/${deal}/communications/${letter.id}`, { important: true, body: 'скрыто' }))
      .status,
    200,
  );
  assert.equal(db.prepare('SELECT body FROM notes WHERE id=?').pluck().get(note.id), note.body);
  assert.deepEqual(db.prepare('SELECT id,subject,body FROM deal_communications WHERE id=?').get(letter.id), letter);
  // контроль: администратор видит телефон и пишет текст со словом «скрыто» как есть
  const adminTask = Number(
    db
      .prepare("INSERT INTO tasks (title,owner_id,due_at) VALUES (?,?,'2099-01-01T10:00:00Z')")
      .run('Позвонить ' + KANAR_PHONE, user.id).lastInsertRowid,
  );
  r = await call(owner, 'PATCH', `/tasks/${adminTask}`, { title: 'Позвонить скрыто' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(db.prepare('SELECT title FROM tasks WHERE id=?').pluck().get(adminTask), 'Позвонить скрыто');
});

test('корзина без контактных данных: контакт и компания с именем-телефоном, телефон в названии задачи — «скрыто»; администратор видит', async () => {
  const role = await newRole({
    name: 'Корзина без контактов',
    deal_scope: 'all',
    rights: [...DATA_RIGHTS, 'see.notes'],
  });
  const user = await newUser(role.id);
  const cookie = await login(user.email);
  const contact = newContact(KANAR_PHONE, user.id, { phone: KANAR_PHONE });
  const company = newCompany(KANAR_MAIL, user.id);
  const task = Number(
    db
      .prepare("INSERT INTO tasks (title,owner_id,due_at) VALUES (?,?,'2099-01-01T10:00:00Z')")
      .run('Позвонить ' + KANAR_PHONE, user.id).lastInsertRowid,
  );
  db.prepare('UPDATE contacts SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(contact);
  db.prepare('UPDATE companies SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(company);
  db.prepare('UPDATE tasks SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(task);
  for (const [path, id, shown] of [
    ['/trash/entities?kind=contact&limit=500', contact, 'скрыто'],
    ['/trash/entities?kind=company&limit=500', company, 'скрыто'],
    ['/trash/tasks?limit=500', task, 'Позвонить скрыто'],
  ]) {
    const mine = await call(cookie, 'GET', path);
    assert.equal(mine.status, 200, path);
    assert.equal(mine.body.find(x => x.id === id)?.name, shown, path);
    assert.deepEqual(leaksIn(mine.body), [], path);
    const admin = await call(owner, 'GET', path);
    assert.ok(leaksIn(admin.body.find(x => x.id === id)).length, `${path}: администратор видит`);
  }
});

test('избранные воронки: невидимая воронка назначенных воронок — 404, как несуществующая', async () => {
  const role = await newRole({
    name: 'Назначенные для избранного',
    pipeline_scope: 'assigned',
    deal_scope: 'all',
    rights: PIPED_RIGHTS,
  });
  const user = await staff(null, role);
  await setPipelines(user.id, [pipeA.id]);
  const hidden = await call(user.cookie, 'PUT', `/pipeline-favorites/${pipeB.id}`);
  const missing = await call(user.cookie, 'PUT', '/pipeline-favorites/99999999');
  assert.deepEqual([hidden.status, hidden.body], [missing.status, missing.body]);
  assert.deepEqual([hidden.status, hidden.body], [404, { error: 'Воронка не найдена' }]);
  const seen = await call(user.cookie, 'PUT', `/pipeline-favorites/${pipeA.id}`);
  assert.deepEqual([seen.status, seen.body], [200, [pipeA.id]]);
  // контроль: администратор отмечает любую
  assert.equal((await call(owner, 'PUT', `/pipeline-favorites/${pipeB.id}`)).status, 200);
});
