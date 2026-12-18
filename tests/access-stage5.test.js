// Права, личные ключи: ключи сотрудника в базе и API — выпуск, список, отзыв,
// предел в 5 действующих, отзыв кадровиком, общие ключи без изменений.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startServer } from './access-helpers.mjs';

const t = await startServer('access-stage5');
const { db, call, login, owner, newRole, newUser } = t;

const DENIED = { error: 'Нет прав на это действие' };
const NOT_FOUND = { error: 'Ключ не найден' };
const BAD_NAME = { error: 'Проверьте название ключа' };
const LIMIT = { error: 'Не больше 5 действующих ключей' };

const mcpRole = await newRole({ name: 'Только MCP', rights: ['api.mcp'] });
const bothRole = await newRole({ name: 'MCP и API', rights: ['api.mcp', 'api.personal'] });
const plainRole = await newRole({ name: 'Без ключей', rights: ['deals.create'] });
const hrRole = await newRole({
  name: 'Кадровик ключей',
  deal_scope: 'group',
  rights: ['settings.users', 'api.mcp', 'api.personal'],
});

const cookieOf = async user => login(user.email);
const issue = (cookie, body) => call(cookie, 'POST', '/me/keys', body);
const sha = value => createHash('sha256').update(value).digest('hex');

test('выпуск: менеджер с api.mcp выпускает ключ MCP; личный ключ API без api.personal — 403', async () => {
  const user = await newUser(mcpRole.id);
  const cookie = await cookieOf(user);
  const made = await issue(cookie, { kind: 'mcp', name: 'Ноутбук' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(Object.keys(made.body).sort(), ['id', 'kind', 'name', 'prefix', 'token']);
  assert.equal(made.body.kind, 'mcp');
  assert.equal(made.body.name, 'Ноутбук');
  assert.match(made.body.token, /^tcrm_[A-Za-z0-9_-]{43}$/);
  const row = db.prepare('SELECT user_id,kind,scopes_json FROM api_keys WHERE id=?').get(made.body.id);
  assert.deepEqual(row, { user_id: user.id, kind: 'mcp', scopes_json: '[]' });

  const denied = await issue(cookie, { kind: 'personal', name: 'Скрипт' });
  assert.deepEqual([denied.status, denied.body], [403, DENIED]);

  const noRights = await cookieOf(await newUser(plainRole.id));
  for (const kind of ['mcp', 'personal']) {
    const r = await issue(noRights, { kind, name: 'Чужой' });
    assert.deepEqual([r.status, r.body], [403, DENIED], kind);
  }
  assert.equal((await call(noRights, 'GET', '/me/keys')).status, 403);

  const bad = [
    { kind: 'mcp', name: '' },
    { kind: 'mcp', name: '   ' },
    { kind: 'mcp', name: 'я'.repeat(121) },
    { kind: 'mcp' },
    { kind: 'constructor', name: 'Х' },
    { kind: '__proto__', name: 'Х' },
  ];
  for (const body of bad) {
    const r = await issue(cookie, body);
    assert.deepEqual([r.status, r.body], [400, BAD_NAME], JSON.stringify(body).slice(0, 40));
  }
  const kind = await issue(cookie, { kind: 'integration', name: 'Не тот вид' });
  assert.equal(kind.status, 400);
});

test('ключ показывается один раз: в списке нет token, в базе sha256', async () => {
  const user = await newUser(bothRole.id);
  const cookie = await cookieOf(user);
  const made = await issue(cookie, { kind: 'personal', name: 'Скрипт' });
  assert.equal(made.status, 201);
  const list = await call(cookie, 'GET', '/me/keys');
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 1);
  assert.deepEqual(Object.keys(list.body[0]).sort(), [
    'created_at',
    'id',
    'kind',
    'last_used_at',
    'name',
    'prefix',
    'revoked_at',
  ]);
  assert.ok(!JSON.stringify(list.body).includes(made.body.token));
  assert.equal(list.body[0].prefix, made.body.token.slice(0, 13));
  const row = db.prepare('SELECT token_hash FROM api_keys WHERE id=?').get(made.body.id);
  assert.equal(row.token_hash, sha(made.body.token));
  // новые сверху, чужие ключи в списке не видны
  const second = await issue(cookie, { kind: 'mcp', name: 'Второй' });
  const again = await call(cookie, 'GET', '/me/keys');
  assert.deepEqual(
    again.body.map(k => k.id),
    [second.body.id, made.body.id],
  );
  const other = await cookieOf(await newUser(bothRole.id));
  assert.deepEqual((await call(other, 'GET', '/me/keys')).body, []);
});

test('не больше 5 действующих личных ключей; отозванные не считаются', async () => {
  const cookie = await cookieOf(await newUser(bothRole.id));
  const ids = [];
  for (let i = 1; i <= 5; i++) {
    const r = await issue(cookie, { kind: i % 2 ? 'mcp' : 'personal', name: `Ключ ${i}` });
    assert.equal(r.status, 201, String(i));
    ids.push(r.body.id);
  }
  const sixth = await issue(cookie, { kind: 'mcp', name: 'Шестой' });
  assert.deepEqual([sixth.status, sixth.body], [400, LIMIT]);
  const del = await call(cookie, 'DELETE', `/me/keys/${ids[0]}`);
  assert.equal(del.status, 200);
  const again = await issue(cookie, { kind: 'mcp', name: 'Шестой' });
  assert.equal(again.status, 201);
  // пока ключей 5, но отозванный остаётся в списке
  const list = await call(cookie, 'GET', '/me/keys');
  assert.equal(list.body.length, 6);
  assert.ok(list.body.find(k => k.id === ids[0]).revoked_at);
});

test('чужой ключ не отозвать — 404; кадровик отзывает все ключи сотрудника своего отдела, чужого — 403', async () => {
  const groupA = t.newGroup('Отдел ключей А');
  const groupB = t.newGroup('Отдел ключей Б');
  const hr = await newUser(hrRole.id);
  t.setGroup(hr.id, groupA);
  const mine = await newUser(bothRole.id);
  t.setGroup(mine.id, groupA);
  const foreign = await newUser(bothRole.id);
  t.setGroup(foreign.id, groupB);
  const mineCookie = await cookieOf(mine);
  const foreignCookie = await cookieOf(foreign);
  const k1 = await issue(mineCookie, { kind: 'mcp', name: 'Один' });
  const k2 = await issue(mineCookie, { kind: 'personal', name: 'Два' });
  const f1 = await issue(foreignCookie, { kind: 'mcp', name: 'Чужой' });

  // чужой и несуществующий — одинаково 404; сам ключ остаётся действующим
  for (const id of [f1.body.id, 999999]) {
    const r = await call(mineCookie, 'DELETE', `/me/keys/${id}`);
    assert.deepEqual([r.status, r.body], [404, NOT_FOUND], String(id));
  }
  assert.equal(db.prepare('SELECT revoked_at FROM api_keys WHERE id=?').pluck().get(f1.body.id), null);
  // общий ключ интеграции через «мои ключи» не отозвать
  const shared = await call(owner, 'POST', '/integrations/keys', { name: 'Общий', scopes: ['crm:read'] });
  const sharedTry = await call(mineCookie, 'DELETE', `/me/keys/${shared.body.id}`);
  assert.deepEqual([sharedTry.status, sharedTry.body], [404, NOT_FOUND]);
  // уже отозванный — тоже 404
  const done = await call(mineCookie, 'DELETE', `/me/keys/${k2.body.id}`);
  assert.equal(done.status, 200);
  assert.equal((await call(mineCookie, 'DELETE', `/me/keys/${k2.body.id}`)).status, 404);

  const hrCookie = await cookieOf(hr);
  const ok = await call(hrCookie, 'POST', `/users/${mine.id}/revoke-keys`);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body, { revoked: 1 }); // k2 уже отозван, действовал один k1
  assert.ok(db.prepare('SELECT revoked_at FROM api_keys WHERE id=?').pluck().get(k1.body.id));
  const denied = await call(hrCookie, 'POST', `/users/${foreign.id}/revoke-keys`);
  assert.deepEqual([denied.status, denied.body], [403, DENIED]);
  assert.equal(db.prepare('SELECT revoked_at FROM api_keys WHERE id=?').pluck().get(f1.body.id), null);
  // без права settings.users — 403; чужие ключи кадровик не видит
  const plain = await call(mineCookie, 'POST', `/users/${foreign.id}/revoke-keys`);
  assert.deepEqual([plain.status, plain.body], [403, DENIED]);
  assert.equal((await call(hrCookie, 'POST', '/users/999999/revoke-keys')).status, 404);
});

test('общие ключи: список «Интеграций» без личных, предел 50 считает только общие', async () => {
  const user = await newUser(bothRole.id);
  const cookie = await cookieOf(user);
  const personal = await issue(cookie, { kind: 'mcp', name: 'Личный' });
  const shared = await call(owner, 'POST', '/integrations/keys', { name: 'Общий список', scopes: ['crm:read'] });
  assert.equal(shared.status, 201);
  assert.equal(db.prepare('SELECT kind FROM api_keys WHERE id=?').pluck().get(shared.body.id), 'integration');
  const list = await call(owner, 'GET', '/integrations/keys');
  assert.ok(list.body.some(k => k.id === shared.body.id));
  assert.ok(!list.body.some(k => k.id === personal.body.id));
  // доводим общих до 50 при наличии личных: личные не мешают, 51-й — отказ
  const active = () =>
    db.prepare('SELECT COUNT(*) FROM api_keys WHERE user_id IS NULL AND revoked_at IS NULL').pluck().get();
  while (active() < 49) {
    const r = await call(owner, 'POST', '/integrations/keys', { name: 'Заполнение', scopes: ['crm:read'] });
    assert.equal(r.status, 201);
  }
  const fifty = await call(owner, 'POST', '/integrations/keys', { name: 'Пятидесятый', scopes: ['crm:read'] });
  assert.equal(fifty.status, 201, 'личные ключи не входят в предел');
  const over = await call(owner, 'POST', '/integrations/keys', { name: 'Лишний', scopes: ['crm:read'] });
  assert.equal(over.status, 400);
  // отзыв общего через интеграции не трогает личные; личный через интеграции не отозвать
  const wrong = await call(owner, 'DELETE', `/integrations/keys/${personal.body.id}`);
  assert.equal(wrong.status, 404);
});

