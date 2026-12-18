// Права: строки журнала прав с названиями прав вместо кодов, история роли
// и сотрудника (GET /api/access-history), строки о переводе при удалении роли, пароле от администратора и отделе
// при добавлении сотрудника.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const { db, call, login, owner, newRole, newUser, newGroup, setGroup, newPipeline, setPipelines } =
  await startServer('access-stage3-journal');
const DENIED = { error: 'Нет прав на это действие' };
const history = async (cookie, type, id) => {
  const r = await call(cookie, 'GET', `/access-history?type=${type}&id=${id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

test('журнал роли: названия прав вместо кодов', async () => {
  const role = await newRole({ name: 'Менеджер журнала', rights: ['deals.create'] });
  const r = await call(owner, 'PATCH', `/roles/${role.id}`, {
    rights: ['deals.create', 'deals.delete', 'reports.rop'],
    deal_scope: 'group',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [last, created] = await history(owner, 'role', role.id);
  assert.equal(
    last.text,
    'Роль «Менеджер журнала»: + Удалять сделки, + Отчёт «Руководителю продаж», видимость: свои → отдела',
  );
  assert.ok(!last.text.includes('deals.delete'), last.text);
  assert.ok(created.text.includes('права: Создавать сделки;'), created.text);
  assert.ok(!created.text.includes('deals.create'), created.text);
});

test('удаление роли с переводом: у каждого сотрудника строка в истории', async () => {
  const intern = await newRole({ name: 'Стажёр', rights: ['deals.create'] });
  // встроенная роль «Менеджер» (server/access/migrate.js)
  const manager = (await call(owner, 'GET', '/roles')).body.find(r => r.name === 'Менеджер');
  const people = [await newUser(intern.id), await newUser(intern.id), await newUser(intern.id)];
  // отключённого тоже переводят — и строка у него тоже
  db.prepare('UPDATE users SET disabled_at=? WHERE id=?').run(1, people[2].id);
  const r = await call(owner, 'DELETE', `/roles/${intern.id}?move_to=${manager.id}`);
  assert.deepEqual(r.body, { ok: true, moved: 3 });
  for (const person of people) {
    const [first] = await history(owner, 'user', person.id);
    assert.equal(first.text, 'роль «Стажёр» → «Менеджер» (роль «Стажёр» удалена)', person.email);
  }
  // удалённой роли нет — её история отвечает 404, строка об удалении осталась в «Журнале действий»
  assert.deepEqual((await call(owner, 'GET', `/access-history?type=role&id=${intern.id}`)).body, {
    error: 'Не найдено',
  });
  const journal = (await call(owner, 'GET', '/reports/journal?types=access&q=Стажёр')).body.map(item => item.event);
  assert.ok(journal.includes('Роль «Стажёр» удалена, сотрудники переведены на «Менеджер»: 3'), JSON.stringify(journal));
  // «Журнал действий» пишет строку перевода с именем сотрудника впереди
  assert.ok(journal.includes(`${people[0].name}: роль «Стажёр» → «Менеджер» (роль «Стажёр» удалена)`));
});

test('история: кадровик видит историю своего сотрудника, чужого отдела — 403; без settings.roles история роли — 403', async () => {
  const home = newGroup('Отдел истории 1'),
    away = newGroup('Отдел истории 2');
  const hr = await newRole({
    name: 'Кадровик истории',
    rights: ['settings.users', 'deals.create'],
    deal_scope: 'group',
  });
  const narrow = await newRole({ name: 'Узкая истории', rights: ['deals.create'] });
  const me = await newUser(hr.id);
  setGroup(me.id, home);
  const mine = await newUser(narrow.id);
  setGroup(mine.id, home);
  const stranger = await newUser(narrow.id);
  setGroup(stranger.id, away);
  const c = await login(me.email);

  const lines = await history(c, 'user', mine.id);
  assert.ok(lines.length > 0);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['author_id', 'author_name', 'created_at', 'id', 'text']);
  assert.equal(lines.at(-1).author_name, 'Админ');
  assert.equal(lines.at(-1).text, 'добавлен в CRM с ролью «Узкая истории»');

  assert.deepEqual((await call(c, 'GET', `/access-history?type=user&id=${stranger.id}`)).body, DENIED);
  // администратора кадровик не правит — и его историю не видит
  const ownerId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
  assert.equal((await call(c, 'GET', `/access-history?type=user&id=${ownerId}`)).status, 403);
  // история роли — только с settings.roles
  assert.deepEqual((await call(c, 'GET', `/access-history?type=role&id=${narrow.id}`)).body, DENIED);
  // без обоих прав маршрут закрыт объявлением
  const plain = await login(mine.email);
  assert.deepEqual((await call(plain, 'GET', `/access-history?type=user&id=${mine.id}`)).body, DENIED);

  // нет записи — 404; неверный вид — 400
  assert.deepEqual((await call(owner, 'GET', '/access-history?type=user&id=999999')).body, { error: 'Не найдено' });
  assert.deepEqual((await call(owner, 'GET', '/access-history?type=role&id=999999')).body, { error: 'Не найдено' });
  assert.equal((await call(owner, 'GET', `/access-history?type=deal&id=${mine.id}`)).status, 400);
  assert.equal((await call(owner, 'GET', '/access-history?type=user')).status, 404);
});

test('история: не больше 20 строк, новые сверху', async () => {
  const role = await newRole({ name: 'Часто правимая', rights: [] });
  for (let i = 1; i <= 25; i++) {
    const r = await call(owner, 'PATCH', `/roles/${role.id}`, { name: `Часто правимая ${i}` });
    assert.equal(r.status, 200);
  }
  const lines = await history(owner, 'role', role.id);
  assert.equal(lines.length, 20);
  assert.equal(lines[0].text, 'Роль «Часто правимая 24»: название → «Часто правимая 25»');
  assert.equal(lines[19].text, 'Роль «Часто правимая 5»: название → «Часто правимая 6»');
  assert.ok(lines.every((line, i) => i === 0 || line.id < lines[i - 1].id));
});

test('пароль от администратора и отдел при добавлении — в истории', async () => {
  const sales = (await call(owner, 'POST', '/user-groups', { name: 'Продажи' })).body;
  const role = await newRole({ name: 'Менеджер продаж', rights: ['deals.create'] });
  const r = await call(owner, 'POST', '/users', {
    name: 'Новенький',
    email: 'newbie@example.test',
    password: 'member-password',
    role_id: role.id,
    group_id: sales.id,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(
    (await call(owner, 'POST', `/users/${r.body.id}/password`, { password: 'another-password' })).status,
    200,
  );
  const lines = await history(owner, 'user', r.body.id);
  assert.deepEqual(
    lines.map(line => line.text),
    ['пароль задан администратором, входы завершены', 'добавлен в CRM с ролью «Менеджер продаж», отдел «Продажи»'],
  );
  // в «Журнале действий» строки те же, с именем сотрудника впереди
  const journal = (await call(owner, 'GET', '/reports/journal?types=access&q=Новенький')).body.map(item => item.event);
  assert.ok(journal.includes('Новенький: пароль задан администратором, входы завершены'), JSON.stringify(journal));
  assert.ok(
    journal.includes('Новенький: добавлен в CRM с ролью «Менеджер продаж», отдел «Продажи»'),
    JSON.stringify(journal),
  );
});

test('номер удалённой роли не переходит к новой: у новой роли своя история из одной строки', async () => {
  const newest = await newRole({ name: 'Последняя роль' });
  assert.equal(newest.id, db.prepare('SELECT max(id) FROM roles').pluck().get());
  assert.equal((await call(owner, 'DELETE', `/roles/${newest.id}`)).status, 200);
  const fresh = await newRole({ name: 'Новая после удаления' });
  assert.ok(fresh.id > newest.id, `${fresh.id} > ${newest.id}`);
  const lines = await history(owner, 'role', fresh.id);
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /^Роль «Новая после удаления» создана;/);
  // копия — тем же путём
  assert.equal((await call(owner, 'DELETE', `/roles/${fresh.id}`)).status, 200);
  const source = db.prepare("SELECT id FROM roles WHERE name='Менеджер'").pluck().get();
  const copy = await call(owner, 'POST', '/roles', { copy_of: source, name: 'Копия после удаления' });
  assert.ok(copy.body.id > fresh.id, JSON.stringify(copy.body));
  assert.equal((await history(owner, 'role', copy.body.id)).length, 1);
  // перенос при запуске (roleForRights) тоже не берёт номер удалённой роли
  assert.equal((await call(owner, 'DELETE', `/roles/${copy.body.id}`)).status, 200);
  const { roleForRights } = await import('../server/access/migrate.js');
  const migrated = roleForRights(db, ['deals.create', 'deals.edit', 'deals.export', 'notes.create'], 'own');
  assert.ok(migrated > copy.body.id, `${migrated} > ${copy.body.id}`);
});

test('история сотрудника: кадровик на назначенных воронках не видит названий чужих воронок, администратор видит', async () => {
  const mine = await newPipeline('Видимая воронка истории');
  const foreign = await newPipeline('Чужая воронка-метка');
  const hr = await newRole({
    name: 'Кадровик воронки',
    rights: ['settings.users', 'deals.create'],
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  const narrow = await newRole({ name: 'Узкая воронки', rights: ['deals.create'], pipeline_scope: 'assigned' });
  const me = await newUser(hr.id);
  await setPipelines(me.id, [mine.id]);
  const person = await newUser(narrow.id);
  await setPipelines(person.id, [foreign.id]);
  await setPipelines(person.id, [mine.id]);
  const c = await login(me.email);

  const seen = (await history(c, 'user', person.id)).map(line => line.text);
  assert.ok(!seen.some(text => text.includes('Чужая воронка-метка')), JSON.stringify(seen));
  assert.equal(seen[0], 'воронки: + Видимая воронка истории, − скрытая воронка');
  assert.equal(seen[1], 'воронки: + скрытая воронка');

  const full = (await history(owner, 'user', person.id)).map(line => line.text);
  assert.equal(full[0], 'воронки: + Видимая воронка истории, − Чужая воронка-метка');
  assert.equal(full[1], 'воронки: + Чужая воронка-метка');
});

test('«Журнал действий», «Роли и доступ»: кадровик на назначенных воронках не видит и не находит чужих воронок', async () => {
  const mine = await newPipeline('Своя воронка журнала');
  const foreign = await newPipeline('Выставки-журнал');
  const hr = await newRole({
    name: 'Кадровик журнала',
    rights: ['settings.users', 'reports.journal', 'see.notes', 'deals.create'],
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  const narrow = await newRole({ name: 'Узкая журнала', rights: ['deals.create'], pipeline_scope: 'assigned' });
  const me = await newUser(hr.id);
  await setPipelines(me.id, [mine.id]);
  const person = await newUser(narrow.id);
  await setPipelines(person.id, [foreign.id]);
  await setPipelines(person.id, [mine.id]);
  const c = await login(me.email);
  const journal = async (cookie, q) => {
    const r = await call(cookie, 'GET', `/reports/journal?types=access&q=${encodeURIComponent(q)}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.filter(item => item.entity_type === 'user' && item.entity_id === person.id).map(item => item.event);
  };

  const seen = await journal(c, person.name);
  assert.ok(seen.length >= 2, JSON.stringify(seen));
  assert.ok(!seen.some(text => text.includes('Выставки-журнал')), JSON.stringify(seen));
  assert.ok(seen.includes(`${person.name}: воронки: + Своя воронка журнала, − скрытая воронка`), JSON.stringify(seen));
  assert.ok(seen.includes(`${person.name}: воронки: + скрытая воронка`), JSON.stringify(seen));
  // по названию чужой воронки строка не находится
  assert.deepEqual(await journal(c, 'Выставки-журнал'), []);

  // администратор видит названия и находит по ним
  const full = await journal(owner, person.name);
  assert.ok(full.includes(`${person.name}: воронки: + Своя воронка журнала, − Выставки-журнал`), JSON.stringify(full));
  assert.ok(full.includes(`${person.name}: воронки: + Выставки-журнал`), JSON.stringify(full));
  assert.equal((await journal(owner, 'Выставки-журнал')).length, 2);
});
