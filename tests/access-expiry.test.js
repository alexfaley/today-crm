// Сторож 6: срок доступа и отключение закрывают вход и сессию.
// Срок вышел посреди работы — следующий запрос гостя 401, вход отвечает так же, как на неверный пароль; отключённый
// гость и сотрудник не входят, включение и продление срока возвращают вход. Гость с вышедшим сроком остаётся в списке
// сотрудников у кадровика, но ответственным и исполнителем его не поставить. Гостя заводит настоящая ссылка
// приглашения. Ключи: отключение отзывает их насовсем, снятое у роли право api.* и вышедший
// срок усыпляют ключ, возврат права и срока — будит.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

process.env.TODAY_CRM_GUESTS = '1';
const t = await startServer('access-expiry');
const { db, call, owner, newUser } = t;

const SIGNED_OUT = { error: 'Нужен вход в систему' };
const BAD_LOGIN = { error: 'Неверный email или пароль' };
const nowSec = () => Math.floor(Date.now() / 1000);
const builtin = async kind => (await call(owner, 'GET', '/roles')).body.find(r => r.builtin === kind);

const pipe = await t.newPipeline('Воронка гостя');
const guestRole = await builtin('guest');
const ownerId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
const deal = t.newDeal('Сделка гостевой воронки', pipe.active, ownerId);

// гость по настоящей ссылке: приглашение администратора → принятие → { id, email, cookie }
let guestNo = 0;
async function inviteGuest(access = { days: 14 }) {
  const sent = await call(owner, 'POST', '/invites', { role_id: guestRole.id, pipeline_ids: [pipe.id], access });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const email = `expiry-guest${++guestNo}@example.test`;
  const accepted = await call('', 'POST', `/invite/${sent.body.token}`, {
    name: `Гость ${guestNo}`,
    email,
    password: 'member-password',
  });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  return { id: accepted.body.id, email, cookie: accepted.cookie };
}
const loginAs = (email, password = 'member-password') => call('', 'POST', '/login', { email, password });
const expire = userId => db.prepare('UPDATE users SET access_until=? WHERE id=?').run(nowSec() - 1, userId);

test('срок вышел посреди работы: следующий запрос — 401, вход — 401 «Неверный email или пароль»', async () => {
  const guest = await inviteGuest();
  // гость работает: свой профиль, доска своей воронки, сделка
  assert.equal((await call(guest.cookie, 'GET', '/me')).status, 200);
  assert.equal((await call(guest.cookie, 'GET', `/deals/board?pipeline_id=${pipe.id}`)).status, 200);
  assert.equal((await call(guest.cookie, 'GET', `/deals/${deal}`)).status, 200);
  assert.equal((await loginAs(guest.email)).status, 200, 'контроль: до срока вход открыт');

  expire(guest.id);
  // та же сессия: чтение и личная запись — 401, данных нет
  for (const [method, path, body] of [
    ['GET', '/me'],
    ['GET', `/deals/${deal}`],
    ['GET', `/deals/board?pipeline_id=${pipe.id}`],
    ['GET', '/users'],
    ['PUT', '/me/lang', { lang: '' }],
  ]) {
    const r = await call(guest.cookie, method, path, body);
    assert.deepEqual([r.status, r.body], [401, SIGNED_OUT], `${method} ${path}`);
  }
  // вход с верным паролем — тот же ответ, что с неверным: по ответу не понять, что срок вышел
  const wrong = await loginAs(guest.email, 'wrong-password');
  const right = await loginAs(guest.email);
  assert.deepEqual([right.status, right.body], [401, BAD_LOGIN]);
  assert.deepEqual([wrong.status, wrong.body], [401, BAD_LOGIN]);
  assert.equal(right.cookie, undefined, 'кука сессии не выдана');
});