test('журнал: выпуск и отзыв ключа — строки в истории сотрудника, значения ключа нет', async () => {
  const user = await newUser(bothRole.id);
  const cookie = await cookieOf(user);
  const made = await issue(cookie, { kind: 'mcp', name: 'Ноутбук' });
  const del = await call(cookie, 'DELETE', `/me/keys/${made.body.id}`);
  assert.equal(del.status, 200);
  const personal = await issue(cookie, { kind: 'personal', name: 'Скрипт' });
  const rows = db
    .prepare("SELECT event FROM access_activity WHERE target_type='user' AND target_id=? ORDER BY id")
    .pluck()
    .all(user.id);
  assert.ok(
    rows.some(e => e.includes('ключ MCP «Ноутбук» выпущен')),
    rows.join('|'),
  );
  assert.ok(
    rows.some(e => e.includes('ключ MCP «Ноутбук» отозван')),
    rows.join('|'),
  );
  assert.ok(
    rows.some(e => e.includes('ключ API «Скрипт» выпущен')),
    rows.join('|'),
  );
  // массовый отзыв кадровиком
  const revoked = await call(owner, 'POST', `/users/${user.id}/revoke-keys`);
  assert.deepEqual(revoked.body, { revoked: 1 });
  const history = await call(owner, 'GET', `/access-history?type=user&id=${user.id}`);
  assert.equal(history.status, 200);
  assert.ok(history.body.some(h => h.text.includes('личные ключи отозваны: 1')));
  const all = JSON.stringify(db.prepare('SELECT * FROM access_activity').all()) + JSON.stringify(history.body);
  for (const token of [made.body.token, personal.body.token]) {
    assert.ok(!all.includes(token));
    assert.ok(!all.includes(sha(token)));
  }
});

test('роль потеряла api.*: ключ спит, но владелец его отзывает (200), список закрыт (403), чужой — 404', async () => {
  const role = await newRole({ name: 'Потеряет MCP', rights: ['api.mcp'] });
  const user = await newUser(role.id);
  const other = await newUser(bothRole.id);
  const cookie = await cookieOf(user);
  const made = await issue(cookie, { kind: 'mcp', name: 'Утёкший' });
  const foreign = await issue(await cookieOf(other), { kind: 'mcp', name: 'Чужой' });
  const patched = await call(owner, 'PATCH', `/roles/${role.id}`, { rights: ['deals.create'] });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.deepEqual(
    [
      (await call(cookie, 'GET', '/me/keys')).status,
      (await call(cookie, 'POST', '/me/keys', { kind: 'mcp', name: 'Н' })).status,
    ],
    [403, 403],
  );
  const miss = await call(cookie, 'DELETE', `/me/keys/${foreign.body.id}`);
  assert.deepEqual([miss.status, miss.body], [404, NOT_FOUND]);
  const del = await call(cookie, 'DELETE', `/me/keys/${made.body.id}`);
  assert.equal(del.status, 200);
  assert.ok(db.prepare('SELECT revoked_at FROM api_keys WHERE id=?').pluck().get(made.body.id));
});

// Вход по личному ключу в обычные маршруты. Ключ — второй способ войти: ровно права роли
// сотрудника, те же ответы, что у его браузера; заголовок Bearer решает вход, куки в таком запросе не читаются.
const DEAD_KEY = { error: 'Ключ не действует' };
const SHARED_ONLY = { error: 'Этот ключ — для /api/v1 и /api/v4' };
const bearer = token => ({ Authorization: `Bearer ${token}` });
const byKey = (token, method, path, body, cookie = '') => call(cookie, method, path, body, bearer(token));
const managerRole = await newRole({
  name: 'Менеджер с MCP',
  deal_scope: 'own',
  rights: ['api.mcp', 'api.personal', 'deals.edit', 'deals.create'],
});
const keyPipe = await t.newPipeline('Воронка ключей');
const ownerId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
const newTask = (title, dealId, userId) =>
  db
    .prepare('INSERT INTO tasks (title,deal_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)')
    .run(title, dealId, userId, userId, new Date().toISOString());
