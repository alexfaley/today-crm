// Объявление права у маршрута (server/access/route-access.js): need, needAny, signedIn, open, apiKey и поиск
// маршрутов /api без объявления.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { openServer } from './api-harness.mjs';

const { app, db } = await openServer('routes');
const { roleForOld } = await import('../server/access/migrate.js');
const { need, needAny, signedIn, personal, open, apiKey, undeclaredRoutes, declaredRoutes } =
  await import('../server/access/route-access.js');
const { newKeyToken, sha256, keyPrefix } = await import('../server/integrations/api-keys.js');

test('у каждого маршрута /api объявлено право', () => {
  const missing = undeclaredRoutes(app);
  // короткое сообщение: полный список — в ошибке запуска (server/index.js)
  assert.equal(missing.length, 0, `маршрутов /api без объявления: ${missing.length}`);
});

// файлы: настройки, сотрудники, служебные маршруты (по префиксам путей)
const SETTINGS_PREFIXES = [
  '/api/status',
  '/api/setup',
  '/api/login',
  '/api/logout',
  '/api/me',
  '/api/settings',
  '/api/notifications',
  '/api/custom-fields',
  '/api/deal-field-order',
  '/api/deal-fields-shown',
  '/api/loss-reasons',
  '/api/deal-tags',
  '/api/tag-colors',
  '/api/colors',
  '/api/pipelines',
  '/api/pipeline-groups',
  '/api/pipeline-favorites',
  '/api/pipeline-order',
  '/api/stages',
  '/api/triggers',
  '/api/forms',
  '/api/public/forms',
  '/api/user-groups',
  '/api/users',
  '/api/maintenance',
  '/api/trash/expiring',
  '/api/trash/purge',
  '/api/updates',
  '/api/_load',
  '/api/integrations',
  '/api/reports/settings',
  '/api/v1',
  '/api/v4',
];
// маршруты этих префиксов, которые остаются данными
const TASK6 = [/^PUT \/api\/custom-fields\/:id\/values\//, /^\w+ \/api\/me\/(report-prefs|reports)/];

test('у маршрутов настроек, сотрудников и служебных объявлено право', () => {
  const missing = undeclaredRoutes(app).filter(line => {
    const path = line.split(' ')[1];
    return SETTINGS_PREFIXES.some(p => path === p || path.startsWith(p + '/')) && !TASK6.some(re => re.test(line));
  });
  assert.deepEqual(missing, []);
});

test('need и needAny с неизвестным кодом или без кодов бросают сразу', () => {
  assert.throws(() => need('deal.edit'), { message: 'Неизвестное право: deal.edit' });
  assert.throws(() => needAny('deals.edit', 'нет.такого'), { message: 'Неизвестное право: нет.такого' });
  assert.throws(() => need());
  assert.throws(() => needAny());
  assert.throws(() => open(''));
  assert.throws(() => open());
});

test('теги access: форма зафиксирована', () => {
  assert.deepEqual(need('deals.edit', 'deals.create').access, { type: 'need', codes: ['deals.edit', 'deals.create'] });
  assert.deepEqual(needAny('deals.edit').access, { type: 'any', codes: ['deals.edit'] });
  assert.deepEqual(signedIn.access, { type: 'signed', codes: [] });
  assert.deepEqual(personal.access, { type: 'signed', codes: [], personal: true });
  assert.deepEqual(open('вход').access, { type: 'open', codes: [], reason: 'вход' });
  assert.deepEqual(apiKey('crm:read').access, { type: 'key', codes: ['crm:read'] });
});

test('теги access заморожены вместе с codes', () => {
  for (const mw of [need('deals.edit'), needAny('deals.edit'), signedIn, personal, open('вход'), apiKey('crm:read')]) {
    assert.ok(Object.isFrozen(mw.access), mw.access.type);
    assert.ok(Object.isFrozen(mw.access.codes), mw.access.type);
  }
});

test('поиск маршрутов: app.all и массив путей', () => {
  const a = express();
  a.all('/api/x', (_q, r) => r.json({}));
  a.all('/api/y', open('проверка'), (_q, r) => r.json({}));
  a.get(['/api/a', '/api/b'], (_q, r) => r.json({}));
  a.get('/other', (_q, r) => r.json({}));
  assert.deepEqual(undeclaredRoutes(a), ['ALL /api/x', 'GET /api/a', 'GET /api/b']);
  assert.deepEqual(
    declaredRoutes(a).map(r => `${r.method} ${r.path} ${r.access.type}`),
    ['ALL /api/y open'],
  );
});

test('поиск маршрутов: путь-регулярка, вложенный Router, app.use под /api и метка не на первом обработчике', () => {
  const a = express();
  a.get(/^\/api\/re$/, (_q, r) => r.json({}));
  const inner = express.Router();
  inner.get('/api/inner', open('проверка'), (_q, r) => r.json({}));
  a.use(inner);
  a.use('/api/x', (_q, r) => r.json({}));
  a.get(
    '/api/late',
    (_q, _r, next) => next(),
    signedIn,
    (_q, r) => r.json({}),
  );
  a.get('/api/ok', signedIn, (_q, r) => r.json({}));
  // обычные слои на всё приложение (разбор тела и т. п.) — не маршруты
  a.use(express.json());
  const missing = undeclaredRoutes(a);
  assert.ok(missing.includes('GET /^\\/api\\/re$/'), JSON.stringify(missing));
  assert.ok(
    missing.some(line => line.startsWith('USE ') && line.includes('router')),
    JSON.stringify(missing),
  );
  assert.equal(missing.filter(line => line.startsWith('USE ')).length, 2, JSON.stringify(missing));
  assert.ok(missing.includes('GET /api/late'), JSON.stringify(missing));
  assert.ok(!missing.some(line => line.includes('/api/ok')));
  assert.equal(missing.length, 4, JSON.stringify(missing));
  // разрешённые слои приложения — только свои пути, и не больше своего числа
  const b = express();
  b.use(['/api/v1', '/api/v4'], (_q, _r, next) => next());
  b.use('/api/v4', (_q, _r, next) => next());
  b.use('/api/deals/:id', signedIn, (_q, _r, next) => next());
  assert.deepEqual(undeclaredRoutes(b), []);
  b.use('/api/deals/:id', (_q, _r, next) => next());
  b.use('/api', (_q, _r, next) => next());
  assert.equal(undeclaredRoutes(b).length, 2, JSON.stringify(undeclaredRoutes(b)));
});

test('поведение: вход, право, любое из прав, открытый маршрут, ключ API', async () => {
  const test$ = express();
  test$.get('/api/t/need', need('deals.edit'), (_q, r) => r.json({ ok: 1 }));
  test$.get('/api/t/need2', need('deals.edit', 'deals.delete'), (_q, r) => r.json({ ok: 1 }));
  test$.get('/api/t/any', needAny('deals.delete', 'deals.edit'), (_q, r) => r.json({ ok: 1 }));
  test$.get('/api/t/signed', signedIn, (_q, r) => r.json({ ok: 1 }));
  test$.get('/api/t/open', open('проверка'), (_q, r) => r.json({ ok: 1 }));
  test$.get('/api/t/key', apiKey('crm:read'), (req, r) => r.json({ key: req.apiKey.name }));
  test$.get('/api/t/untagged', (_q, r) => r.json({ ok: 1 }));
  test$.use('/api/t/mw', (_q, _r, next) => next());
  const main = app.listen(0, '127.0.0.1');
  const side = test$.listen(0, '127.0.0.1');
  await Promise.all([main, side].map(s => new Promise(resolve => s.once('listening', resolve))));
  const mainBase = `http://127.0.0.1:${main.address().port}/api`;
  const sideBase = `http://127.0.0.1:${side.address().port}/api/t`;
  let cookie = '';
  const login = async (path, body) => {
    const response = await fetch(mainBase + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    cookie = response.headers.get('set-cookie').split(';')[0];
    return response.json();
  };
  const get = async (path, headers = {}) => {
    const response = await fetch(sideBase + path, { headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } });
    return { status: response.status, body: await response.json() };
  };
  try {
    // без входа
    assert.deepEqual(await get('/need'), { status: 401, body: { error: 'Нужен вход в систему' } });
    assert.equal((await get('/signed')).status, 401);
    assert.equal((await get('/any')).status, 401);
    assert.equal((await get('/open')).status, 200);

    await login('/setup', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    assert.equal((await get('/need2')).status, 200); // владелец: все права
    const ownerReq = await fetch(mainBase + '/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'М',
        email: 'm@example.test',
        password: 'member-password',
        role_id: roleForOld(db, { role: 'member' }),
      }),
    });
    const member = await ownerReq.json();
    const roleId = db.prepare('SELECT role_id FROM users WHERE id=?').get(member.id).role_id;
    db.prepare('UPDATE roles SET rights_json=? WHERE id=?').run('["deals.edit"]', roleId);
    await login('/login', { email: 'm@example.test', password: 'member-password' });

    assert.deepEqual(await get('/need'), { status: 200, body: { ok: 1 } });
    assert.deepEqual(await get('/need2'), { status: 403, body: { error: 'Нет прав на это действие' } });
    assert.equal((await get('/any')).status, 200);
    assert.equal((await get('/signed')).status, 200);

    // ключ API
    const token = newKeyToken();
    const noScope = newKeyToken();
    const add = db.prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json) VALUES (?,?,?,?)');
    add.run('ключ', sha256(token), keyPrefix(token), '["crm:read"]');
    add.run('без права', sha256(noScope), keyPrefix(noScope), '["leads:write"]');
    cookie = '';
    assert.deepEqual(await get('/key'), { status: 401, body: { error: 'Нужен действующий ключ API' } });
    assert.deepEqual(await get('/key', { Authorization: `Bearer ${noScope}` }), {
      status: 403,
      body: { error: 'У ключа нет нужного права' },
    });
    assert.deepEqual(await get('/key', { Authorization: `Bearer ${token}` }), { status: 200, body: { key: 'ключ' } });
    assert.ok(db.prepare("SELECT last_used_at FROM api_keys WHERE name='ключ'").get().last_used_at);

    // поиск маршрутов без объявления
    const missing = undeclaredRoutes(test$);
    // app.use('/api/t/mw') тоже без объявления: слой под /api вне списка разрешённых
    assert.equal(missing.length, 2, JSON.stringify(missing));
    assert.equal(missing[0], 'GET /api/t/untagged');
    assert.match(missing[1], /^USE /);
    const declared = declaredRoutes(test$).map(r => `${r.method} ${r.path} ${r.access.type}`);
    assert.ok(declared.includes('GET /api/t/need need'));
    assert.ok(declared.includes('GET /api/t/open open'));
    assert.ok(!declared.some(line => line.includes('untagged') || line.includes('/mw')));
  } finally {
    main.close();
    side.close();
  }
});