test('отключённый гость и сотрудник: 401 и вход закрыт; включение открывает вход', async () => {
  const guest = await inviteGuest();
  const worker = await newUser();
  worker.cookie = (await loginAs(worker.email)).cookie;
  for (const person of [guest, worker]) {
    assert.equal((await call(person.cookie, 'GET', '/me')).status, 200, person.email);
    const off = await call(owner, 'POST', `/users/${person.id}/disable`);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    // сессии удалены: прежняя кука — 401
    const me = await call(person.cookie, 'GET', '/me');
    assert.deepEqual([me.status, me.body], [401, SIGNED_OUT], person.email);
    assert.equal(db.prepare('SELECT COUNT(*) FROM sessions WHERE user_id=?').pluck().get(person.id), 0);
    // вход с верным паролем — как с неверным
    const r = await loginAs(person.email);
    assert.deepEqual([r.status, r.body], [401, BAD_LOGIN], person.email);
    // включение — вход открыт снова
    const on = await call(owner, 'POST', `/users/${person.id}/enable`);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    const back = await loginAs(person.email);
    assert.equal(back.status, 200, person.email);
    assert.equal((await call(back.cookie, 'GET', '/me')).body.id, person.id);
  }
});

test('продление срока возвращает вход', async () => {
  const guest = await inviteGuest();
  expire(guest.id);
  assert.deepEqual((await loginAs(guest.email)).body, BAD_LOGIN);
  assert.equal((await call(guest.cookie, 'GET', '/me')).status, 401);

  const before = nowSec();
  const r = await call(owner, 'PATCH', `/users/${guest.id}`, { access_until: { days: 7 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const until = db.prepare('SELECT access_until FROM users WHERE id=?').pluck().get(guest.id);
  assert.ok(until >= before + 7 * 86400 && until <= nowSec() + 7 * 86400, String(until));
  const back = await loginAs(guest.email);
  assert.equal(back.status, 200, JSON.stringify(back.body));
  const me = await call(back.cookie, 'GET', '/me');
  assert.deepEqual([me.body.id, me.body.access_until], [guest.id, until]);
  // прежняя сессия не удалялась (срок, а не отключение) — снова действует
  assert.equal((await call(guest.cookie, 'GET', '/me')).status, 200);
});

test('гость с вышедшим сроком в справочниках сотрудников остаётся, назначить его нельзя', async () => {
  const guest = await inviteGuest();
  const task = Number(
    db
      .prepare('INSERT INTO tasks (title,deal_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)')
      .run('Задача сделки гостя', deal, ownerId, ownerId, new Date().toISOString()).lastInsertRowid,
  );
  expire(guest.id);
  // у кадровика гость в списке, со сроком
  const listed = (await call(owner, 'GET', '/users')).body.find(u => u.id === guest.id);
  assert.ok(listed, 'гость с вышедшим сроком есть в /api/users');
  assert.ok(listed.access_until < nowSec());
  // ответственный сделки, исполнитель новой задачи и задачи, массовая смена — 400, в базе прежнее
  const tries = [
    ['PATCH', `/deals/${deal}`, { owner_id: guest.id }],
    ['POST', '/deals/bulk', { ids: [deal], action: 'owner', owner_id: guest.id }],
    ['POST', '/tasks', { title: 'Гостю', deal_id: deal, owner_id: guest.id, due_at: new Date().toISOString() }],
    ['PATCH', `/tasks/${task}`, { owner_id: guest.id }],
  ];
  for (const [method, path, body] of tries) {
    const r = await call(owner, method, path, body);
    assert.equal(r.status, 400, `${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  assert.equal(db.prepare('SELECT owner_id FROM deals WHERE id=?').pluck().get(deal), ownerId);
  assert.equal(db.prepare('SELECT owner_id FROM tasks WHERE id=?').pluck().get(task), ownerId);
  assert.equal(db.prepare('SELECT COUNT(*) FROM tasks WHERE owner_id=?').pluck().get(guest.id), 0);

  // и со сроком впереди гость ответственным не становится: гость не бывает ответственным нигде — тот же ответ 400, что у отключённого
  db.prepare('UPDATE users SET access_until=? WHERE id=?').run(nowSec() + 86400, guest.id);
  for (const [method, path, body] of tries) {
    const r = await call(owner, method, path, body);
    assert.equal(r.status, 400, `действующий гость ${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) FROM tasks WHERE owner_id=?').pluck().get(guest.id), 0);
  // контроль: те же запросы с включённым сотрудником проходят — отказ выше дал именно гость, а не форма запроса
  const staff = await newUser();
  for (const [method, path, body] of tries) {
    const r = await call(owner, method, path, { ...body, owner_id: staff.id });
    assert.ok(r.status >= 200 && r.status < 300, `контроль ${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    db.prepare('UPDATE deals SET owner_id=? WHERE id=?').run(ownerId, deal);
    db.prepare('UPDATE tasks SET owner_id=? WHERE id=?').run(ownerId, task);
  }
});

test('действующий гость не ставится ответственным нигде: контакты, компании, массовые действия, заявки, триггеры', async () => {
  const guest = await inviteGuest();
  const contact = (await call(owner, 'POST', '/contacts', { name: 'Контакт для гостя' })).body;
  const company = (await call(owner, 'POST', '/companies', { name: 'Компания для гостя' })).body;
  assert.ok(contact.id && company.id);
  const lead = Number(
    db
      .prepare("INSERT INTO inbox_leads (pipeline_id,title,contact_name,status) VALUES (?,?,?,'pending')")
      .run(pipe.id, 'Заявка для гостя', 'Пётр').lastInsertRowid,
  );
  const tries = [
    ['POST', '/deals', { name: 'Сделка гостю', stage_id: pipe.active, owner_id: guest.id }],
    ['POST', '/contacts', { name: 'Новый контакт гостю', owner_id: guest.id }],
    ['PATCH', `/contacts/${contact.id}`, { name: contact.name, owner_id: guest.id }],
    ['POST', '/companies', { name: 'Новая компания гостю', owner_id: guest.id }],
    ['PATCH', `/companies/${company.id}`, { name: company.name, owner_id: guest.id }],
    ['POST', '/entities/bulk', { kind: 'contact', ids: [contact.id], action: 'owner', owner_id: guest.id }],
    ['POST', '/entities/bulk-task', { kind: 'contact', ids: [contact.id], title: 'Гостю', owner_id: guest.id }],
    [
      'POST',
      '/deals/bulk',
      { ids: [deal], action: 'task', title: 'Гостю', owner_id: guest.id, due_at: new Date().toISOString() },
    ],
    ['POST', `/inbox/${lead}/accept`, { stage_id: pipe.active, owner_id: guest.id }],
    ['POST', `/stages/${pipe.active}/triggers`, { event: 'enter', action: 'owner', config: { user_id: guest.id } }],
    [
      'POST',
      `/stages/${pipe.active}/triggers`,
      { event: 'enter', action: 'task', config: { title: 'Гостю', assignee: 'user', user_id: guest.id } },
    ],
  ];
  for (const [method, path, body] of tries) {
    const r = await call(owner, method, path, body);
    assert.equal(r.status, 400, `${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  for (const table of ['deals', 'tasks', 'contacts', 'companies'])
    assert.equal(db.prepare(`SELECT COUNT(*) FROM ${table} WHERE owner_id=?`).pluck().get(guest.id), 0, table);
  assert.equal(db.prepare('SELECT status FROM inbox_leads WHERE id=?').pluck().get(lead), 'pending');
  // гость, оказавшийся ответственным правкой базы, не остаётся и при правке без смены ответственного
  db.prepare('UPDATE contacts SET owner_id=? WHERE id=?').run(guest.id, contact.id);
  const kept = await call(owner, 'PATCH', `/contacts/${contact.id}`, { name: 'Переименован', owner_id: guest.id });
  assert.equal(kept.status, 400, JSON.stringify(kept.body));
  db.prepare('UPDATE contacts SET owner_id=? WHERE id=?').run(ownerId, contact.id);
  // контроль: те же запросы с включённым сотрудником проходят
  const staff = await newUser();
  for (const [method, path, body] of tries.filter(([, path]) => !path.startsWith('/inbox'))) {
    const config = body.config ? { ...body.config, user_id: staff.id } : undefined;
    const r = await call(owner, method, path, { ...body, owner_id: staff.id, ...(config ? { config } : {}) });
    assert.ok(r.status >= 200 && r.status < 300, `контроль ${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const accepted = await call(owner, 'POST', `/inbox/${lead}/accept`, { stage_id: pipe.active, owner_id: staff.id });
  assert.ok(accepted.status >= 200 && accepted.status < 300, `контроль заявки: ${accepted.status}`);
});

// Ключи: личный ключ действует, пока не отозван, сотрудник включён и в сроке, а роль даёт
// право его вида
const DEAD_KEY = { error: 'Ключ не действует' };
const byKey = (token, path = '/me') => call('', 'GET', path, undefined, { Authorization: `Bearer ${token}` });
async function keyedUser(rights = ['api.mcp']) {
  const role = await t.newRole({ name: `Ключи ${Math.random()}`, rights });
  const user = await newUser(role.id);
  const cookie = (await loginAs(user.email)).cookie;
  const made = await call(cookie, 'POST', '/me/keys', { kind: 'mcp', name: 'Агент' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const me = await byKey(made.body.token);
  assert.deepEqual([me.status, me.body.id], [200, user.id], 'контроль: ключ работает');
  return { user, role, cookie, token: made.body.token, keyId: made.body.id };
}
const revokedAt = id => db.prepare('SELECT revoked_at FROM api_keys WHERE id=?').pluck().get(id);

test('ключ: отключение — 401 и ключ отозван; включение ключ не оживляет', async () => {
  const k = await keyedUser();
  assert.equal((await call(owner, 'POST', `/users/${k.user.id}/disable`)).status, 200);
  const r = await byKey(k.token);
  assert.deepEqual([r.status, r.body], [401, DEAD_KEY]);
  assert.ok(revokedAt(k.keyId), 'ключ отозван');
  assert.equal((await call(owner, 'POST', `/users/${k.user.id}/enable`)).status, 200);
  const again = await byKey(k.token);
  assert.deepEqual([again.status, again.body], [401, DEAD_KEY]);
  // контроль: после включения сотрудник входит паролем
  assert.equal((await loginAs(k.user.email)).status, 200);
});

test('ключ: у роли сняли api.mcp — 401; вернули — 200', async () => {
  const k = await keyedUser(['api.mcp', 'deals.create']);
  const off = await call(owner, 'PATCH', `/roles/${k.role.id}`, { rights: ['deals.create'] });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  for (const path of ['/me', '/deals?pipeline_id=' + pipe.id]) {
    const r = await byKey(k.token, path);
    assert.equal(r.status, 401, path);
  }
  assert.deepEqual((await byKey(k.token)).body, DEAD_KEY);
  assert.equal(revokedAt(k.keyId), null, 'ключ спит, но не отозван');
  const on = await call(owner, 'PATCH', `/roles/${k.role.id}`, { rights: ['api.mcp', 'deals.create'] });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  const back = await byKey(k.token);
  assert.deepEqual([back.status, back.body.id], [200, k.user.id]);
});

test('ключ: отозван — 401; роль сменили на роль без api.mcp — 401', async () => {
  const revoked = await keyedUser();
  assert.equal((await call(revoked.cookie, 'DELETE', `/me/keys/${revoked.keyId}`)).status, 200);
  const r = await byKey(revoked.token);
  assert.deepEqual([r.status, r.body], [401, DEAD_KEY]);

  const moved = await keyedUser();
  const plain = await t.newRole({ name: 'Без ключей для смены', rights: ['deals.create'] });
  await t.setRole(moved.user.id, plain.id);
  const m = await byKey(moved.token);
  assert.deepEqual([m.status, m.body], [401, DEAD_KEY]);
  // вышедший срок доступа усыпляет ключ, продлённый — будит
  const late = await keyedUser();
  expire(late.user.id);
  assert.deepEqual((await byKey(late.token)).body, DEAD_KEY);
  db.prepare('UPDATE users SET access_until=NULL WHERE id=?').run(late.user.id);
  assert.equal((await byKey(late.token)).status, 200);
});