// сотрудник роли менеджера, его кука и ключ нужного вида
async function keyed(kind = 'mcp', roleId = managerRole.id) {
  const user = await newUser(roleId);
  const cookie = await cookieOf(user);
  const made = await issue(cookie, { kind, name: 'Агент' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { user, cookie, token: made.body.token, keyId: made.body.id };
}

test('ключ MCP менеджера: /api/me — он сам, /api/deals — только его сделки, как в браузере', async () => {
  const { currentVia } = await import('../server/db.js');
  const me = await keyed('mcp');
  const other = await newUser(managerRole.id);
  const mine = t.newDeal('Сделка владельца ключа', keyPipe.active, me.user.id);
  const foreign = t.newDeal('Чужая сделка', keyPipe.active, other.id);
  t.newDeal('Сделка админа', keyPipe.active, ownerId);
  newTask('Моя задача', mine, me.user.id);
  newTask('Чужая задача', foreign, other.id);

  for (const path of ['/me', `/deals?pipeline_id=${keyPipe.id}`, '/tasks']) {
    const viaKey = await byKey(me.token, 'GET', path);
    assert.equal(currentVia(), 'mcp', 'источник запроса по ключу MCP');
    const viaSession = await call(me.cookie, 'GET', path);
    assert.equal(currentVia(), null, 'запрос по сессии источник сбрасывает');
    assert.equal(viaKey.status, 200, `${path}: ${JSON.stringify(viaKey.body).slice(0, 80)}`);
    assert.deepEqual(viaKey.body, viaSession.body, path);
  }
  assert.equal((await byKey(me.token, 'GET', '/me')).body.id, me.user.id);
  const deals = (await byKey(me.token, 'GET', `/deals?pipeline_id=${keyPipe.id}`)).body;
  const ids = (Array.isArray(deals) ? deals : deals.items).map(d => d.id);
  assert.deepEqual(ids, [mine]);
  assert.equal((await byKey(me.token, 'GET', `/deals/${foreign}`)).status, 404);
  // ключ API — тот же вход, источник «api»
  const api = await keyed('personal');
  assert.equal((await byKey(api.token, 'GET', '/me')).body.id, api.user.id);
  assert.equal(currentVia(), 'api');
});

test('запись по ключу: смена этапа своей сделки — 200; чужой — 404; удаление без deals.delete — 403', async () => {
  const me = await keyed('mcp');
  const other = await newUser(managerRole.id);
  const mine = t.newDeal('Моя для этапа', keyPipe.active, me.user.id);
  const foreign = t.newDeal('Чужая для этапа', keyPipe.active, other.id);
  const stage = db
    .prepare("SELECT id FROM stages WHERE pipeline_id=? AND kind='active' AND id<>? ORDER BY sort_order,id")
    .pluck()
    .get(keyPipe.id, keyPipe.active);
  assert.ok(stage, 'второй рабочий этап');

  const moved = await byKey(me.token, 'PATCH', `/deals/${mine}`, { stage_id: stage });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const row = db.prepare('SELECT stage_id,updated_by FROM deals WHERE id=?').get(mine);
  assert.deepEqual(row, { stage_id: stage, updated_by: me.user.id }, 'автор правки — владелец ключа');

  const hidden = await byKey(me.token, 'PATCH', `/deals/${foreign}`, { stage_id: stage });
  assert.equal(hidden.status, 404, JSON.stringify(hidden.body));
  const missing = await byKey(me.token, 'PATCH', '/deals/99999999', { stage_id: stage });
  assert.deepEqual(hidden.body, missing.body, 'невидимая — как несуществующая');
  assert.equal(db.prepare('SELECT stage_id FROM deals WHERE id=?').pluck().get(foreign), keyPipe.active);

  const del = await byKey(me.token, 'DELETE', `/deals/${mine}`);
  assert.deepEqual([del.status, del.body], [403, DENIED]);
  assert.equal(db.prepare('SELECT deleted_at FROM deals WHERE id=?').pluck().get(mine), null);
});

test('общий ключ в обычном маршруте — 401 «Этот ключ — для /api/v1 и /api/v4»', async () => {
  // общих ключей уже 50 (тест предела выше) — заводим прямо в базе, как ключ «Интеграций»
  const { newKeyToken, keyPrefix } = await import('../server/integrations/api-keys.js');
  const token = newKeyToken();
  db.prepare(
    "INSERT INTO api_keys (name,token_hash,prefix,scopes_json,kind) VALUES ('Общий для входа',?,?,'[\"crm:read\"]','integration')",
  ).run(sha(token), keyPrefix(token));
  const shared = { body: { token } };
  for (const [method, path] of [
    ['GET', '/me'],
    ['GET', `/deals?pipeline_id=${keyPipe.id}`],
    ['POST', '/deals'],
  ]) {
    const r = await byKey(shared.body.token, method, path, method === 'POST' ? { name: 'Х' } : undefined);
    assert.deepEqual([r.status, r.body], [401, SHARED_ONLY], `${method} ${path}`);
  }
  // в /api/v4 общий ключ работает, как раньше
  assert.equal((await byKey(shared.body.token, 'GET', '/v4/account')).status, 200);
});

test('выдуманный Bearer: /api/login с верным паролем — 401 «Ключ не действует», сессия не создана', async () => {
  const user = await newUser(managerRole.id);
  const sessions = () => db.prepare('SELECT COUNT(*) FROM sessions WHERE user_id=?').pluck().get(user.id);
  const before = sessions();
  const fake = 'tcrm_' + 'A'.repeat(43);
  const headers = [
    bearer(fake),
    bearer('ocrm_' + 'B'.repeat(43)),
    bearer('short-key'),
    bearer('tcrm_' + 'A'.repeat(42) + '!'),
    { Authorization: 'Bearer' },
    { Authorization: 'bearer ' + fake },
  ];
  for (const h of headers) {
    const r = await call('', 'POST', '/login', { email: user.email, password: 'member-password' }, h);
    assert.deepEqual([r.status, r.body], [401, DEAD_KEY], h.Authorization);
    assert.equal(r.cookie, undefined, 'кука сессии не выдана');
    for (const path of ['/status', '/me', '/v4/account', '/v1/leads', '/no-such-route']) {
      const g = await call('', 'GET', path, undefined, h);
      assert.deepEqual([g.status, g.body], [401, DEAD_KEY], `${h.Authorization} ${path}`);
    }
  }
  assert.equal(sessions(), before);
  // отозванный ключ — так же
  const me = await keyed('mcp');
  await call(me.cookie, 'DELETE', `/me/keys/${me.keyId}`);
  const r = await call('', 'POST', '/login', { email: user.email, password: 'member-password' }, bearer(me.token));
  assert.deepEqual([r.status, r.body], [401, DEAD_KEY]);
  // заголовок другой схемы (Basic от Caddy) вход не решает: обычный вход работает
  const basic = await call(
    '',
    'POST',
    '/login',
    { email: user.email, password: 'member-password' },
    {
      Authorization: 'Basic dXNlcjpwYXNz',
    },
  );
  assert.equal(basic.status, 200);
  assert.equal(
    (await call(basic.cookie, 'GET', '/me', undefined, { Authorization: 'Basic dXNlcjpwYXNz' })).status,
    200,
  );
});

test('Bearer и куки вместе: решает ключ', async () => {
  const me = await keyed('mcp');
  const mine = t.newDeal('Сделка для пары', keyPipe.active, me.user.id);
  const adminDeal = t.newDeal('Сделка админа для пары', keyPipe.active, ownerId);
  const r = await byKey(me.token, 'GET', `/deals?pipeline_id=${keyPipe.id}`, undefined, owner);
  assert.equal(r.status, 200);
  const ids = (Array.isArray(r.body) ? r.body : r.body.items).map(d => d.id);
  assert.ok(ids.includes(mine));
  assert.ok(!ids.includes(adminDeal), 'сделки администратора по куке не видны');
  assert.equal((await byKey(me.token, 'GET', '/me', undefined, owner)).body.id, me.user.id);
  // мёртвый ключ с живой кукой администратора — 401, кука не спасает
  const dead = await byKey('tcrm_' + 'C'.repeat(43), 'GET', '/me', undefined, owner);
  assert.deepEqual([dead.status, dead.body], [401, DEAD_KEY]);
  // выход по ключу не трогает сессию из куки и не падает
  const out = await byKey(me.token, 'POST', '/logout', undefined, owner);
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal((await call(owner, 'GET', '/me')).status, 200, 'сессия администратора жива');
});

test('отметка использования — не чаще раза в минуту', async () => {
  const me = await keyed('mcp');
  const used = () => db.prepare('SELECT last_used_at FROM api_keys WHERE id=?').pluck().get(me.keyId);
  assert.equal(used(), null);
  assert.equal((await byKey(me.token, 'GET', '/me')).status, 200);
  assert.ok(used(), 'первый запрос ставит отметку');
  const recent = db.prepare("SELECT datetime('now','-30 seconds')").pluck().get();
  db.prepare('UPDATE api_keys SET last_used_at=? WHERE id=?').run(recent, me.keyId);
  assert.equal((await byKey(me.token, 'GET', '/me')).status, 200);
  assert.equal(used(), recent, 'полминуты назад — отметка не меняется');
  const old = db.prepare("SELECT datetime('now','-2 minutes')").pluck().get();
  db.prepare('UPDATE api_keys SET last_used_at=? WHERE id=?').run(old, me.keyId);
  assert.equal((await byKey(me.token, 'GET', '/me')).status, 200);
  assert.ok(used() > old, 'две минуты назад — отметка обновлена');
});

// Адреса сравниваются с учётом регистра — /API/… не обходит ворота ключа, проверку Origin,
// предел частоты и no-store (Express по умолчанию сравнивает маршруты без учёта регистра)
test('ворота без обхода регистром: /API/login с выдуманным Bearer не входит, /API/… по ключу данных не отдаёт', async () => {
  const user = await newUser(managerRole.id);
  const sessions = () => db.prepare('SELECT COUNT(*) FROM sessions WHERE user_id=?').pluck().get(user.id);
  const before = sessions();
  const root = t.base.replace(/\/api$/, '');
  const fake = 'tcrm_' + 'D'.repeat(43);
  for (const prefix of ['/API', '/Api', '/aPi']) {
    const r = await fetch(root + prefix + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bearer(fake) },
      body: JSON.stringify({ email: user.email, password: 'member-password' }),
    });
    await r.arrayBuffer();
    assert.notEqual(r.status, 200, prefix);
    assert.equal(r.headers.get('set-cookie'), null, `${prefix}: кука сессии не выдана`);
  }
  assert.equal(sessions(), before, 'сессия не создана');
  // действующий ключ: маршруты /api под другим регистром не находятся — ни данных, ни записи
  const me = await keyed('mcp');
  const mine = t.newDeal('Сделка для регистра', keyPipe.active, me.user.id);
  for (const [method, path, body] of [
    ['POST', '/API/me/keys', { kind: 'mcp', name: 'Двойник' }],
    ['PATCH', `/API/deals/${mine}`, { name: 'Переименована' }],
    ['PUT', '/Api/me/lang', { lang: 'en' }],
  ]) {
    const r = await fetch(root + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...bearer(me.token) },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    assert.equal(r.status, 404, `${method} ${path}: ${r.status} ${text.slice(0, 80)}`);
    assert.ok(!text.includes(me.user.email), `${method} ${path}`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) FROM api_keys WHERE user_id=?').pluck().get(me.user.id), 1);
  assert.equal(db.prepare('SELECT name FROM deals WHERE id=?').pluck().get(mine), 'Сделка для регистра');
});

// Решение контроллера 8: ключ не выпускает ключи и не меняет свой пароль — иначе утёкший ключ размножается и
// перехватывает учётную запись. Только из браузера; отозвать свой ключ по ключу можно
test('выпуск ключа и смена своего пароля — только из браузера; по ключу 403, по сессии работает', async () => {
  const BROWSER_ONLY = { error: 'Это действие — только из браузера' };
  const me = await keyed('mcp');
  const keys = () => db.prepare('SELECT COUNT(*) FROM api_keys WHERE user_id=?').pluck().get(me.user.id);
  const hash = () => db.prepare('SELECT password_hash FROM users WHERE id=?').pluck().get(me.user.id);
  const keysBefore = keys(),
    hashBefore = hash();
  for (const kind of ['mcp', 'personal']) {
    const r = await byKey(me.token, 'POST', '/me/keys', { kind, name: 'Двойник' });
    assert.deepEqual([r.status, r.body], [403, BROWSER_ONLY], kind);
  }
  assert.equal(keys(), keysBefore, 'ключ не выпущен');
  const change = { current: 'member-password', next: 'new-password-by-key' };
  const own = await byKey(me.token, 'POST', '/me/password', change);
  assert.deepEqual([own.status, own.body], [403, BROWSER_ONLY]);
  assert.equal(hash(), hashBefore, 'пароль не сменился');

  // администратор по ключу: свой пароль через окно сотрудника — тоже 403; чужой — тоже 403 (настройки сотрудников по
  // ключу только читаются, решение контроллера 9)
  const adminKey = await issue(owner, { kind: 'mcp', name: 'Агент админа' });
  assert.equal(adminKey.status, 201);
  const ownerHash = () => db.prepare('SELECT password_hash FROM users WHERE id=?').pluck().get(ownerId);
  const ownerBefore = ownerHash();
  const self = await byKey(adminKey.body.token, 'POST', `/users/${ownerId}/password`, { password: 'admin-by-key-1' });
  assert.deepEqual([self.status, self.body], [403, BROWSER_ONLY]);
  assert.equal(ownerHash(), ownerBefore);
  const other = await newUser(managerRole.id);
  const otherHash = db.prepare('SELECT password_hash FROM users WHERE id=?').pluck().get(other.id);
  const hr = await byKey(adminKey.body.token, 'POST', `/users/${other.id}/password`, { password: 'set-by-admin-key' });
  assert.deepEqual([hr.status, hr.body], [403, BROWSER_ONLY]);
  assert.equal(db.prepare('SELECT password_hash FROM users WHERE id=?').pluck().get(other.id), otherHash);
  await call(owner, 'DELETE', `/me/keys/${adminKey.body.id}`);

  // свой ключ по ключу отозвать можно
  const second = await issue(me.cookie, { kind: 'mcp', name: 'Второй' });
  assert.equal(second.status, 201, 'по сессии ключ выпускается');
  const revoked = await byKey(me.token, 'DELETE', `/me/keys/${second.body.id}`);
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  // по сессии смена пароля работает
  const bySession = await call(me.cookie, 'POST', '/me/password', change);
  assert.equal(bySession.status, 200, JSON.stringify(bySession.body));
  assert.notEqual(hash(), hashBefore);
});

// Решение контроллера 9: настройки CRM (сотрудники, роли, интеграции, обслуживание) по ключу только читаются —
// утёкший ключ администратора не заводит себе сотрудника, общий ключ, не меняет чужие пароли, почту и роли
const BROWSER_ONLY_BODY = { error: 'Это действие — только из браузера' };
const ADMIN_RIGHTS = ['settings.users', 'settings.roles', 'settings.integrations', 'settings.maintenance'];

test('настройки CRM по ключу — только чтение: запись 403, чтение 200, из браузера запись работает', async () => {
  const made = await issue(owner, { kind: 'mcp', name: 'Агент админа для настроек' });
  assert.equal(made.status, 201);
  const key = made.body.token;
  const count = table => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
  const target = await newUser(managerRole.id);
  const role = await newRole({ name: 'Роль для правки по ключу', rights: ['deals.create'] });
  const users = count('users'),
    keys = count('api_keys'),
    roles = count('roles');

  const writes = [
    ['POST', '/users', { name: 'Тайный', email: 'secret@example.test', password: 'member-password', role_id: role.id }],
    ['PATCH', `/users/${ownerId}`, { email: 'taken@example.test' }],
    ['PATCH', `/users/${target.id}`, { name: 'Переименован' }],
    ['POST', `/users/${target.id}/password`, { password: 'chosen-by-key' }],
    ['POST', `/users/${target.id}/revoke-keys`],
    ['POST', '/integrations/keys', { name: 'Общий по ключу', scopes: ['crm:read'] }],
    ['POST', '/roles', { name: 'Роль по ключу', kind: 'staff', rights: [], deal_scope: 'own', pipeline_scope: 'all' }],
    ['PATCH', `/roles/${role.id}`, { rights: ['settings.users'] }],
    ['DELETE', `/roles/${role.id}`],
  ];
  for (const [method, path, body] of writes) {
    const r = await byKey(key, method, path, body);
    assert.deepEqual([r.status, r.body], [403, BROWSER_ONLY_BODY], `${method} ${path}`);
  }
  assert.deepEqual([count('users'), count('api_keys'), count('roles')], [users, keys, roles]);
  assert.equal(db.prepare('SELECT email FROM users WHERE id=?').pluck().get(ownerId), 'admin@example.test');
  assert.equal(db.prepare('SELECT rights_json FROM roles WHERE id=?').pluck().get(role.id), '["deals.create"]');

  for (const path of ['/users', '/roles', '/integrations/keys', `/access-history?type=user&id=${target.id}`]) {
    const r = await byKey(key, 'GET', path);
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body).slice(0, 80)}`);
  }

  // из браузера те же записи проходят
  const created = await call(owner, 'POST', '/users', writes[0][2]);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal((await call(owner, 'PATCH', `/users/${target.id}`, { name: 'Переименован' })).status, 200);
  assert.equal(
    (await call(owner, 'POST', `/users/${target.id}/password`, { password: 'chosen-by-admin' })).status,
    200,
  );
  assert.equal((await call(owner, 'PATCH', `/roles/${role.id}`, { rights: ['deals.edit'] })).status, 200);
  const sharedNow = await call(owner, 'POST', '/integrations/keys', {
    name: 'Общий из браузера',
    scopes: ['crm:read'],
  });
  assert.ok([201, 400].includes(sharedNow.status), JSON.stringify(sharedNow.body)); // 400 — предел 50 выбран выше
  await call(owner, 'DELETE', `/me/keys/${made.body.id}`);
});

test('сторож: каждая запись с правом настроек CRM отвечает ключу 403 до обработчика', async () => {
  const { declaredRoutes } = await import('../server/access/route-access.js');
  const { app } = await import('../server/index.js');
  const made = await issue(owner, { kind: 'mcp', name: 'Агент сторожа' });
  assert.equal(made.status, 201);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%fts%'")
    .pluck()
    .all();
  const rows = () =>
    Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT COUNT(*) FROM "${name}"`).pluck().get()]));
  const url = path => path.replace(/\{\*[^}]*\}/g, '1').replace(/:[A-Za-z_]\w*/g, '1');
  const before = rows();
  const bad = [];
  let checked = 0;
  for (const { method, path, access } of declaredRoutes(app)) {
    if (!['need', 'any'].includes(access.type) || ['GET', 'HEAD', 'OPTIONS'].includes(method)) continue;
    if (!access.codes.some(code => ADMIN_RIGHTS.includes(code))) continue;
    const r = await byKey(made.body.token, method === 'ALL' ? 'POST' : method, url(path).replace(/^\/api/, ''), {});
    checked++;
    if (r.status !== 403 || JSON.stringify(r.body) !== JSON.stringify(BROWSER_ONLY_BODY))
      bad.push(`${method} ${path}: ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  }
  assert.deepEqual(bad, [], 'записи настроек, пропустившие ключ');
  assert.ok(checked >= 20, `проверено записей настроек: ${checked}`);
  assert.deepEqual(rows(), before, 'строки в таблицах не изменились');
  await call(owner, 'DELETE', `/me/keys/${made.body.id}`);
});

// /api/v4 и /api/v1 по личному ключу — от имени владельца ключа: его права, видимость и скрытие полей,
// как в браузере. Общий ключ интеграции — как раньше («Интеграция» со всей видимостью и областями ключа).
const NO_RIGHTS = { error: 'Нет прав на это действие' };
const v4Denied = { title: 'Forbidden', status: 403, detail: 'Нет прав на это действие' };
const groupKeyRole = await newRole({
  name: 'Отдел с ключом',
  deal_scope: 'group',
  rights: [
    'api.personal',
    'api.mcp',
    'see.notes',
    'see.contact_details',
    'contacts.edit',
    'reports.ceo',
    'reports.control',
  ],
});
const reportKeyRole = await newRole({
  name: 'Отчёты по ключу',
  deal_scope: 'own',
  rights: ['api.personal', 'see.notes', 'reports.ceo', 'reports.rop', 'reports.control', 'reports.compare'],
});
const assignedKeyRole = await newRole({
  name: 'Назначенные воронки с ключом',
  deal_scope: 'all',
  pipeline_scope: 'assigned',
  rights: ['api.personal', 'deals.create', 'see.notes'],
});
const sharedToken = 'tcrm_' + 'Q'.repeat(43);
db.prepare(
  "INSERT INTO api_keys (name,token_hash,prefix,scopes_json,kind) VALUES ('Общий задачи 3',?,?,?,'integration')",
).run(
  sha(sharedToken),
  sharedToken.slice(0, 13),
  JSON.stringify(['leads:write', 'deals:read', 'deals:write', 'crm:read', 'fields:write']),
);
const v3Group = t.newGroup('Отдел задачи 3');
const otherPipe = await t.newPipeline('Чужая воронка задачи 3');
// A — «отдел», B — менеджер «только свои» того же отдела, C — менеджер другого отдела
const A = await keyed('personal', groupKeyRole.id);
const B = await keyed('personal', managerRole.id);
const C = await newUser(managerRole.id);
t.setGroup(A.user.id, v3Group);
t.setGroup(B.user.id, v3Group);
const newContact = (name, ownerId, phone = '') =>
  Number(
    db.prepare('INSERT INTO contacts (name,owner_id,phone) VALUES (?,?,?)').run(name, ownerId, phone).lastInsertRowid,
  );
const newCompany = (name, ownerId) =>
  Number(db.prepare('INSERT INTO companies (name,owner_id) VALUES (?,?)').run(name, ownerId).lastInsertRowid);
const cA = newContact('Контакт A', A.user.id),
  cB = newContact('Контакт B', B.user.id),
  cC = newContact('Канарейка-контакт', C.id, '+7 999 777-66-55');
const coC = newCompany('Канарейка-компания', C.id);
const dA = t.newDeal('Сделка A', keyPipe.active, A.user.id),
  dB = t.newDeal('Сделка B', keyPipe.active, B.user.id),
  dC = t.newDeal('Канарейка-сделка', keyPipe.active, C.id),
  dO = t.newDeal('Сделка в чужой воронке', otherPipe.active, ownerId);
db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(cA, dA);
db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(cB, dB);
db.prepare("UPDATE deals SET contact_id=?,company_id=?,tags='канарейка-тег' WHERE id=?").run(cC, coC, dC);
db.prepare("UPDATE contacts SET tags='канарейка-тег' WHERE id=?").run(cC);
db.prepare('INSERT INTO notes (deal_id,user_id,body) VALUES (?,?,?)').run(dC, C.id, 'Канарейка-примечание');
db.prepare('INSERT INTO notes (deal_id,user_id,body) VALUES (?,?,?)').run(dA, A.user.id, 'Примечание A');
db.prepare("INSERT INTO entity_notes (entity_type,entity_id,user_id,body) VALUES ('contact',?,?,?)").run(
  cC,
  C.id,
  'Канарейка-заметка',
);
db.prepare('INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,?)').run(dC, C.id, 'Канарейка-событие');
db.prepare("INSERT INTO entity_activity (entity_type,entity_id,user_id,event) VALUES ('contact',?,?,?)").run(
  cC,
  C.id,
  'Канарейка-история',
);
db.prepare('INSERT INTO tasks (title,deal_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)').run(
  'Канарейка-задача',
  dC,
  C.id,
  C.id,
  '2026-01-01T09:00:00.000Z',
);
newTask('Задача A', dA, A.user.id);
newTask('Задача B', dB, B.user.id);
const dealField = Number(
  db.prepare("INSERT INTO custom_fields (entity_type,name,field_type) VALUES ('deal','Бюджет ключа','text')").run()
    .lastInsertRowid,
);
const contactField = Number(
  db.prepare("INSERT INTO custom_fields (entity_type,name,field_type) VALUES ('contact','Город ключа','text')").run()
    .lastInsertRowid,
);
const fieldPatch = (field, value) => ({ custom_fields_values: [{ field_id: field, values: [{ value }] }] });
const idsOf = body =>
  (body && typeof body === 'object' ? Object.values(body._embedded || {})[0] || [] : []).map(x => x.id);
const sorted = list => [...list].sort((a, b) => a - b);

test('v4 по личному ключу: сделки, контакты, задачи — в пределах видимости, как в браузере', async () => {
  for (const [who, me] of [
    ['отдел', A],
    ['свои', B],
  ]) {
    const leads = await byKey(me.token, 'GET', '/v4/leads?limit=250');
    assert.equal(leads.status, 200, `${who}: ${JSON.stringify(leads.body).slice(0, 120)}`);
    const browser = await call(me.cookie, 'GET', '/deals?pipeline_id=any');
    assert.deepEqual(sorted(idsOf(leads.body)), sorted(browser.body.map(d => d.id)), `${who}: сделки`);
    const contacts = await byKey(me.token, 'GET', '/v4/contacts?limit=250');
    const browserContacts = await call(me.cookie, 'GET', '/contacts?limit=500');
    assert.deepEqual(
      sorted(contacts.status === 204 ? [] : idsOf(contacts.body)),
      sorted(browserContacts.body.map(c => c.id)),
      `${who}: контакты`,
    );
    const tasks = await byKey(me.token, 'GET', '/v4/tasks?limit=250');
    const browserTasks = await call(me.cookie, 'GET', '/tasks?state=all');
    assert.deepEqual(
      sorted(tasks.status === 204 ? [] : idsOf(tasks.body)),
      sorted(browserTasks.body.map(x => x.id)),
      `${who}: задачи`,
    );
  }
  const seenA = idsOf((await byKey(A.token, 'GET', '/v4/leads?limit=250')).body);
  assert.ok(seenA.includes(dA) && seenA.includes(dB) && !seenA.includes(dC) && !seenA.includes(dO), 'отдел: A и B');
  const seenB = idsOf((await byKey(B.token, 'GET', '/v4/leads?limit=250')).body);
  assert.deepEqual(seenB, [dB]);
  // v1 — те же сделки
  const v1 = await byKey(B.token, 'GET', '/v1/deals?limit=100');
  assert.equal(v1.status, 200, JSON.stringify(v1.body).slice(0, 120));
  assert.deepEqual(
    v1.body.items.map(d => d.id),
    [dB],
  );
  // назначенные воронки: справочники воронок — только назначенные, чужая воронка — как несуществующая
  const P = await keyed('personal', assignedKeyRole.id);
  await t.setPipelines(P.user.id, [keyPipe.id]);
  const pipes = await byKey(P.token, 'GET', '/v4/leads/pipelines');
  assert.deepEqual(
    pipes.body._embedded.pipelines.map(p => p.id),
    [keyPipe.id],
  );
  const hiddenPipe = await byKey(P.token, 'GET', `/v4/leads/pipelines/${otherPipe.id}`);
  const missingPipe = await byKey(P.token, 'GET', '/v4/leads/pipelines/99999999');
  assert.deepEqual([hiddenPipe.status, hiddenPipe.body], [missingPipe.status, missingPipe.body]);
  assert.equal(hiddenPipe.status, 404);
  assert.deepEqual(
    (await byKey(P.token, 'GET', '/v1/pipelines')).body.items.map(p => p.id),
    [keyPipe.id],
  );
  assert.ok(!idsOf((await byKey(P.token, 'GET', '/v4/leads?limit=250')).body).includes(dO));
});

test('v4: своя задача на чужой сделке — без номера сделки и в списке, и в подсчёте', async () => {
  const task = Number(
    db
      .prepare('INSERT INTO tasks (title,deal_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)')
      .run('Моя задача на чужой сделке', dC, B.user.id, B.user.id, new Date().toISOString()).lastInsertRowid,
  );
  const list = await byKey(B.token, 'GET', `/v4/tasks?filter[id][]=${task}`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const [row] = list.body._embedded.tasks;
  assert.deepEqual([row.id, row.entity_id, row.entity_type], [task, null, null]);
  const agg = await byKey(B.token, 'GET', '/v4/today/aggregate?entity=tasks&group_by[]=lead_id&group_by[]=entity_type');
  assert.equal(agg.status, 200, JSON.stringify(agg.body));
  const keys = agg.body._embedded.groups.map(g => g.keys);
  assert.ok(!keys.some(k => k.lead_id === dC), `номер чужой сделки в подсчёте: ${JSON.stringify(keys)}`);
  // общий ключ видит сделку задачи, как раньше
  const shared = await byKey(
    sharedToken,
    'GET',
    `/v4/today/aggregate?entity=tasks&group_by[]=lead_id&filter[id][]=${task}`,
  );
  assert.ok(shared.body._embedded.groups.some(g => g.keys.lead_id === dC));
  db.prepare('DELETE FROM tasks WHERE id=?').run(task);
});

test('v4 реакция: своя просроченная задача на чужой сделке и чужом контакте — без их номеров', async () => {
  const R = await keyed('personal', reportKeyRole.id);
  const add = db.prepare(
    'INSERT INTO tasks (title,deal_id,contact_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?,?)',
  );
  const onDeal = Number(
    add.run('Просрочка на чужой сделке', dC, null, R.user.id, R.user.id, '2026-01-02T09:00:00.000Z').lastInsertRowid,
  );
  const onContact = Number(
    add.run('Просрочка на чужом контакте', null, cC, R.user.id, R.user.id, '2026-01-02T09:00:00.000Z').lastInsertRowid,
  );
  const r = await byKey(R.token, 'GET', `/v4/today/reaction?pipeline_id=${keyPipe.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 120));
  const tasks = r.body.overdue_tasks.flatMap(o => o.tasks);
  for (const id of [onDeal, onContact]) {
    const row = tasks.find(x => x.id === id);
    assert.ok(row, `своя просроченная задача ${id} в ответе`);
    assert.deepEqual([row.entity_type, row.entity_id], [null, null], `задача ${id}: номер невидимой записи`);
  }
  // общий ключ — как раньше: номера записей задачи на месте
  const shared = await byKey(sharedToken, 'GET', `/v4/today/reaction?pipeline_id=${keyPipe.id}`);
  const sharedRows = shared.body.overdue_tasks.flatMap(o => o.tasks);
  assert.deepEqual(
    [onDeal, onContact].map(id => sharedRows.find(x => x.id === id)?.entity_id),
    [dC, cC],
  );
  db.prepare('DELETE FROM tasks WHERE id IN (?,?)').run(onDeal, onContact);
});