test('настройки: право проверяется по HTTP', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (cookie, method, path, body) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return {
      status: response.status,
      cookie: response.headers.get('set-cookie')?.split(';')[0],
      body: await response.json(),
    };
  };
  try {
    assert.equal((await call('', 'GET', '/status')).status, 200);
    // владельца завёл предыдущий тест этого файла (общая база)
    const ownerCookie = (
      await call('', 'POST', '/login', { email: 'admin@example.test', password: 'passphrase-for-tests' })
    ).cookie;
    const made = await call(ownerCookie, 'POST', '/users', {
      name: 'Н',
      email: 'n5@example.test',
      password: 'member-password',
      role_id: roleForOld(db, { role: 'member' }),
    });
    const roleId = db.prepare('SELECT role_id FROM users WHERE id=?').get(made.body.id).role_id;
    db.prepare('UPDATE roles SET rights_json=? WHERE id=?').run('["deals.edit"]', roleId);
    const memberCookie = (await call('', 'POST', '/login', { email: 'n5@example.test', password: 'member-password' }))
      .cookie;

    assert.equal((await call(memberCookie, 'GET', '/pipelines')).status, 200);
    const denied = await call(memberCookie, 'POST', '/pipelines', { name: 'Тест' });
    assert.deepEqual([denied.status, denied.body], [403, { error: 'Нет прав на это действие' }]);
    assert.equal((await call(memberCookie, 'GET', '/integrations/keys')).status, 403);
    assert.equal((await call(ownerCookie, 'GET', '/integrations/keys')).status, 200);
    assert.equal((await call('', 'GET', '/pipelines')).status, 401);
  } finally {
    server.close();
  }
});

