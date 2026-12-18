// Ядро ролей перед выпуском (финальная проверка): то, что этап 1 обязан держать закрытым.
// Гостевая роль не назначается (гость — только приглашением, этап 4); «Входящие» и «Файлы» — по своим правам; перенос
// сотрудников — один раз; старые столбцы прав больше не пишутся (этап 3); объединение чужих записей не выдаёт себя;
// отключённый не становится ответственным. Всё — запросами к серверу.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'today-crm-stage1-'));
const dbPath = join(dir, 'crm.db');
process.env.DATABASE_PATH = dbPath;
process.env.UPLOAD_DIR = join(dir, 'uploads');
process.env.NODE_ENV = 'test';
const { app, db } = await import('../server/index.js');
const { legacyDuplicates } = await import('./dup-legacy.mjs');
const { hashPassword } = await import('../server/core.js');
const { createDb } = await import('../server/db.js');

const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}/api`;
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const DENIED = { error: 'Нет прав на это действие' };
// гость появляется только по приглашению; гость и сотрудник не переходят друг в друга
const BY_INVITE = { error: 'Гостя приглашают по ссылке' };
const KIND_CHANGE = { error: 'Гостя нельзя перевести в сотрудники и обратно' };
const call = async (cookie, method, path, body) => {
  const response = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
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

const setup = await call('', 'POST', '/setup', {
  name: 'Админ',
  email: 'admin@example.test',
  password: 'passphrase-for-tests',
});
const owner = setup.cookie;
const builtin = async kind => (await call(owner, 'GET', '/roles')).body.find(r => r.builtin === kind);
let roleNo = 0;
const newRole = async body => {
  const r = await call(owner, 'POST', '/roles', {
    name: `Роль ${++roleNo}`,
    kind: 'staff',
    deal_scope: 'own',
    pipeline_scope: 'all',
    rights: [],
    ...body,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
let userNo = 0;
const newUser = async roleId => {
  const email = `s${++userNo}@example.test`;
  const r = await call(owner, 'POST', '/users', {
    name: `Сотрудник ${userNo}`,
    email,
    password: 'member-password',
    role_id: roleId,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body, email };
};
const roleIdOf = id => db.prepare('SELECT role_id FROM users WHERE id=?').get(id).role_id;
const stage = db.prepare("SELECT id,pipeline_id FROM stages WHERE kind='active' ORDER BY sort_order,id LIMIT 1").get();

// роли отдела и назначенных воронок назначаются (tests/access-stage2.test.js); гость — только
// приглашением (tests/access-stage4.test.js)
test('гостевая роль не назначается: создание, смена роли, перенос', async () => {
  const later = [await builtin('guest')];
  const plain = await newRole({ name: 'Обычная', rights: ['deals.create'] });
  const holder = await newUser(plain.id);
  const doomed = await newRole({ name: 'На удаление', rights: ['deals.create'] });
  const leaving = await newUser(doomed.id);
  for (const role of later) {
    const created = await call(owner, 'POST', '/users', {
      name: 'Новый',
      email: `later-${role.id}@example.test`,
      password: 'member-password',
      role_id: role.id,
    });
    assert.deepEqual([created.status, created.body], [400, BY_INVITE], `создание с ролью «${role.name}»`);
    const changed = await call(owner, 'PATCH', `/users/${holder.id}`, { role_id: role.id });
    assert.deepEqual([changed.status, changed.body], [400, KIND_CHANGE], `смена на «${role.name}»`);
    assert.equal(roleIdOf(holder.id), plain.id);
    const moved = await call(owner, 'DELETE', `/roles/${doomed.id}?move_to=${role.id}`);
    assert.deepEqual([moved.status, moved.body], [400, KIND_CHANGE], `перенос на «${role.name}»`);
    assert.equal(roleIdOf(leaving.id), doomed.id);
  }
  // заготовки остаются в базе: они нужны следующим этапам
  assert.ok(await builtin('guest'));
  assert.ok(await builtin('lead'));
  // обычные роли назначаются, как раньше
  assert.equal((await call(owner, 'DELETE', `/roles/${doomed.id}?move_to=${plain.id}`)).status, 200);
  assert.equal(roleIdOf(leaving.id), plain.id);
});

test('«Входящие» и «Файлы» требуют своих прав раздела', async () => {
  const bare = await newRole({ name: 'Без разделов', rights: ['deals.create', 'files.upload'], deal_scope: 'all' });
  const c = await login((await newUser(bare.id)).email);
  const pid = stage.pipeline_id;
  const closed = [
    ['GET', `/inbox?pipeline_id=${pid}`],
    ['POST', '/inbox'],
    ['POST', '/inbox/999999/accept'],
    ['POST', '/inbox/999999/reject'],
    ['POST', '/inbox/999999/restore'],
    ['POST', '/inbox/999999/not-spam'],
    ['GET', '/files'],
    ['GET', '/file-targets?kind=deal'],
  ];
  for (const [method, path] of closed) {
    const r = await call(c, method, path, method === 'POST' ? {} : undefined);
    assert.deepEqual([r.status, r.body], [403, DENIED], `${method} ${path}`);
  }
  // раздел есть, а права создавать сделки нет: разбирать заявки нельзя, смотреть можно
  const viewer = await newRole({ name: 'Смотрит входящие', rights: ['section.inbox'], deal_scope: 'all' });
  const v = await login((await newUser(viewer.id)).email);
  assert.equal((await call(v, 'GET', `/inbox?pipeline_id=${pid}`)).status, 200);
  assert.deepEqual((await call(v, 'POST', '/inbox/999999/reject')).body, DENIED);
  // оба права: маршрут пропускает к обработчику (заявки нет — 404)
  const full = await newRole({
    name: 'Разбирает входящие',
    // раздел «Файлы» — с see.files
    rights: ['section.inbox', 'section.files', 'see.files', 'deals.create'],
    deal_scope: 'all',
  });
  const f = await login((await newUser(full.id)).email);
  assert.equal((await call(f, 'POST', '/inbox/999999/reject')).status, 404);
  assert.equal((await call(f, 'GET', '/files')).status, 200);
  assert.equal((await call(f, 'GET', '/file-targets?kind=deal')).status, 200);
});

test('перенос сотрудников — один раз: сотрудник без роли после перезапуска остаётся без роли и без входа', async () => {
  assert.ok(db.prepare("SELECT 1 FROM app_settings WHERE key='roles_migrated'").get(), 'отметка переноса стоит');
  // прежних столбцов прав с этапа 4 нет; сотрудник с прежним role='admin' без роли — tests/access-migrate.test.js
  const bare = db
    .prepare("INSERT INTO users (name,email,password_hash) VALUES ('Без роли','bare@example.test',?)")
    .run(hashPassword('member-password')).lastInsertRowid;
  // перезапуск: та же база открывается заново и проходит все переносы
  createDb(dbPath).close();
  assert.equal(roleIdOf(bare), null);
  const r = await call('', 'POST', '/login', { email: 'bare@example.test', password: 'member-password' });
  assert.equal(r.status, 401);
});

test('роль сотрудника удалена в обход API: ни входа, ни сессии', async () => {
  const lost = await newRole({ name: 'Исчезнет', rights: ['deals.create'] });
  const u = await newUser(lost.id);
  const cookie = await login(u.email);
  assert.equal((await call(cookie, 'GET', '/me')).status, 200);
  db.pragma('foreign_keys = OFF');
  db.prepare('DELETE FROM roles WHERE id=?').run(lost.id);
  db.pragma('foreign_keys = ON');
  createDb(dbPath).close();
  assert.equal(roleIdOf(u.id), lost.id, 'перезапуск не подставил новую роль');
  assert.equal((await call(cookie, 'GET', '/me')).status, 401);
  assert.equal((await call('', 'POST', '/login', { email: u.email, password: 'member-password' })).status, 401);
});

// этап 3: прежние столбцы прав больше не пишутся; этап 4 их удалил. Заведение, смена роли, правка
// и удаление роли работают без них: запись в прежний столбец ответила бы 500
test('без прежних столбцов прав: заведение, смена роли, правка и удаление роли', async () => {
  const LEGACY = ['role', 'deal_access', 'task_access', 'contact_access', 'company_access', 'permissions_json'];
  const legacyLeft = () =>
    db
      .prepare('PRAGMA table_info(users)')
      .all()
      .filter(c => LEGACY.includes(c.name));
  assert.deepEqual(legacyLeft(), []);
  const narrow = await newRole({ name: 'Узкая', rights: ['deals.create', 'tasks.create'] });
  const wide = await newRole({ name: 'Широкая', rights: ['deals.create', 'deals.delete'], deal_scope: 'all' });
  const u = await newUser(narrow.id);
  assert.equal((await call(owner, 'PATCH', `/users/${u.id}`, { role_id: wide.id })).status, 200);
  assert.equal(roleIdOf(u.id), wide.id);
  assert.equal((await call(owner, 'PATCH', `/roles/${wide.id}`, { rights: ['deals.create'] })).status, 200);
  const doomed = await newRole({ name: 'Удаляемая', rights: ['deals.create'] });
  const moved = await newUser(doomed.id);
  assert.equal((await call(owner, 'DELETE', `/roles/${doomed.id}?move_to=${narrow.id}`)).status, 200);
  assert.equal(roleIdOf(moved.id), narrow.id);
  const admin = await newUser((await builtin('owner')).id);
  assert.equal(roleIdOf(admin.id), (await builtin('owner')).id);
  assert.deepEqual(legacyLeft(), []);
});

test('отмена чужого объединения отвечает как несуществующего, даже если оно уже отменено', async () => {
  const roleB = await newRole({
    name: 'Объединяет',
    // объединение — с see.contact_details
    rights: ['contacts.create', 'contacts.edit', 'contacts.delete', 'see.contact_details'],
  });
  const b = await newUser(roleB.id);
  const cookieB = await login(b.email);
  const cookieA = await login((await newUser(roleB.id)).email);
  const one = (await call(cookieB, 'POST', '/contacts', { name: 'Дубль Петров', phone: '+7 900 555-44-33' })).body;
  // накопленный дубль первого (заведён до защиты от дублей)
  const two = (
    await legacyDuplicates(db, () => call(cookieB, 'POST', '/contacts', { name: 'Петров', phone: '+7 900 555-44-33' }))
  ).body;
  const merged = await call(cookieB, 'POST', '/merge', {
    kind: 'contact',
    target_id: two.id,
    source_ids: [one.id],
    values: { name: 'Петров', owner_id: b.id, phone: '+7 900 555-44-33' },
  });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  const missing = await call(cookieA, 'POST', '/merges/999999/undo');
  assert.equal(missing.status, 404);
  const foreign = await call(cookieA, 'POST', `/merges/${merged.body.id}/undo`);
  assert.deepEqual([foreign.status, foreign.body], [missing.status, missing.body]);
  assert.equal((await call(cookieB, 'POST', `/merges/${merged.body.id}/undo`)).status, 200);
  const undone = await call(cookieA, 'POST', `/merges/${merged.body.id}/undo`);
  assert.deepEqual([undone.status, undone.body], [missing.status, missing.body]);
  // своему — по-прежнему 410
  assert.equal((await call(cookieB, 'POST', `/merges/${merged.body.id}/undo`)).status, 410);
});

test('отключённого сотрудника нельзя поставить ответственным; уже стоящий остаётся', async () => {
  const role = await newRole({ name: 'Уходит', rights: ['deals.create'] });
  const gone = await newUser(role.id);
  const deal = (await call(owner, 'POST', '/deals', { name: 'Сделка ушедшего', stage_id: stage.id, owner_id: gone.id }))
    .body;
  assert.equal((await call(owner, 'POST', `/users/${gone.id}/disable`)).status, 200);
  const r = await call(owner, 'POST', '/deals', { name: 'Новая', stage_id: stage.id, owner_id: gone.id });
  assert.deepEqual([r.status, r.body], [400, { error: 'Проверьте данные сделки' }]);
  const task = await call(owner, 'POST', '/tasks', { title: 'Позвонить', owner_id: gone.id });
  assert.deepEqual([task.status, task.body], [400, { error: 'Проверьте задачу' }]);
  const contact = await call(owner, 'POST', '/contacts', { name: 'Иван', owner_id: gone.id });
  assert.deepEqual([contact.status, contact.body], [400, { error: 'Проверьте контакт' }]);
  // правка сделки, где он уже ответственный, без смены ответственного — проходит
  const kept = await call(owner, 'PATCH', `/deals/${deal.id}`, { name: 'Сделка ушедшего (правка)', owner_id: gone.id });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
});

test('роль с сотрудниками не становится гостевой правкой', async () => {
  const held = await newRole({ name: 'С сотрудником', rights: ['deals.create'] });
  await newUser(held.id);
  const r = await call(owner, 'PATCH', `/roles/${held.id}`, { kind: 'guest', rights: [], pipeline_scope: 'assigned' });
  assert.deepEqual([r.status, r.body], [400, KIND_CHANGE]);
  assert.equal(db.prepare('SELECT kind FROM roles WHERE id=?').get(held.id).kind, 'staff');
  // роль без людей — можно: гостей на неё потом приглашают
  const empty = await newRole({ name: 'Пустая будущая', rights: ['deals.create'] });
  assert.equal(
    (await call(owner, 'PATCH', `/roles/${empty.id}`, { kind: 'guest', rights: [], pipeline_scope: 'assigned' }))
      .status,
    200,
  );
});