test('v4: номера чужих записей рядом с видимыми — пустые (компания контакта, сделка заявки, контакт в истории)', async () => {
  db.prepare('UPDATE contacts SET company_id=? WHERE id=?').run(coC, cB);
  const lead = Number(
    db
      .prepare(
        "INSERT INTO inbox_leads (pipeline_id,title,status,deal_id,resolved_by,resolved_at) VALUES (?,?,'accepted',?,?,CURRENT_TIMESTAMP)",
      )
      .run(keyPipe.id, 'Заявка, ставшая чужой сделкой', dC, B.user.id).lastInsertRowid,
  );
  const history = Number(
    db
      .prepare("INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (?,'contact',?,?,?)")
      .run(dA, cC, cA, A.user.id).lastInsertRowid,
  );
  try {
    const contact = await byKey(B.token, 'GET', `/v4/contacts/${cB}`);
    assert.deepEqual(contact.body._embedded.companies, [], 'компания контакта');
    const list = await byKey(B.token, 'GET', `/v4/contacts?filter[id][]=${cB}`);
    assert.deepEqual(list.body._embedded.contacts[0]._embedded.companies, []);
    const byCompany = await byKey(B.token, 'GET', '/v4/today/aggregate?entity=contacts&group_by[]=company_id');
    assert.ok(!byCompany.body._embedded.groups.some(g => g.keys.company_id === coC), 'подсчёт по компании');

    const unsorted = await byKey(B.token, 'GET', '/v4/leads/unsorted?filter[state]=accepted');
    const row = unsorted.body._embedded.unsorted.find(l => l.id === lead);
    assert.ok(row, 'своя разобранная заявка видна');
    assert.deepEqual(row._embedded.leads, [], 'сделка заявки');
    const byDeal = await byKey(
      B.token,
      'GET',
      '/v4/today/aggregate?entity=unsorted&group_by[]=lead_id&filter[state]=all',
    );
    assert.ok(!byDeal.body._embedded.groups.some(g => g.keys.lead_id === dC), 'подсчёт по сделке заявки');

    const events = await byKey(A.token, 'GET', `/v4/events?filter[entity_id][]=${dA}&filter[type][]=entity_unlinked`);
    assert.equal(events.status, 200, JSON.stringify(events.body));
    const unlinked = events.body._embedded.events.find(e => e.id === `fh${history}u`);
    assert.deepEqual(unlinked.value_before, [{ link: { entity: { type: 'contact', id: null } } }]);

    // общий ключ — номера как раньше
    const shared = await byKey(sharedToken, 'GET', `/v4/contacts/${cB}`);
    assert.deepEqual(shared.body._embedded.companies, [{ id: coC }]);
    const sharedEvents = await byKey(
      sharedToken,
      'GET',
      `/v4/events?filter[entity_id][]=${dA}&filter[type][]=entity_unlinked`,
    );
    assert.deepEqual(sharedEvents.body._embedded.events.find(e => e.id === `fh${history}u`).value_before, [
      { link: { entity: { type: 'contact', id: cC } } },
    ]);
  } finally {
    db.prepare('UPDATE contacts SET company_id=NULL WHERE id=?').run(cB);
    db.prepare('DELETE FROM inbox_leads WHERE id=?').run(lead);
    db.prepare('DELETE FROM deal_field_history WHERE id=?').run(history);
  }
});