// маршруты данных: невидимая сделка = несуществующая, право по виду массового действия,
// выгрузка по праву, отмена перепроверяет права и видимость
test('данные: чужая сделка — 404, массовые действия, выгрузка и отмена — по праву', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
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
      // CSV и прочий текст — как есть
    }
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], body: parsed };
  };
  let roleNo = 0;
  // своя роль сотрудника: права и охват сделок задаются тестом
  const role = (rights, scope = 'all') =>
    db
      .prepare('INSERT INTO roles (name,kind,rights_json,deal_scope,pipeline_scope,updated_at) VALUES (?,?,?,?,?,?)')
      .run(`Тест 6.${++roleNo}`, 'staff', JSON.stringify(rights), scope, 'all', Math.floor(Date.now() / 1000))
      .lastInsertRowid;
  const setRole = (roleId, rights, scope) =>
    db
      .prepare('UPDATE roles SET rights_json=?,deal_scope=?,updated_at=updated_at+1 WHERE id=?')
      .run(JSON.stringify(rights), scope, roleId);
  try {
    const owner = (await call('', 'POST', '/login', { email: 'admin@example.test', password: 'passphrase-for-tests' }))
      .cookie;
    const member = async (email, roleId) => {
      const made = await call(owner, 'POST', '/users', {
        name: email,
        email,
        password: 'member-password',
        role_id: roleForOld(db, { role: 'member' }),
      });
      assert.equal(made.status, 201);
      db.prepare('UPDATE users SET role_id=? WHERE id=?').run(roleId, made.body.id);
      return (await call('', 'POST', '/login', { email, password: 'member-password' })).cookie;
    };
    const pipeline = (await call(owner, 'POST', '/pipelines', { name: 'Задача 6' })).body;
    const [stage] = (await call(owner, 'GET', `/stages?pipeline_id=${pipeline.id}`)).body;
    const newDeal = async name => (await call(owner, 'POST', '/deals', { name, stage_id: stage.id })).body.id;

    // менеджер «только свои»: чужая и несуществующая сделка неразличимы
    const foreign = await newDeal('Чужая');
    const own = await member(
      'own6@example.test',
      role(['deals.create', 'deals.edit', 'deals.delete', 'notes.create'], 'own'),
    );
    const hidden = await call(own, 'GET', `/deals/${foreign}`);
    const missing = await call(own, 'GET', '/deals/999999');
    assert.deepEqual([hidden.status, hidden.body], [404, { error: 'Сделка не найдена' }]);
    assert.deepEqual([missing.status, missing.body], [hidden.status, hidden.body]);
    assert.equal((await call(own, 'PATCH', `/deals/${foreign}`, { name: 'Нельзя' })).status, 404);
    assert.equal((await call(own, 'POST', `/deals/${foreign}/notes`, { body: 'Нельзя' })).status, 404);

    // массовое действие: правка есть, удаления нет
    const editor = await member('edit6@example.test', role(['deals.edit']));
    const [a, b] = [await newDeal('Массовая 1'), await newDeal('Массовая 2')];
    const removeAll = await call(editor, 'POST', '/deals/bulk', {
      ids: [a, b],
      action: 'delete',
      loss_reason: 'Дубль',
    });
    assert.deepEqual([removeAll.status, removeAll.body], [403, { error: 'Нет прав на это действие' }]);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM deals WHERE id IN (?,?) AND deleted_at IS NULL').get(a, b).n, 2);
    const tagged = await call(editor, 'POST', '/deals/bulk', {
      ids: [a, b],
      action: 'tags',
      mode: 'add',
      tags: 'Шесть',
    });
    assert.equal(tagged.status, 200);

    // выгрузка контактов — только с contacts.export
    const noExport = await member('noexp6@example.test', role(['contacts.create', 'contacts.edit']));
    const exported = await call(noExport, 'GET', '/export/contacts.csv');
    assert.deepEqual([exported.status, exported.body], [403, { error: 'Нет прав на это действие' }]);
    const exportRoute = declaredRoutes(app).find(r => r.method === 'GET' && r.path === '/api/export/:kind.csv');
    assert.deepEqual(exportRoute.access, { type: 'need', codes: ['contacts.export'] });

    // отмена удаления: роль потеряла право создавать сделки — 403, сделка остаётся удалённой
    const undoRole = role(['deals.create', 'deals.delete']);
    const deleter = await member('undo6@example.test', undoRole);
    const doomed = await newDeal('Удалится');
    const removed = await call(deleter, 'DELETE', `/deals/${doomed}`, { reason: 'Дубль' });
    assert.equal(removed.status, 200);
    setRole(undoRole, ['deals.delete'], 'all');
    const denied = await call(deleter, 'POST', `/undo/${removed.body.undo.token}`);
    assert.deepEqual([denied.status, denied.body], [403, { error: 'Нет прав на это действие' }]);
    assert.ok(db.prepare('SELECT deleted_at FROM deals WHERE id=?').get(doomed).deleted_at);
    // сделка стала невидимой (охват «свои», ответственный — владелец CRM) — тоже 403
    setRole(undoRole, ['deals.create', 'deals.delete'], 'own');
    assert.equal((await call(deleter, 'POST', `/undo/${removed.body.undo.token}`)).status, 403);
    assert.ok(db.prepare('SELECT deleted_at FROM deals WHERE id=?').get(doomed).deleted_at);
    // право и видимость вернулись — отмена срабатывает: отказ не тратил отметку
    setRole(undoRole, ['deals.create', 'deals.delete'], 'all');
    assert.equal((await call(deleter, 'POST', `/undo/${removed.body.undo.token}`)).status, 200);
    assert.equal(db.prepare('SELECT deleted_at FROM deals WHERE id=?').get(doomed).deleted_at, null);

    // запись в теле запроса: чужая, удалённая в корзину и несуществующая отвечают одинаково
    const tasker = await member(
      'task6@example.test',
      role(['tasks.create', 'deals.create', 'deals.delete', 'contacts.create'], 'own'),
    );
    const mine = (await call(tasker, 'POST', '/deals', { name: 'Своя в корзину', stage_id: stage.id })).body.id;
    assert.equal((await call(tasker, 'DELETE', `/deals/${mine}`, { reason: 'Дубль' })).status, 200);
    const taskFor = async dealId => {
      const answer = await call(tasker, 'POST', '/tasks', { title: 'Позвонить', deal_id: dealId });
      return [answer.status, answer.body];
    };
    const missingDeal = await taskFor(999999);
    assert.equal(missingDeal[0], 400);
    assert.deepEqual(await taskFor(foreign), missingDeal);
    assert.deepEqual(await taskFor(mine), missingDeal);
    // компания без «Базы»: чужая — как несуществующая
    const company = (await call(owner, 'POST', '/companies', { name: 'Чужая компания 6' })).body.id;
    const contactWith = async companyId => {
      const answer = await call(tasker, 'POST', '/contacts', { name: 'Иван', company_id: companyId });
      return [answer.status, answer.body];
    };
    const missingCompany = await contactWith(999999);
    assert.equal(missingCompany[0], 400);
    assert.deepEqual(await contactWith(company), missingCompany);
    const dealWith = async body => {
      const answer = await call(tasker, 'POST', '/deals', { name: 'С чужой', stage_id: stage.id, ...body });
      return [answer.status, answer.body];
    };
    assert.deepEqual(await dealWith({ company_id: company }), await dealWith({ company_id: 999999 }));
  } finally {
    server.close();
  }
});

// общий каталог базы убираем после всех тестов файла
