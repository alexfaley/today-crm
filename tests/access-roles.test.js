// Роли через API, защита от повышения прав, отключение сотрудника. Всё — запросами к серверу:
// каждое правило защиты от повышения прав — свой тест.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'today-crm-roles-'));
process.env.DATABASE_PATH = join(dir, 'crm.db');
process.env.UPLOAD_DIR = join(dir, 'uploads');
process.env.NODE_ENV = 'test';
const { app, db } = await import('../server/index.js');
const { newKeyToken, sha256, keyPrefix } = await import('../server/integrations/api-keys.js');

const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/api`;
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const DENIED = { error: 'Нет прав на это действие' };
const call = async (cookie, method, path, body, headers = {}) => {
  const response = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // не JSON — как есть
  }
  return { status: response.status, body: parsed, cookie: response.headers.get('set-cookie')?.split(';')[0] };
};
const login = async (email, password = 'member-password') => {
  const r = await call('', 'POST', '/login', { email, password });
  assert.equal(r.status, 200, 'вход ' + email);
  return r.cookie;
};

// владелец и его помощники
const setup = await call('', 'POST', '/setup', {
  name: 'Админ',
  email: 'admin@example.test',
  password: 'passphrase-for-tests',
});
const owner = setup.cookie;
const ownerId = setup.body.id;
const roles = async () => (await call(owner, 'GET', '/roles')).body;
const builtin = async kind => (await roles()).find(r => r.builtin === kind);
let roleNo = 0;
const newRole = async (body, cookie = owner, status = 201) => {
  const r = await call(cookie, 'POST', '/roles', {
    name: `Роль ${++roleNo}`,
    kind: 'staff',
    deal_scope: 'own',
    pipeline_scope: 'all',
    rights: [],
    ...body,
  });
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
};
let userNo = 0;
// гостевая роль через API не назначается (tests/access-stage1.test.js). Правила защиты от повышения прав для
// её владельцев проверяются всё равно: такую роль владелец ставит прямо в базе
const laterRole = roleId => db.prepare('SELECT kind FROM roles WHERE id=?').get(roleId)?.kind === 'guest';
// сотрудник с ролью; вход его паролем
const newUser = async (roleId, cookie = owner) => {
  const email = `u${++userNo}@example.test`;
  const later = cookie === owner && laterRole(roleId);
  const placeholder = later ? db.prepare("SELECT id FROM roles WHERE builtin='manager'").get().id : roleId;
  const r = await call(cookie, 'POST', '/users', {
    name: `Сотрудник ${userNo}`,
    email,
    password: 'member-password',
    role_id: placeholder,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (later) db.prepare('UPDATE users SET role_id=? WHERE id=?').run(roleId, r.body.id);
  return { ...r.body, role_id: roleId, email };
};
const journal = async () =>
  (await call(owner, 'GET', '/reports/journal?types=access&limit=200')).body.map(i => i.event);

test('каталог прав и список ролей с числом включённых сотрудников', async () => {
  const rights = await call(owner, 'GET', '/rights');
  assert.equal(rights.status, 200);
  assert.ok(rights.body.some(r => r.code === 'deals.delete' && r.section === 'Сделки'));
  const list = await roles();
  assert.deepEqual(
    list
      .map(r => r.builtin)
      .filter(Boolean)
      .sort(),
    ['guest', 'lead', 'manager', 'owner'],
  );
  const ownerRole = list.find(r => r.builtin === 'owner');
  // заготовки, заведённые при запуске, пишут время правки в тех же единицах, что API: миллисекунды
  for (const r of db.prepare('SELECT updated_at FROM roles WHERE builtin IS NOT NULL').all())
    assert.ok(r.updated_at > 1e12, 'updated_at заготовки в миллисекундах: ' + r.updated_at);
  assert.equal(ownerRole.users, 1);
  assert.equal(ownerRole.kind, 'owner');
  assert.ok(Array.isArray(ownerRole.rights));
  for (const key of ['id', 'name', 'kind', 'builtin', 'rights', 'deal_scope', 'pipeline_scope', 'users'])
    assert.ok(key in ownerRole, key);
  // число — только включённые: отключённый не считается
  const r = await newRole({ rights: ['deals.create'] });
  const a = await newUser(r.id);
  await newUser(r.id);
  assert.equal((await roles()).find(x => x.id === r.id).users, 2);
  assert.equal((await call(owner, 'POST', `/users/${a.id}/disable`)).status, 200);
  assert.equal((await roles()).find(x => x.id === r.id).users, 1);
});

test('проверка роли: неизвестное право, гость с правкой, повтор имени, вид, охват', async () => {
  const unknown = await call(owner, 'POST', '/roles', {
    name: 'Странная',
    kind: 'staff',
    rights: ['deals.fly'],
    deal_scope: 'own',
    pipeline_scope: 'all',
  });
  assert.deepEqual([unknown.status, unknown.body], [400, { error: 'Неизвестное право: deals.fly' }]);
  const guest = await call(owner, 'POST', '/roles', {
    name: 'Гость-редактор',
    kind: 'guest',
    rights: ['deals.edit'],
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  assert.equal(guest.status, 400);
  const first = await newRole({ name: 'Продажи' });
  assert.equal(
    (
      await call(owner, 'POST', '/roles', {
        name: 'продажи',
        kind: 'staff',
        rights: [],
        deal_scope: 'own',
        pipeline_scope: 'all',
      })
    ).status,
    400,
  );
  assert.equal(
    (await call(owner, 'PATCH', `/roles/${(await builtin('manager')).id}`, { name: 'ПРОДАЖИ' })).status,
    400,
  );
  // своё же имя при правке — не повтор
  assert.equal((await call(owner, 'PATCH', `/roles/${first.id}`, { name: 'Продажи' })).status, 200);
  assert.equal(
    (
      await call(owner, 'POST', '/roles', {
        name: 'Владелец 2',
        kind: 'owner',
        rights: [],
        deal_scope: 'all',
        pipeline_scope: 'all',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call(owner, 'POST', '/roles', {
        name: '',
        kind: 'staff',
        rights: [],
        deal_scope: 'own',
        pipeline_scope: 'all',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call(owner, 'POST', '/roles', {
        name: 'Я'.repeat(81),
        kind: 'staff',
        rights: [],
        deal_scope: 'own',
        pipeline_scope: 'all',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call(owner, 'POST', '/roles', {
        name: 'Охват',
        kind: 'staff',
        rights: [],
        deal_scope: 'world',
        pipeline_scope: 'all',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call(owner, 'POST', '/roles', {
        name: 'Воронки',
        kind: 'staff',
        rights: [],
        deal_scope: 'own',
        pipeline_scope: 'some',
      })
    ).status,
    400,
  );
  // гостевая роль: только права «можно гостю», воронки всегда назначенные
  const g = await newRole({
    name: 'Гость отчётов',
    kind: 'guest',
    rights: ['reports.ceo', 'see.notes'],
    deal_scope: 'all',
    pipeline_scope: 'all',
  });
  assert.equal(g.pipeline_scope, 'assigned');
  assert.equal(db.prepare('SELECT pipeline_scope FROM roles WHERE id=?').get(g.id).pipeline_scope, 'assigned');
  // время правки — миллисекунды
  assert.ok(db.prepare('SELECT updated_at FROM roles WHERE id=?').get(g.id).updated_at > 1e12);
});

test('роль владельца не правится и не удаляется даже владельцем; встроенную не удалить', async () => {
  const ownerRole = await builtin('owner');
  const patch = await call(owner, 'PATCH', `/roles/${ownerRole.id}`, { name: 'Царь' });
  assert.deepEqual([patch.status, patch.body], [403, DENIED]);
  const del = await call(owner, 'DELETE', `/roles/${ownerRole.id}`);
  assert.deepEqual([del.status, del.body], [403, DENIED]);
  const manager = await builtin('manager');
  const delManager = await call(owner, 'DELETE', `/roles/${manager.id}`);
  assert.deepEqual([delManager.status, delManager.body], [409, { error: 'Встроенную роль нельзя удалить' }]);
  // встроенную можно править (кроме владельца) и копировать
  assert.equal(
    (await call(owner, 'PATCH', `/roles/${manager.id}`, { rights: [...manager.rights, 'deals.delete'] })).status,
    200,
  );
  const copy = await call(owner, 'POST', '/roles', { copy_of: ownerRole.id, name: 'Почти админ' });
  assert.equal(copy.status, 201);
  assert.equal(copy.body.kind, 'staff');
  assert.equal(copy.body.rights.length, ownerRole.rights.length);
});

test('роль с settings.roles: шире своей не создаёт и не правит, свою и владельца не трогает', async () => {
  const mine = await newRole({
    name: 'Кадровик ролей',
    rights: ['settings.roles', 'deals.create', 'deals.edit'],
    deal_scope: 'group',
  });
  const me = await newUser(mine.id);
  const c = await login(me.email);
  // права шире своих
  const wider = await call(c, 'POST', '/roles', {
    name: 'С удалением',
    kind: 'staff',
    rights: ['deals.delete'],
    deal_scope: 'own',
    pipeline_scope: 'all',
  });
  assert.deepEqual([wider.status, wider.body], [403, DENIED]);
  // видимость шире своей
  const widerScope = await call(c, 'POST', '/roles', {
    name: 'Все сделки',
    kind: 'staff',
    rights: ['deals.create'],
    deal_scope: 'all',
    pipeline_scope: 'all',
  });
  assert.deepEqual([widerScope.status, widerScope.body], [403, DENIED]);
  // в пределах своей — можно
  const within = await newRole({ name: 'Младший', rights: ['deals.create'], deal_scope: 'own' }, c);
  assert.equal(
    (await call(c, 'PATCH', `/roles/${within.id}`, { rights: ['deals.create', 'deals.edit'], deal_scope: 'group' }))
      .status,
    200,
  );
  // правка в пределах роли, но новое содержимое шире
  assert.deepEqual((await call(c, 'PATCH', `/roles/${within.id}`, { rights: ['deals.delete'] })).status, 403);
  // своя роль: ни править, ни удалять
  assert.deepEqual((await call(c, 'PATCH', `/roles/${mine.id}`, { name: 'Моя' })).body, DENIED);
  assert.equal((await call(c, 'DELETE', `/roles/${mine.id}`)).status, 403);
  // роль шире своей (руководитель отдела) — не править, не удалять, не копировать
  const lead = await builtin('lead');
  assert.equal((await call(c, 'PATCH', `/roles/${lead.id}`, { name: 'Руководитель' })).status, 403);
  assert.equal((await call(c, 'POST', '/roles', { copy_of: lead.id, name: 'Копия руководителя' })).status, 403);
  const widerRole = await newRole({ name: 'Шире', rights: ['deals.delete'] });
  assert.equal((await call(c, 'DELETE', `/roles/${widerRole.id}`)).status, 403);
  // роль владельца
  assert.equal((await call(c, 'PATCH', `/roles/${(await builtin('owner')).id}`, { name: 'Х' })).status, 403);
  // копия роли в пределах своей — можно
  assert.equal((await call(c, 'POST', '/roles', { copy_of: within.id, name: 'Младший 2' })).status, 201);
  // удаление в пределах — можно
  assert.equal((await call(c, 'DELETE', `/roles/${within.id}`)).status, 200);
});

test('роль с settings.roles и назначенными воронками не создаёт роль на все воронки', async () => {
  const mine = await newRole({
    name: 'Ролевик воронок',
    rights: ['settings.roles'],
    deal_scope: 'own',
    pipeline_scope: 'assigned',
  });
  const c = await login((await newUser(mine.id)).email);
  assert.equal(
    (
      await call(c, 'POST', '/roles', {
        name: 'Все воронки',
        kind: 'staff',
        rights: [],
        deal_scope: 'own',
        pipeline_scope: 'all',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await call(c, 'POST', '/roles', {
        name: 'Назначенные',
        kind: 'staff',
        rights: [],
        deal_scope: 'own',
        pipeline_scope: 'assigned',
      })
    ).status,
    201,
  );
});

test('роль с settings.users: назначает только роли не шире своей, не трогает владельца и себя', async () => {
  const mine = await newRole({
    name: 'Кадровик',
    rights: ['settings.users', 'deals.create', 'deals.edit'],
    deal_scope: 'group',
  });
  const me = await newUser(mine.id);
  const c = await login(me.email);
  const within = await newRole({ name: 'Стажёр', rights: ['deals.create'], deal_scope: 'own' });
  const wider = await builtin('manager');
  // создать сотрудника с ролью шире своей
  const widerNew = await call(c, 'POST', '/users', {
    name: 'Х',
    email: 'x1@example.test',
    password: 'member-password',
    role_id: wider.id,
  });
  assert.deepEqual([widerNew.status, widerNew.body], [403, DENIED]);
  // в пределах своей — можно
  const intern = await newUser(within.id, c);
  // назначить роль шире своей
  const widerSet = await call(c, 'PATCH', `/users/${intern.id}`, { role_id: wider.id });
  assert.deepEqual([widerSet.status, widerSet.body], [403, DENIED]);
  // назначить роль владельца
  assert.equal((await call(c, 'PATCH', `/users/${intern.id}`, { role_id: (await builtin('owner')).id })).status, 403);
  // сотрудник с ролью шире своей — не трогает
  const senior = await newUser(wider.id);
  assert.equal((await call(c, 'PATCH', `/users/${senior.id}`, { name: 'Старший' })).status, 403);
  assert.equal((await call(c, 'POST', `/users/${senior.id}/disable`)).status, 403);
  // владельца — не трогает: ни правка, ни пароль, ни отключение
  assert.deepEqual((await call(c, 'PATCH', `/users/${ownerId}`, { name: 'Админ 2' })).body, DENIED);
  assert.equal((await call(c, 'POST', `/users/${ownerId}/disable`)).status, 403);
  assert.equal((await call(c, 'POST', `/users/${ownerId}/password`, { password: 'new-owner-password' })).status, 403);
  // себя — не трогает: роль, имя, отключение
  assert.equal((await call(c, 'PATCH', `/users/${me.id}`, { role_id: within.id })).status, 403);
  assert.equal((await call(c, 'PATCH', `/users/${me.id}`, { name: 'Новое имя' })).status, 403);
  assert.equal((await call(c, 'POST', `/users/${me.id}/disable`)).status, 403);
  // в пределах: правка, отключение и включение — можно
  assert.equal((await call(c, 'PATCH', `/users/${intern.id}`, { name: 'Стажёр Пётр' })).status, 200);
  assert.equal((await call(c, 'POST', `/users/${intern.id}/disable`)).status, 200);
  assert.equal((await call(c, 'POST', `/users/${intern.id}/enable`)).status, 200);
  // список ролей виден с settings.users
  assert.equal((await call(c, 'GET', '/roles')).status, 200);
});

test('роль со всеми правами и всей видимостью — всё равно не владелец: владельцев не трогает и не назначает', async () => {
  const ownerRole = await builtin('owner');
  const almost = (await call(owner, 'POST', '/roles', { copy_of: ownerRole.id, name: 'Заместитель' })).body;
  assert.equal(almost.rights.length, ownerRole.rights.length);
  const deputy = await newUser(almost.id);
  const c = await login(deputy.email);
  const colleague = await newUser((await newRole({ name: 'Коллега', rights: ['deals.create'] })).id);
  assert.deepEqual((await call(c, 'PATCH', `/users/${ownerId}`, { name: 'Х' })).body, DENIED);
  assert.equal((await call(c, 'POST', `/users/${ownerId}/disable`)).status, 403);
  assert.equal((await call(c, 'POST', `/users/${ownerId}/password`, { password: 'new-owner-password' })).status, 403);
  // назначить роль администратора — ни новому, ни нынешнему сотруднику, ни переносом при удалении роли
  assert.equal((await call(c, 'PATCH', `/users/${colleague.id}`, { role_id: ownerRole.id })).status, 403);
  assert.equal(
    (
      await call(c, 'POST', '/users', {
        name: 'Х',
        email: 'x2@example.test',
        password: 'member-password',
        role_id: ownerRole.id,
      })
    ).status,
    403,
  );
  const spare = await newRole({ name: 'Запасная' });
  await call(owner, 'PATCH', `/users/${colleague.id}`, { role_id: spare.id });
  assert.equal((await call(c, 'DELETE', `/roles/${spare.id}?move_to=${ownerRole.id}`)).status, 403);
  // свою роль не правит, хотя она в пределах своей
  assert.equal((await call(c, 'PATCH', `/roles/${almost.id}`, { name: 'Замминистра' })).status, 403);
  // а обычного сотрудника — может
  assert.equal((await call(c, 'PATCH', `/users/${colleague.id}`, { name: 'Коллега 2' })).status, 200);
});

test('последний включённый владелец: смена роли, отключение и срок — 409', async () => {
  const manager = await builtin('manager');
  const ownerRole = await builtin('owner');
  const demote = await call(owner, 'PATCH', `/users/${ownerId}`, { role_id: manager.id });
  assert.equal(demote.status, 409);
  assert.equal((await call(owner, 'POST', `/users/${ownerId}/disable`)).status, 409);
  // второй владелец отключён или с вышедшим сроком — не считается
  const second = await newUser(ownerRole.id);
  assert.equal((await call(owner, 'POST', `/users/${second.id}/disable`)).status, 200);
  assert.equal((await call(owner, 'PATCH', `/users/${ownerId}`, { role_id: manager.id })).status, 409);
  assert.equal((await call(owner, 'POST', `/users/${second.id}/enable`)).status, 200);
  db.prepare('UPDATE users SET access_until=? WHERE id=?').run(Math.floor(Date.now() / 1000) - 60, second.id);
  assert.equal((await call(owner, 'PATCH', `/users/${ownerId}`, { role_id: manager.id })).status, 409);
  assert.equal((await call(owner, 'POST', `/users/${ownerId}/disable`)).status, 409);
  // второй включённый владелец есть — понижение возможно
  db.prepare('UPDATE users SET access_until=NULL WHERE id=?').run(second.id);
  const c2 = await login(second.email);
  const roleOf = id => db.prepare('SELECT role_id FROM users WHERE id=?').get(id).role_id;
  assert.equal((await call(c2, 'PATCH', `/users/${second.id}`, { role_id: manager.id })).status, 200);
  assert.equal(roleOf(second.id), manager.id);
  // владелец возвращает второму роль администратора и снова понижает его, уже до старшего менеджера
  assert.equal((await call(owner, 'PATCH', `/users/${second.id}`, { role_id: ownerRole.id })).status, 200);
  assert.equal(roleOf(second.id), ownerRole.id);
  const senior = await newRole({ name: 'Старший менеджер', rights: ['deals.create', 'deals.edit'], deal_scope: 'all' });
  assert.equal((await call(owner, 'PATCH', `/users/${second.id}`, { role_id: senior.id })).status, 200);
  assert.equal(roleOf(second.id), senior.id);
});

test('удаление роли: с сотрудниками без move_to — 409, с move_to — 200 и сотрудники на новой роли', async () => {
  const doomed = await newRole({ name: 'Уходящая', rights: ['deals.create'] });
  const target = await newRole({ name: 'Принимающая', rights: ['deals.create'] });
  const a = await newUser(doomed.id);
  const b = await newUser(doomed.id);
  // отключённый тоже на роли: без переноса удалить нельзя
  await call(owner, 'POST', `/users/${b.id}/disable`);
  const refused = await call(owner, 'DELETE', `/roles/${doomed.id}`);
  assert.equal(refused.status, 409);
  assert.equal((await call(owner, 'DELETE', `/roles/${doomed.id}?move_to=999999`)).status, 400);
  assert.equal((await call(owner, 'DELETE', `/roles/${doomed.id}?move_to=${doomed.id}`)).status, 400);
  const done = await call(owner, 'DELETE', `/roles/${doomed.id}?move_to=${target.id}`);
  assert.equal(done.status, 200);
  assert.deepEqual(
    db
      .prepare('SELECT role_id FROM users WHERE id IN (?,?)')
      .all(a.id, b.id)
      .map(r => r.role_id),
    [target.id, target.id],
  );
  assert.equal(db.prepare('SELECT 1 FROM roles WHERE id=?').get(doomed.id), undefined);
  // пустую роль удалить можно без переноса
  const empty = await newRole({ name: 'Пустая' });
  assert.equal((await call(owner, 'DELETE', `/roles/${empty.id}`)).status, 200);
  assert.equal((await call(owner, 'DELETE', `/roles/${empty.id}`)).status, 404);
});

test('сотрудник: старые поля прав — 400 «Права задаёт роль», роль обязательна и существует', async () => {
  const role = await newRole({ name: 'Поля', rights: ['deals.create'] });
  const u = await newUser(role.id);
  const old = {
    role: 'member',
    deal_access: 'own',
    task_access: 'own',
    contact_access: 'own',
    company_access: 'own',
    permissions: { deal: { delete: false } },
  };
  for (const [key, val] of Object.entries(old)) {
    const patch = await call(owner, 'PATCH', `/users/${u.id}`, { name: 'Х', [key]: val });
    assert.deepEqual([patch.status, patch.body], [400, { error: 'Права задаёт роль' }], 'PATCH ' + key);
    const post = await call(owner, 'POST', '/users', {
      name: 'Х',
      email: 'old@example.test',
      password: 'member-password',
      role_id: role.id,
      [key]: val,
    });
    assert.deepEqual([post.status, post.body], [400, { error: 'Права задаёт роль' }], 'POST ' + key);
  }
  assert.equal(
    (await call(owner, 'POST', '/users', { name: 'Х', email: 'norole@example.test', password: 'member-password' }))
      .status,
    400,
  );
  assert.equal(
    (
      await call(owner, 'POST', '/users', {
        name: 'Х',
        email: 'norole@example.test',
        password: 'member-password',
        role_id: 999999,
      })
    ).status,
    400,
  );
  assert.equal((await call(owner, 'PATCH', `/users/${u.id}`, { role_id: 999999 })).status, 400);
  // сотрудник не становится гостем: гость появляется только приглашением
  const guest = await builtin('guest');
  assert.deepEqual((await call(owner, 'PATCH', `/users/${u.id}`, { role_id: guest.id })).body, {
    error: 'Гостя нельзя перевести в сотрудники и обратно',
  });
  // отдел и имя правятся, роль на месте
  const group = (await call(owner, 'POST', '/user-groups', { name: 'Отдел 9' })).body;
  const renamed = await call(owner, 'PATCH', `/users/${u.id}`, { name: 'Новое имя', group_id: group.id });
  assert.equal(renamed.status, 200);
  const row = db.prepare('SELECT name,group_id,role_id FROM users WHERE id=?').get(u.id);
  assert.deepEqual(row, { name: 'Новое имя', group_id: group.id, role_id: role.id });
});

test('отключение: сессии удалены, личный ключ отозван, вход закрыт; включение возвращает вход', async () => {
  const role = await newRole({ name: 'Отключаемая', rights: ['deals.create', 'api.personal'] });
  const u = await newUser(role.id);
  const c = await login(u.email);
  assert.equal((await call(c, 'GET', '/me')).status, 200);
  // личный ключ сотрудника (вид personal: права — роли владельца) и общий ключ интеграции
  const personal = newKeyToken();
  const shared = newKeyToken();
  const add = db.prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json,user_id,kind) VALUES (?,?,?,?,?,?)');
  add.run('личный', sha256(personal), keyPrefix(personal), '[]', u.id, 'personal');
  add.run('общий', sha256(shared), keyPrefix(shared), '["crm:read"]', null, 'integration');
  assert.equal((await call('', 'GET', '/v4/account', null, { Authorization: `Bearer ${personal}` })).status, 200);

  const off = await call(owner, 'POST', `/users/${u.id}/disable`);
  assert.equal(off.status, 200);
  assert.equal((await call(c, 'GET', '/me')).status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id=?').get(u.id).n, 0);
  assert.equal((await call('', 'GET', '/v4/account', null, { Authorization: `Bearer ${personal}` })).status, 401);
  assert.equal((await call('', 'GET', '/v4/account', null, { Authorization: `Bearer ${shared}` })).status, 200);
  assert.equal((await call('', 'POST', '/login', { email: u.email, password: 'member-password' })).status, 401);
  const listed = (await call(owner, 'GET', '/users')).body.find(x => x.id === u.id);
  assert.ok(listed.disabled_at > 0);
  assert.equal(listed.role_id, role.id);

  assert.equal((await call(owner, 'POST', `/users/${u.id}/enable`)).status, 200);
  assert.equal((await call(owner, 'GET', '/users')).body.find(x => x.id === u.id).disabled_at, null);
  const again = await login(u.email);
  assert.equal((await call(again, 'GET', '/me')).status, 200);
  assert.equal((await call(owner, 'POST', '/users/999999/disable')).status, 404);
});

test('журнал: изменения ролей и сотрудников пишутся в «Журнал действий»', async () => {
  const role = await newRole({ name: 'Журнальная', rights: ['deals.create'], deal_scope: 'own' });
  await call(owner, 'PATCH', `/roles/${role.id}`, { rights: ['deals.create', 'deals.delete'], deal_scope: 'all' });
  await call(owner, 'POST', '/roles', { copy_of: role.id, name: 'Журнальная 2' });
  const other = await newRole({ name: 'Журнальная 3' });
  const u = await newUser(role.id);
  await call(owner, 'PATCH', `/users/${u.id}`, { role_id: other.id });
  const group = (await call(owner, 'POST', '/user-groups', { name: 'Журнальный отдел' })).body;
  await call(owner, 'PATCH', `/users/${u.id}`, { group_id: group.id });
  await call(owner, 'POST', `/users/${u.id}/disable`);
  await call(owner, 'POST', `/users/${u.id}/enable`);
  await call(owner, 'DELETE', `/roles/${other.id}?move_to=${role.id}`);
  const events = await journal();
  const has = text =>
    assert.ok(
      events.some(e => e.includes(text)),
      `в журнале нет «${text}»: ${JSON.stringify(events)}`,
    );
  has('Роль «Журнальная» создана');
  has('Роль «Журнальная»: + Удалять сделки, видимость: свои → все');
  has('Роль «Журнальная 2» скопирована из «Журнальная»');
  has(`${u.name}: роль «Журнальная» → «Журнальная 3»`);
  has(`${u.name}: отдел`);
  has(`${u.name}: вход отключён`);
  has(`${u.name}: вход включён`);
  has('Роль «Журнальная 3» удалена, сотрудники переведены на «Журнальная»');
  // автор — тот, кто менял
  const item = (await call(owner, 'GET', '/reports/journal?types=access&limit=1')).body[0];
  assert.equal(item.user_id, ownerId);
  assert.equal(item.type, 'access');
});

test('кадровик с охватом не «все»: людей заводит, переводит и меняет только в своём отделе', async () => {
  const g1 = (await call(owner, 'POST', '/user-groups', { name: 'Отдел Г1' })).body;
  const g2 = (await call(owner, 'POST', '/user-groups', { name: 'Отдел Г2' })).body;
  const hr = await newRole({
    name: 'Кадровик отдела',
    rights: ['settings.users', 'deals.create', 'deals.edit'],
    deal_scope: 'group',
  });
  const inGroup = async (roleId, groupId) => {
    const u = await newUser(roleId);
    assert.equal((await call(owner, 'PATCH', `/users/${u.id}`, { group_id: groupId })).status, 200);
    return u;
  };
  const me = await inGroup(hr.id, g1.id);
  const c = await login(me.email);
  const peerHome = await inGroup(hr.id, g1.id);
  const peerAway = await inGroup(hr.id, g2.id);
  // заводит людей на роль в пределах своей (своя роль отдела не назначается)
  const narrow = await newRole({ name: 'Узкая отдела', rights: ['deals.create'], deal_scope: 'own' });
  const create = (email, extra) =>
    call(c, 'POST', '/users', { name: email, email, password: 'member-password', role_id: narrow.id, ...extra });

  // подставной сотрудник в чужом отделе или без отдела
  assert.deepEqual((await create('puppet1@example.test', { group_id: g2.id })).body, DENIED);
  assert.equal((await create('puppet2@example.test', {})).status, 403);
  // в своём отделе — можно
  const mine = await create('home1@example.test', { group_id: g1.id });
  assert.equal(mine.status, 201);
  // перевод в чужой отдел или из отдела — нет
  assert.deepEqual((await call(c, 'PATCH', `/users/${mine.body.id}`, { group_id: g2.id })).body, DENIED);
  assert.equal((await call(c, 'PATCH', `/users/${mine.body.id}`, { group_id: null })).status, 403);
  assert.equal(db.prepare('SELECT group_id FROM users WHERE id=?').get(mine.body.id).group_id, g1.id);
  // коллега с той же ролью в чужом отделе: ни пароль, ни отключение, ни правка, ни роль
  assert.deepEqual(
    (await call(c, 'POST', `/users/${peerAway.id}/password`, { password: 'taken-over-password' })).body,
    DENIED,
  );
  assert.equal((await call(c, 'POST', `/users/${peerAway.id}/disable`)).status, 403);
  assert.equal((await call(c, 'POST', `/users/${peerAway.id}/enable`)).status, 403);
  assert.equal((await call(c, 'PATCH', `/users/${peerAway.id}`, { name: 'Чужой' })).status, 403);
  assert.equal((await call(c, 'PATCH', `/users/${peerAway.id}`, { role_id: narrow.id })).status, 403);
  assert.equal(
    (await call('', 'POST', '/login', { email: peerAway.email, password: 'taken-over-password' })).status,
    401,
  );
  // те же действия в своём отделе — можно
  assert.equal(
    (await call(c, 'POST', `/users/${peerHome.id}/password`, { password: 'new-peer-password' })).status,
    200,
  );
  assert.equal((await call(c, 'POST', `/users/${peerHome.id}/disable`)).status, 200);
  assert.equal((await call(c, 'POST', `/users/${peerHome.id}/enable`)).status, 200);
  assert.equal((await call(c, 'PATCH', `/users/${peerHome.id}`, { name: 'Свой', role_id: narrow.id })).status, 200);
  // охват «все»: отдел не граница
  const hrAll = await newRole({
    name: 'Кадровик компании',
    rights: ['settings.users', 'deals.create', 'deals.edit'],
    deal_scope: 'all',
  });
  const cAll = await login((await inGroup(hrAll.id, g1.id)).email);
  assert.equal((await call(cAll, 'POST', `/users/${peerAway.id}/disable`)).status, 200);
  assert.equal((await call(cAll, 'PATCH', `/users/${mine.body.id}`, { group_id: g2.id })).status, 200);
});

test('журнал: записи о ролях и сотрудниках видны только с settings.users или settings.roles', async () => {
  const marker = await newRole({ name: 'Метка журнала доступа' });
  await call(owner, 'PATCH', `/roles/${marker.id}`, { rights: ['deals.create'] });
  const accessRows = async cookie => {
    const r = await call(cookie, 'GET', '/reports/journal?limit=500');
    assert.equal(r.status, 200);
    return r.body.filter(i => i.type === 'access' || ['role', 'user'].includes(i.entity_type));
  };
  const accessInSummary = async cookie => {
    const r = await call(cookie, 'GET', '/reports/journal/summary');
    assert.equal(r.status, 200);
    return r.body.users.reduce((n, u) => n + (u.by_type.access || 0), 0);
  };
  // журнал без кадровых прав: охват «все» — видны действия всех, но не записи доступа. Журнал требует see.notes
  const reader = await newRole({
    name: 'Читатель журнала',
    rights: ['reports.journal', 'see.notes'],
    deal_scope: 'all',
  });
  const cReader = await login((await newUser(reader.id)).email);
  assert.deepEqual(await accessRows(cReader), []);
  assert.equal(await accessInSummary(cReader), 0);
  assert.equal((await call(cReader, 'GET', '/reports/journal?types=access')).body.length, 0);
  // готовый «Руководитель отдела» (журнал есть, кадровых прав нет)
  const cLead = await login((await newUser((await builtin('lead')).id)).email);
  assert.deepEqual(await accessRows(cLead), []);
  assert.equal(await accessInSummary(cLead), 0);
  // с settings.users или settings.roles — видны
  for (const right of ['settings.users', 'settings.roles']) {
    const hr = await newRole({
      name: 'Журнал и ' + right,
      rights: ['reports.journal', 'see.notes', right],
      deal_scope: 'all',
    });
    const cHr = await login((await newUser(hr.id)).email);
    assert.ok(
      (await accessRows(cHr)).some(i => i.event.includes('Метка журнала доступа')),
      right,
    );
    assert.ok((await accessInSummary(cHr)) > 0, right);
  }
});