test('v4: чужая сделка по номеру — 404 в формате v4', async () => {
  const foreign = await byKey(B.token, 'GET', `/v4/leads/${dC}`);
  const missing = await byKey(B.token, 'GET', '/v4/leads/99999999');
  assert.equal(foreign.status, 404, JSON.stringify(foreign.body));
  assert.deepEqual(foreign.body, missing.body, 'невидимая — как несуществующая');
  assert.equal(typeof foreign.body.error, 'string');
  assert.equal((await byKey(B.token, 'GET', `/v4/leads/${dB}`)).body.id, dB);
  for (const path of [`/v4/contacts/${cC}`, `/v4/companies/${coC}`]) {
    const hidden = await byKey(B.token, 'GET', path);
    const none = await byKey(B.token, 'GET', path.replace(/\d+$/, '99999999'));
    assert.deepEqual([hidden.status, hidden.body], [404, none.body], path);
  }
  // примечания чужой сделки — тоже как несуществующей (у A есть see.notes)
  const notes = await byKey(A.token, 'GET', `/v4/leads/${dC}/notes`);
  const noneNotes = await byKey(A.token, 'GET', '/v4/leads/99999999/notes');
  assert.deepEqual([notes.status, notes.body], [404, noneNotes.body]);
  const v1 = await byKey(B.token, 'GET', `/v1/deals/${dC}`);
  const v1none = await byKey(B.token, 'GET', '/v1/deals/99999999');
  assert.deepEqual([v1.status, v1.body], [404, v1none.body]);
});

test('v4: отчёт целиком без rop — 403; сравнение без reports.compare — 403; события без see.notes — 403', async () => {
  for (const path of ['/v4/today/report', '/v4/today/reaction', '/v4/today/report/compare']) {
    const r = await byKey(A.token, 'GET', path);
    assert.deepEqual([r.status, r.body], [403, NO_RIGHTS], `отдел без rop и compare: ${path}`);
  }
  for (const path of [
    '/v4/events',
    '/v4/today/history',
    '/v4/leads/notes',
    `/v4/leads/${dB}/notes`,
    '/v4/contacts/notes',
  ]) {
    const r = await byKey(B.token, 'GET', path);
    assert.deepEqual([r.status, r.body], [403, NO_RIGHTS], `без see.notes: ${path}`);
  }
  // со всеми правами отчётов «только свои» видят себя: люди отчёта — только владелец ключа
  const R = await keyed('personal', reportKeyRole.id);
  t.newDeal('Сделка отчёта R', keyPipe.active, R.user.id);
  const report = await byKey(R.token, 'GET', `/v4/today/report?pipeline_id=${keyPipe.id}&with=deals`);
  assert.equal(report.status, 200, JSON.stringify(report.body).slice(0, 120));
  assert.deepEqual(report.body.responsible_user_id, [R.user.id]);
  assert.ok(!JSON.stringify(report.body).includes('анарейка'), 'чужая сделка не в отчёте');
  const compare = await byKey(R.token, 'GET', `/v4/today/report/compare?pipeline_id=${keyPipe.id}`);
  assert.equal(compare.status, 200, JSON.stringify(compare.body).slice(0, 120));
  assert.ok(!JSON.stringify(compare.body).includes(C.name), 'в сравнении нет чужого менеджера');
  const reaction = await byKey(R.token, 'GET', `/v4/today/reaction?pipeline_id=${keyPipe.id}`);
  assert.equal(reaction.status, 200);
  assert.ok(!JSON.stringify(reaction.body).includes('анарейка'), 'чужие сделки и задачи не в реакции');
  for (const path of ['/v4/events', '/v4/today/history', '/v4/leads/notes']) {
    const r = await byKey(A.token, 'GET', path);
    assert.ok([200, 204].includes(r.status), `${path}: ${r.status}`);
    assert.ok(!JSON.stringify(r.body).includes('анарейка'), `${path}: только видимое`);
  }
  assert.ok(JSON.stringify((await byKey(A.token, 'GET', '/v4/leads/notes')).body).includes('Примечание A'));
});

test('v4 PATCH своей сделки — 200; чужой — 404; без deals.edit — 403', async () => {
  const mine = await byKey(B.token, 'PATCH', `/v4/leads/${dB}`, fieldPatch(dealField, 'сто'));
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(
    db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').pluck().get(dealField, dB),
    'сто',
  );
  const foreign = await byKey(B.token, 'PATCH', `/v4/leads/${dC}`, fieldPatch(dealField, 'чужое'));
  const missing = await byKey(B.token, 'PATCH', '/v4/leads/99999999', fieldPatch(dealField, 'нет'));
  assert.equal(foreign.status, 404, JSON.stringify(foreign.body));
  assert.deepEqual(foreign.body, { ...missing.body, detail: missing.body.detail.replace('99999999', String(dC)) });
  const batch = await byKey(B.token, 'PATCH', '/v4/leads', [{ id: dC, ...fieldPatch(dealField, 'пачкой') }]);
  assert.equal(batch.status, 404);
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM custom_field_values WHERE field_id=? AND entity_id=?').pluck().get(dealField, dC),
    0,
  );
  const noEdit = await byKey(A.token, 'PATCH', `/v4/leads/${dA}`, fieldPatch(dealField, 'без права'));
  assert.deepEqual([noEdit.status, noEdit.body], [403, v4Denied]);
  // контакты: contacts.edit и видимость
  const contact = await byKey(A.token, 'PATCH', `/v4/contacts/${cA}`, fieldPatch(contactField, 'Казань'));
  assert.equal(contact.status, 200, JSON.stringify(contact.body));
  const hiddenContact = await byKey(A.token, 'PATCH', `/v4/contacts/${cC}`, fieldPatch(contactField, 'Чужой'));
  assert.equal(hiddenContact.status, 404);
  const noContactEdit = await byKey(B.token, 'PATCH', `/v4/contacts/${cB}`, fieldPatch(contactField, 'Омск'));
  assert.deepEqual([noContactEdit.status, noContactEdit.body], [403, v4Denied]);
});

test('v1: смена этапа чужой сделки — 404; новая заявка без deals.create — 403', async () => {
  const stage = db
    .prepare("SELECT id FROM stages WHERE pipeline_id=? AND kind='active' AND id<>? ORDER BY sort_order,id")
    .pluck()
    .get(keyPipe.id, keyPipe.active);
  const foreign = await byKey(B.token, 'PATCH', `/v1/deals/${dC}/stage`, { stage_id: stage });
  const missing = await byKey(B.token, 'PATCH', '/v1/deals/99999999/stage', { stage_id: stage });
  assert.deepEqual([foreign.status, foreign.body], [404, missing.body]);
  assert.equal(db.prepare('SELECT stage_id FROM deals WHERE id=?').pluck().get(dC), keyPipe.active);
  const mine = await byKey(B.token, 'PATCH', `/v1/deals/${dB}/stage`, { stage_id: stage });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(db.prepare('SELECT stage_id FROM deals WHERE id=?').pluck().get(dB), stage);
  const noEdit = await byKey(A.token, 'PATCH', `/v1/deals/${dA}/stage`, { stage_id: stage });
  assert.deepEqual([noEdit.status, noEdit.body], [403, NO_RIGHTS]);

  const lead = { pipeline_id: keyPipe.id, title: 'Заявка по ключу', phone: '+7 900 000-00-00' };
  const noCreate = await byKey(A.token, 'POST', '/v1/leads', lead);
  assert.deepEqual([noCreate.status, noCreate.body], [403, NO_RIGHTS]);
  const made = await byKey(B.token, 'POST', '/v1/leads', lead);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  // чужая воронка — как несуществующая
  const P = await keyed('personal', assignedKeyRole.id);
  await t.setPipelines(P.user.id, [keyPipe.id]);
  const hidden = await byKey(P.token, 'POST', '/v1/leads', { ...lead, pipeline_id: otherPipe.id });
  const none = await byKey(P.token, 'POST', '/v1/leads', { ...lead, pipeline_id: 99999999 });
  assert.deepEqual([hidden.status, hidden.body], [400, none.body]);
});

test('общий ключ: ответы v4 и v1 прежние', async () => {
  // общий ключ — «Интеграция» со всей видимостью: те же ответы, что у ключа администратора
  const made = await issue(owner, { kind: 'personal', name: 'Ключ администратора задачи 3' });
  assert.equal(made.status, 201);
  for (const path of [
    '/v4/leads?limit=250&with=contacts,loss_reason',
    `/v4/today/report?pipeline_id=${keyPipe.id}&with=deals`,
    `/v4/today/report/compare?pipeline_id=${keyPipe.id}`,
    '/v4/contacts?limit=250&with=leads',
    '/v4/tasks?limit=250',
    '/v4/leads/tags',
    '/v4/today/history?limit=250',
    '/v1/deals?limit=100',
    '/v1/pipelines',
  ]) {
    const shared = await byKey(sharedToken, 'GET', path);
    const admin = await byKey(made.body.token, 'GET', path);
    assert.equal(shared.status, 200, `${path}: ${JSON.stringify(shared.body).slice(0, 100)}`);
    assert.deepEqual(shared.body, admin.body, path);
  }
  // отсутствующая запись общему ключу — как раньше, 204; запись — по областям ключа, без прав роли
  assert.equal((await byKey(sharedToken, 'GET', '/v4/leads/99999999')).status, 204);
  assert.equal((await byKey(sharedToken, 'GET', '/v4/contacts/99999999')).status, 204);
  const patched = await byKey(sharedToken, 'PATCH', `/v4/leads/${dC}`, fieldPatch(dealField, 'общий'));
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  await call(owner, 'DELETE', `/me/keys/${made.body.id}`);
});

test('сторож: у каждого маршрута /api/v1, /api/v4 и /api/mcp — решение для личного ключа (keyRule)', async () => {
  const { app } = await import('../server/index.js');
  const missing = [];
  let checked = 0,
    mcp = 0;
  for (const layer of app.router.stack) {
    const route = layer.route;
    if (!route) continue;
    for (const path of Array.isArray(route.path) ? route.path : [route.path]) {
      if (typeof path !== 'string' || !/^\/api\/(?:v[14]\/|mcp$)/.test(path)) continue;
      checked++;
      if (path === '/api/mcp') mcp++;
      const rule = route.stack[1]?.handle?.keyRule;
      if (!rule || !Array.isArray(rule.rights)) missing.push(`${Object.keys(route.methods)} ${path}`);
    }
  }
  assert.deepEqual(missing, []);
  assert.ok(checked >= 40, `проверено маршрутов: ${checked}`);
  assert.equal(mcp, 1, 'маршрут /api/mcp под сторожем');
});

test('свип: личный ключ «свои» и ключ отчётов не видят чужих сделок, контактов, примечаний ни в одном GET v4 и v1', async () => {
  const { declaredRoutes } = await import('../server/access/route-access.js');
  const { app } = await import('../server/index.js');
  const R = await keyed('personal', reportKeyRole.id);
  const extra = {
    '/api/v4/today/aggregate': '?entity=leads&group_by[]=tag',
    '/api/v4/opencrm/aggregate': '?entity=contacts&group_by[]=tag',
    '/api/v4/today/stage_times': `?pipeline_id=${keyPipe.id}`,
    '/api/v4/opencrm/stage_times': `?pipeline_id=${keyPipe.id}`,
    '/api/v4/today/report': '?with=deals',
    '/api/v4/leads': '?with=contacts&limit=250',
    '/api/v4/contacts': '?with=leads&limit=250',
    '/api/v4/companies': '?with=leads&limit=250',
    '/api/v4/tasks': '?with=checklist&limit=250',
  };
  const idFor = path => (path.startsWith('/api/v4/contacts') ? cC : path.startsWith('/api/v4/companies') ? coC : dC);
  const leaks = [];
  let checked = 0;
  for (const me of [B, R]) {
    for (const { method, path } of declaredRoutes(app)) {
      if (method !== 'GET' || !/^\/api\/v[14]\//.test(path)) continue;
      const url = path.replace(/:id/g, String(idFor(path))).replace(/^\/api/, '') + (extra[path] || '');
      const r = await byKey(me.token, 'GET', url);
      checked++;
      const text = JSON.stringify(r.body);
      if (/анарейка|999 777-66-55/.test(text)) leaks.push(`${url}: ${r.status} ${text.slice(0, 100)}`);
      if (r.status >= 500) leaks.push(`${url}: ${r.status}`);
    }
  }
  assert.deepEqual(leaks, []);
  assert.ok(checked >= 60, `проверено ответов: ${checked}`);
  // тот же свип общим ключом канарейку видит: свип сам по себе её находит
  const seen = await byKey(sharedToken, 'GET', `/v4/leads/${dC}`);
  assert.match(JSON.stringify(seen.body), /анарейка/);
});

// Пометки «через MCP» / «через API» в журнале. Источник ставится вместе с автором; интерфейс и общий
// ключ — без источника; один запрос источник другому не оставляет.
const viaOf = (table, where, ...args) =>
  db.prepare(`SELECT user_id,via,event FROM ${table} WHERE ${where} ORDER BY id DESC LIMIT 1`).get(...args);
const noteRole = await newRole({
  name: 'Менеджер с примечаниями',
  deal_scope: 'own',
  rights: ['api.mcp', 'api.personal', 'deals.edit', 'notes.create', 'files.upload', 'contacts.edit'],
});
const nextStage = () =>
  db
    .prepare("SELECT id FROM stages WHERE pipeline_id=? AND kind='active' AND id<>? ORDER BY sort_order,id")
    .pluck()
    .get(keyPipe.id, keyPipe.active);

test('примечание через MCP-ключ — в журнале via=mcp, подпись «· через MCP»', async () => {
  const me = await keyed('mcp', noteRole.id);
  const deal = t.newDeal('Для примечания по ключу', keyPipe.active, me.user.id);
  const made = await byKey(me.token, 'POST', `/deals/${deal}/notes`, { body: 'Написал агент' });
  assert.ok(made.status < 300, JSON.stringify(made.body));
  const row = viaOf('activity', 'deal_id=?', deal);
  assert.deepEqual([row.user_id, row.via], [me.user.id, 'mcp']);
  const journal = await call(owner, 'GET', `/reports/journal?q=${encodeURIComponent('Для примечания по ключу')}`);
  assert.equal(journal.status, 200, JSON.stringify(journal.body));
  const item = journal.body.find(i => i.entity_id === deal && i.user_id === me.user.id);
  assert.equal(item.via, 'mcp');
  const { authorLabel } = await import('../src/journal-author.js');
  assert.equal(authorLabel({ user_name: 'Мария', via: item.via }), 'Мария · через MCP');
  assert.equal(authorLabel({ user_name: 'Мария', via: 'api' }), 'Мария · через API');
  assert.equal(authorLabel({ user_name: 'Мария', via: null }), 'Мария');
  assert.equal(authorLabel({ author: 'Мария', via: 'mcp' }), 'Мария · через MCP');
  assert.equal(authorLabel({ user_name: null, via: null }), 'Система');
  // лента сделки отдаёт источник рядом с автором
  const feed = await call(owner, 'GET', `/deals/${deal}/activity`);
  assert.equal(feed.body[0].via, 'mcp');
});

test('смена этапа через v1 личным ключом — автор сотрудник, via=api; общим ключом — автор «Система», via пусто', async () => {
  const me = await keyed('personal', noteRole.id);
  const stage = nextStage();
  const mine = t.newDeal('Этап v1 по ключу', keyPipe.active, me.user.id);
  assert.equal((await byKey(me.token, 'PATCH', `/v1/deals/${mine}/stage`, { stage_id: stage })).status, 200);
  const personal = viaOf('activity', 'deal_id=?', mine);
  assert.deepEqual([personal.user_id, personal.via], [me.user.id, 'api']);
  assert.match(personal.event, /^Этап изменён: /);
  const shared = t.newDeal('Этап v1 общим', keyPipe.active, ownerId);
  assert.equal((await byKey(sharedToken, 'PATCH', `/v1/deals/${shared}/stage`, { stage_id: stage })).status, 200);
  const row = viaOf('activity', 'deal_id=?', shared);
  assert.deepEqual([row.user_id, row.via], [null, null]);
  assert.match(row.event, /^Этап изменён через API: /);
  // v4: поле — личным ключом автор владелец, общим — «Система» с именем ключа
  const created = await call(owner, 'POST', '/custom-fields', {
    entity_type: 'deal',
    name: 'Поле via',
    field_type: 'text',
  });
  const patch = { custom_fields_values: [{ field_id: created.body.id, values: [{ value: 'один' }] }] };
  assert.equal((await byKey(me.token, 'PATCH', `/v4/leads/${mine}`, patch)).status, 200);
  const v4 = viaOf('activity', 'deal_id=?', mine);
  assert.deepEqual([v4.user_id, v4.via], [me.user.id, 'api']);
  patch.custom_fields_values[0].values[0].value = 'два';
  assert.equal((await byKey(sharedToken, 'PATCH', `/v4/leads/${shared}`, patch)).status, 200);
  const sharedRow = viaOf('activity', 'deal_id=?', shared);
  assert.deepEqual([sharedRow.user_id, sharedRow.via], [null, null]);
  assert.match(sharedRow.event, /через API/);
});

test('действия из браузера — via пусто; источник не протекает между запросами', async () => {
  const me = await keyed('mcp', noteRole.id);
  const deal = t.newDeal('Источник не протекает', keyPipe.active, me.user.id);
  await byKey(me.token, 'POST', `/deals/${deal}/notes`, { body: 'по ключу' });
  assert.equal(viaOf('activity', 'deal_id=?', deal).via, 'mcp');
  const browser = await call(me.cookie, 'POST', `/deals/${deal}/notes`, { body: 'из браузера' });
  assert.ok(browser.status < 300, JSON.stringify(browser.body));
  const row = viaOf('activity', 'deal_id=?', deal);
  assert.deepEqual([row.user_id, row.via], [me.user.id, null]);
  // запрос общим ключом после личного: источника нет
  await byKey(me.token, 'GET', '/me');
  await byKey(sharedToken, 'PATCH', `/v1/deals/${deal}/stage`, { stage_id: nextStage() });
  assert.equal(viaOf('activity', 'deal_id=?', deal).via, null);
  // журнал прав (access_activity): правка из браузера — без источника, отзыв ключа самим ключом — с источником
  const role = await newRole({ name: 'Роль для источника', rights: ['deals.create'] });
  assert.equal(
    db.prepare("SELECT via FROM access_activity WHERE target_type='role' AND target_id=?").pluck().get(role.id),
    null,
  );
  const own = await issue(me.cookie, { kind: 'mcp', name: 'Отзывается ключом' });
  assert.equal((await byKey(me.token, 'DELETE', `/me/keys/${own.body.id}`)).status, 200);
  assert.equal(db.prepare('SELECT via FROM access_activity ORDER BY id DESC LIMIT 1').pluck().get(), 'mcp');
});

test('триггер этапа при переходе по ключу: строки автоматизации — от владельца ключа и с его источником', async () => {
  const me = await keyed('mcp', noteRole.id);
  const target = nextStage();
  const made = await call(owner, 'POST', `/stages/${target}/triggers`, {
    event: 'enter',
    action: 'task',
    config: { title: 'Задача триггера via', assignee: 'actor' },
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const viaKey = t.newDeal('Триггер по ключу', keyPipe.active, me.user.id);
  assert.equal((await byKey(me.token, 'PATCH', `/deals/${viaKey}`, { stage_id: target })).status, 200);
  const rows = db.prepare("SELECT user_id,via FROM activity WHERE deal_id=? AND event LIKE 'Триггер%'").all(viaKey);
  assert.ok(rows.length >= 1);
  for (const row of rows) assert.deepEqual(row, { user_id: me.user.id, via: 'mcp' });
  // тот же переход из браузера — без источника
  const viaBrowser = t.newDeal('Триггер из браузера', keyPipe.active, me.user.id);
  assert.equal((await call(me.cookie, 'PATCH', `/deals/${viaBrowser}`, { stage_id: target })).status, 200);
  for (const row of db
    .prepare("SELECT user_id,via FROM activity WHERE deal_id=? AND event LIKE 'Триггер%'")
    .all(viaBrowser))
    assert.deepEqual(row, { user_id: me.user.id, via: null });
  await call(owner, 'DELETE', `/triggers/${made.body.id}`);
});

test('гонка: загрузка файла по ключу, пока идут запросы браузера, — источник строки остаётся «mcp»', async () => {
  const me = await keyed('mcp', noteRole.id);
  const other = await keyed('mcp', noteRole.id);
  const deal = t.newDeal('Файл по ключу', keyPipe.active, me.user.id);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const upload = fetch(`${t.base}/attachments/deal/${deal}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-file-name': encodeURIComponent('гонка.png'),
      'x-file-type': 'image/png',
      ...bearer(me.token),
    },
    body: png,
  });
  // пока картинка чистится в отдельном потоке, другие запросы переставляют автора и источник в модуле
  const noise = Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      i % 2 ? call(other.cookie, 'GET', '/me') : byKey(sharedToken, 'GET', '/v1/pipelines'),
    ),
  );
  const done = await upload;
  await noise;
  assert.equal(done.status, 201, await done.text());
  const row = viaOf('activity', 'deal_id=?', deal);
  assert.deepEqual([row.user_id, row.via, row.event.startsWith('Прикреплён файл')], [me.user.id, 'mcp', true]);
});

// Финальная проверка ветки (решения контроллера 20 и 21): два заголовка Authorization, открытые маршруты по ключу,
// поля «Только из API», один тяжёлый запрос на человека, вид ключа строкой.
const ONE_AUTH = { error: 'Один заголовок Authorization' };
const OPEN_NO_KEY = { error: 'Этот адрес открывается без ключа' };
// запрос с повторёнными заголовками: fetch склеивает их в одну строку, node:http шлёт каждый отдельной строкой
const { request: httpRequest } = await import('node:http');
const rawCall = (method, path, headers, body) =>
  new Promise((resolve, reject) => {
    const url = new URL(t.base + path);
    const req = httpRequest(
      { method, host: url.hostname, port: url.port, path: url.pathname + url.search, headers },
      res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => (text += chunk));
        res.on('end', () => {
          let parsed = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // не JSON — как есть
          }
          resolve({ status: res.statusCode, body: parsed, text, cookie: res.headers['set-cookie'] });
        });
      },
    );
    req.on('error', reject);
    if (body) req.end(JSON.stringify(body));
    else req.end();
  });

test('два заголовка Authorization — 400 до всего: ни сессии, ни данных, ни записи', async () => {
  const me = await keyed('mcp');
  const mine = t.newDeal('Сделка под двумя заголовками', keyPipe.active, me.user.id);
  const sessions = () => db.prepare('SELECT COUNT(*) FROM sessions WHERE user_id=?').pluck().get(me.user.id);
  const before = sessions();
  const pairs = [
    ['Basic dXNlcjpwYXNz', `Bearer ${me.token}`],
    [`Bearer ${me.token}`, 'Basic dXNlcjpwYXNz'],
    [`Bearer ${me.token}`, `Bearer ${me.token}`],
    [`Bearer ${me.token}`, `Bearer ${sharedToken}`],
  ];
  for (const pair of pairs) {
    const json = { 'Content-Type': 'application/json', authorization: pair };
    const login = await rawCall('POST', '/login', json, { email: me.user.email, password: 'member-password' });
    assert.deepEqual([login.status, login.body], [400, ONE_AUTH], pair.join(' + '));
    assert.equal(login.cookie, undefined, 'кука сессии не выдана');
    for (const path of [`/deals?pipeline_id=${keyPipe.id}`, '/me', '/v4/leads', '/v1/deals', '/status']) {
      const r = await rawCall('GET', path, { authorization: pair });
      assert.deepEqual([r.status, r.body], [400, ONE_AUTH], `${pair.join(' + ')} ${path}`);
      assert.ok(!r.text.includes('Сделка под двумя заголовками'), path);
    }
    const patch = await rawCall('PATCH', `/deals/${mine}`, json, { name: 'Переименована' });
    assert.deepEqual([patch.status, patch.body], [400, ONE_AUTH]);
  }
  assert.equal(sessions(), before, 'сессия не создана');
  assert.equal(db.prepare('SELECT name FROM deals WHERE id=?').pluck().get(mine), 'Сделка под двумя заголовками');
  // один заголовок — как раньше
  assert.equal((await rawCall('GET', '/me', { authorization: `Bearer ${me.token}` })).status, 200);
  // bearerToken сам по себе тоже не обманывается вторым заголовком
  const { bearerToken } = await import('../server/access/key-auth.js');
  const fakeReq = values => ({
    headersDistinct: { authorization: values },
    get: name => (name.toLowerCase() === 'authorization' ? values[0] : undefined),
  });
  assert.equal(bearerToken(fakeReq(['Basic x', `Bearer ${me.token}`])), '');
  assert.equal(bearerToken(fakeReq([`Bearer ${me.token}`, `Bearer ${me.token}`])), '');
  assert.equal(bearerToken(fakeReq([`Bearer ${me.token}`])), me.token);
});

test('открытые маршруты по ключу — 401: вход, установка, приглашение, форма заявки; сессия не создаётся', async () => {
  const me = await keyed('mcp');
  const sessions = () => db.prepare('SELECT COUNT(*) FROM sessions WHERE user_id=?').pluck().get(me.user.id);
  const before = sessions();
  const login = await byKey(me.token, 'POST', '/login', { email: me.user.email, password: 'member-password' });
  assert.deepEqual([login.status, login.body], [401, OPEN_NO_KEY]);
  assert.equal(login.cookie, undefined);
  for (const [method, path] of [
    ['GET', '/status'],
    ['POST', '/setup'],
    ['GET', '/invite/xyz'],
    ['POST', '/invite/xyz'],
    ['GET', '/public/forms/xyz'],
    ['POST', '/public/forms/xyz'],
  ]) {
    const r = await byKey(me.token, method, path, method === 'POST' ? {} : undefined);
    assert.deepEqual([r.status, r.body], [401, OPEN_NO_KEY], `${method} ${path}`);
  }
  // общий ключ — на воротах, до маршрута
  const shared = await byKey(sharedToken, 'POST', '/login', { email: me.user.email, password: 'member-password' });
  assert.deepEqual([shared.status, shared.body], [401, SHARED_ONLY]);
  assert.equal(shared.cookie, undefined);
  assert.deepEqual((await byKey(sharedToken, 'GET', '/status')).status, 401);
  assert.equal(sessions(), before, 'сессия не создана');
  // без ключа открытые маршруты работают, как раньше
  assert.equal((await call('', 'GET', '/status')).status, 200);
  // общий ключ в /api/v1 и /api/v4 — как раньше
  const lead = await byKey(sharedToken, 'POST', '/v1/leads', {
    pipeline_id: keyPipe.id,
    title: 'Заявка общего ключа',
    phone: '+7 900 000-00-01',
  });
  assert.equal(lead.status, 201, JSON.stringify(lead.body));
  assert.equal((await byKey(sharedToken, 'GET', '/v4/account')).status, 200);
});

test('спящий ключ (роль без права; integration с владельцем) — 401 и на открытых, и на обычных маршрутах', async () => {
  const role = await newRole({ name: 'Уснёт', rights: ['api.mcp', 'deals.create'] });
  const user = await newUser(role.id);
  const cookie = await cookieOf(user);
  const made = await issue(cookie, { kind: 'mcp', name: 'Уснувший' });
  assert.equal(made.status, 201);
  assert.equal((await call(owner, 'PATCH', `/roles/${role.id}`, { rights: ['deals.create'] })).status, 200);
  const { newKeyToken, keyPrefix } = await import('../server/integrations/api-keys.js');
  const orphan = newKeyToken();
  db.prepare(
    "INSERT INTO api_keys (name,token_hash,prefix,scopes_json,user_id,kind) VALUES ('Integration с владельцем',?,?,'[\"crm:read\"]',?,'integration')",
  ).run(sha(orphan), keyPrefix(orphan), user.id);
  const sessions = () => db.prepare('SELECT COUNT(*) FROM sessions WHERE user_id=?').pluck().get(user.id);
  const before = sessions();
  for (const token of [made.body.token, orphan]) {
    const login = await byKey(token, 'POST', '/login', { email: user.email, password: 'member-password' });
    assert.deepEqual([login.status, login.body], [401, DEAD_KEY]);
    assert.equal(login.cookie, undefined);
    for (const path of ['/me', `/deals?pipeline_id=${keyPipe.id}`, '/status']) {
      const r = await byKey(token, 'GET', path);
      assert.deepEqual([r.status, r.body], [401, DEAD_KEY], path);
    }
  }
  assert.equal(sessions(), before, 'сессия не создана');
});

test('поле «Только из API»: личный ключ его не пишет (пропуск молча), общий — пишет', async () => {
  const apiOnly = Number(
    db
      .prepare(
        "INSERT INTO custom_fields (entity_type,name,field_type,api_only) VALUES ('deal','Только API ключа','text',1)",
      )
      .run().lastInsertRowid,
  );
  const value = () =>
    db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').pluck().get(apiOnly, dB);
  const both = {
    custom_fields_values: [
      { field_id: apiOnly, values: [{ value: 'от личного' }] },
      { field_id: dealField, values: [{ value: 'рядом' }] },
    ],
  };
  const personalPatch = await byKey(B.token, 'PATCH', `/v4/leads/${dB}`, both);
  assert.equal(personalPatch.status, 200, JSON.stringify(personalPatch.body));
  assert.equal(value(), undefined, 'личный ключ поле «Только из API» не записал');
  assert.equal(
    db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').pluck().get(dealField, dB),
    'рядом',
    'остальные поля записаны',
  );
  const batch = await byKey(B.token, 'PATCH', '/v4/leads', [{ id: dB, ...fieldPatch(apiOnly, 'пачкой') }]);
  assert.equal(batch.status, 200);
  assert.equal(value(), undefined);
  const sharedPatch = await byKey(sharedToken, 'PATCH', `/v4/leads/${dB}`, fieldPatch(apiOnly, 'от общего'));
  assert.equal(sharedPatch.status, 200, JSON.stringify(sharedPatch.body));
  assert.equal(value(), 'от общего');
  // и стереть его личный ключ не может
  await byKey(B.token, 'PATCH', `/v4/leads/${dB}`, fieldPatch(apiOnly, ''));
  assert.equal(value(), 'от общего');
});

test('вид ключа — только строка: ["mcp"] и {} — 400', async () => {
  const user = await newUser(bothRole.id);
  const cookie = await cookieOf(user);
  for (const kind of [['mcp'], ['personal'], { toString: null }, 1])
    assert.deepEqual(
      [(await issue(cookie, { kind, name: 'Массив' })).status, (await issue(cookie, { kind, name: 'Массив' })).body],
      [400, BAD_NAME],
      JSON.stringify(kind),
    );
  assert.equal(db.prepare('SELECT COUNT(*) FROM api_keys WHERE user_id=?').pluck().get(user.id), 0);
});

test('предел частоты: ключи одного сотрудника — один тяжёлый слот; браузер — по сессии; общий ключ — свой; /api/v4/events тяжёлый', async () => {
  const express = (await import('express')).default;
  const { createRateLimit } = await import('../server/rate-limit.js');
  const { rateKeys } = await import('../server/index.js');
  assert.ok(rateKeys, 'server/index.js отдаёт rateKeys');
  let release;
  const held = new Promise(resolve => (release = resolve));
  const app = express();
  app.use(
    createRateLimit({ enabled: true, noLagTimer: true, ipBurst: 5, ipRps: 0.001, heavyConcurrency: 10, ...rateKeys }),
  );
  for (const path of ['/api/reports', '/api/v4/events', '/api/v4/today/history'])
    app.get(path, async (_req, res) => {
      await held;
      res.json({ ok: true });
    });
  app.get('/api/me', (_req, res) => res.json({ ok: true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  // запрос, который не получил 429, а встал ждать слота, — «ждёт» через секунду, а не вечное ожидание теста
  const get = (path, headers = {}, ms = 1000) =>
    fetch(base + path, { headers, signal: AbortSignal.timeout(ms) })
      .then(async r => ({ status: r.status, body: await r.json() }))
      .catch(() => ({ status: 'ждёт', body: {} }));
  const pause = () => new Promise(resolve => setTimeout(resolve, 50));
  try {
    const me = await keyed('mcp');
    const second = await issue(me.cookie, { kind: 'personal', name: 'Второй' });
    assert.equal(second.status, 201);
    const otherDevice = await login(me.user.email);
    const other = await keyed('mcp');
    const busy = 'Тяжёлый запрос уже выполняется. Повторите через 2 с';
    const running = [get('/api/reports', bearer(me.token), 5000)];
    await pause();
    // ключи одного сотрудника делят слот (решения 21 и 22): второй ключ и тот же ключ на /api/v4/events — 429
    for (const [path, token] of [
      ['/api/reports', second.body.token],
      ['/api/v4/events', me.token],
    ]) {
      const r = await get(path, bearer(token));
      assert.deepEqual([r.status, r.body.error], [429, busy], `${path} по ключу`);
    }
    // браузер — свой слот на сессию, как раньше: ключ + сессия — два слота, две сессии сотрудника друг друга не
    // держат (тест e2e журнала, человек с двух устройств); та же сессия второй раз — 429
    running.push(get('/api/reports', { Cookie: me.cookie }, 5000));
    await pause();
    running.push(get('/api/v4/today/history', { Cookie: otherDevice }, 5000));
    await pause();
    const again = await get('/api/v4/today/history', { Cookie: me.cookie });
    assert.deepEqual([again.status, again.body.error], [429, busy], 'та же сессия');
    // другой сотрудник и общий ключ — свои слоты
    running.push(get('/api/v4/events', bearer(other.token), 5000), get('/api/v4/events', bearer(sharedToken), 5000));
    await pause();
    release();
    assert.deepEqual(
      (await Promise.all(running)).map(r => r.status),
      [200, 200, 200, 200, 200],
      'ключ, сессия, вторая сессия, другой сотрудник, общий ключ',
    );
    // лавина выдуманных ключей с одного адреса — общее ведро адреса, а не по ведру на каждый ключ
    const fakes = await Promise.all(
      Array.from({ length: 8 }, (_, i) => get('/api/me', bearer('tcrm_' + String(i).repeat(43).slice(0, 43)))),
    );
    assert.ok(fakes.filter(r => r.status === 429).length >= 3, fakes.map(r => r.status).join(','));
  } finally {
    release();
    server.closeAllConnections();
    server.close();
  }
});
