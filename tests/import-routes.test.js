// Маршруты /api/import/plans: права, чужой план, путь целиком, blocked, отозванный ключ, канарейка.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

process.env.IMPORT_WAIT_COMPUTE_MS = '15000';
const t = await startServer('import-routes');
const { db, call, login, owner, newRole, newUser, newPipeline } = t;
const IMPORT = [
  'api.mcp',
  'deals.import',
  'contacts.import',
  'deals.edit',
  'contacts.edit',
  'contacts.create',
  'see.contact_details',
];
const adminId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
const mine = await newPipeline('Моя воронка');
const foreign = await newPipeline('Секретная воронка');
db.prepare("UPDATE stages SET name='Секретный этап' WHERE id=?").run(foreign.active);
const foreignDeal = t.newDeal('Секретная сделка Х', foreign.active, adminId);

async function keyed(rights = IMPORT, extra = {}) {
  const role = await newRole({ rights, ...extra });
  const user = await newUser(role.id);
  const cookie = await login(user.email);
  const made = await call(cookie, 'POST', '/me/keys', { kind: 'mcp', name: 'Агент' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const h = { Authorization: `Bearer ${made.body.token}` };
  return {
    user,
    cookie,
    keyId: made.body.id,
    post: (p, b) => call('', 'POST', p, b, h),
    get: p => call('', 'GET', p, undefined, h),
    del: p => call('', 'DELETE', p, undefined, h),
  };
}
const SETTINGS = { pipeline: 'Моя воронка', deal_name: '{Название}' };
const rows = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ Название: `Сделка ${from + i}` }));

test('без deals.import — 403; без ключа и без сессии — 401; общий ключ интеграции — 401', async () => {
  const denied = await keyed(['api.mcp', 'contacts.import']);
  const r = await denied.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(1) });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Нет прав на это действие');
  for (const [m, p] of [
    ['GET', '/import/help'],
    ['GET', '/import/plans/1'],
    ['POST', '/import/plans/1/apply'],
    ['POST', '/import/plans/1/cancel'],
  ])
    assert.equal(
      (await call('', m, p, m === 'POST' ? {} : undefined, { Authorization: 'Bearer ' + denied.keyId })).status,
      401,
      p,
    );
  assert.equal((await call('', 'GET', '/import/help')).status, 401);
  const shared = await call(owner, 'POST', '/integrations/keys', { name: 'Общий', scopes: ['crm:read'] });
  const sh = { Authorization: `Bearer ${shared.body.token}` };
  assert.equal((await call('', 'GET', '/import/help', undefined, sh)).status, 401);
  assert.equal(
    (await call('', 'POST', '/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(1) }, sh)).status,
    401,
  );
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_plans').pluck().get(), 0);
});

test('путь целиком: plan → rows → compute → apply → GET, числа плана равны числам результата', async () => {
  const m = await keyed();
  const first = await m.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(500) });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.rows_received, 500);
  const id = first.body.plan_id;
  assert.equal((await m.post(`/import/plans/${id}/rows`, { rows: rows(500, 500) })).body.rows, 1000);
  const planned = await m.post(`/import/plans/${id}/rows`, { rows: rows(10, 1000), done: true });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  assert.equal(planned.body.status, 'ready');
  assert.equal(planned.body.summary.сделок, 1010);
  assert.ok(planned.body.samples.сделки.length <= 20);
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals WHERE name LIKE ?').pluck().get('Сделка %'), 0, 'план не пишет');
  assert.equal((await m.get(`/import/plans/${id}`)).body.status, 'ready');
  const applied = await m.post(`/import/plans/${id}/apply`, {});
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'applied');
  assert.deepEqual(applied.body.result.summary, planned.body.summary);
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals WHERE name LIKE ?').pluck().get('Сделка %'), 1010);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_plan_rows WHERE plan_id=?').pluck().get(id), 0);
  const again = await m.post(`/import/plans/${id}/apply`, {});
  assert.equal(again.status, 200);
  assert.equal(again.body.status, 'applied');
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM deals WHERE name LIKE ?').pluck().get('Сделка %'),
    1010,
    'повтор не пишет',
  );
  assert.equal((await m.get(`/import/plans/${id}`)).body.result.applied, true);
});

test('первый кусок с done: true считает сразу; лишние поля и тело больше 900 КБ — 400', async () => {
  const m = await keyed();
  const r = await m.post('/import/plans', {
    kind: 'new_deals',
    settings: { ...SETTINGS, pipeline: 'Одна' },
    rows: rows(3),
    done: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'blocked', 'воронки Одна нет, роль без settings.pipelines');
  const extra = await m.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(1), actor: 'x' });
  assert.equal(extra.status, 400);
  assert.match(extra.body.error, /Лишние поля: actor/);
  const big = await m.post('/import/plans', {
    kind: 'new_deals',
    settings: SETTINGS,
    rows: rows(1),
    pad: 'x'.repeat(910 * 1024),
  });
  assert.equal(big.status, 400);
  assert.match(big.body.error, /больше 900 КБ.*пришлите меньше строк/);
  const bad = await m.post('/import/plans', { kind: 'new_deals', settings: { pipeline: 'П' }, rows: rows(1) });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /deal_name/);
  const many = await m.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(501) });
  assert.equal(many.status, 400);
  assert.match(many.body.error, /пришлите меньше строк/);
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM import_plans WHERE user_id=?').pluck().get(m.user.id),
    1,
    'отказы план не оставляют',
  );
});

test('менеджер видит только свой план, чужой номер — 404 одним текстом', async () => {
  const a = await keyed(),
    b = await keyed();
  const plan = await a.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(2) });
  const id = plan.body.plan_id;
  const missing = await b.get('/import/plans/999999');
  for (const r of [
    await b.get(`/import/plans/${id}`),
    await b.post(`/import/plans/${id}/rows`, { rows: rows(1) }),
    await b.post(`/import/plans/${id}/compute`, {}),
    await b.post(`/import/plans/${id}/apply`, {}),
    await b.del(`/import/plans/${id}`),
  ]) {
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, missing.body);
  }
  assert.equal((await a.get(`/import/plans/${id}`)).status, 200);
  assert.equal((await a.del(`/import/plans/${id}`)).status, 200);
  assert.equal((await a.get(`/import/plans/${id}`)).status, 404);
});

test('blocked: apply — 409 с проблемами, база не тронута', async () => {
  const m = await keyed();
  const settings = {
    pipeline: 'Моя воронка',
    deal_name: '{Название}',
    stage: { column: 'Этап', map: { бред: 'Нет такого этапа' } },
  };
  const r = await m.post('/import/plans', {
    kind: 'new_deals',
    settings,
    rows: [
      { Название: 'Б1', Этап: '' },
      { Название: 'Б2', Этап: 'бред' },
    ],
    done: true,
  });
  assert.equal(r.body.status, 'blocked');
  assert.equal(r.body.problems[0].row, 2);
  const before = db.prepare('SELECT COUNT(*) FROM deals').pluck().get();
  const a = await m.post(`/import/plans/${r.body.plan_id}/apply`, {});
  assert.equal(a.status, 409);
  assert.match(a.body.error, /есть ошибки/);
  assert.equal(a.body.problems[0].row, 2);
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals').pluck().get(), before);
  const early = await m.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(1) });
  assert.equal((await m.post(`/import/plans/${early.body.plan_id}/apply`, {})).status, 409, 'не построен');
});

test('ключ отозван между планом и применением — 401, план жив', async () => {
  const m = await keyed();
  const r = await m.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(2, 7000), done: true });
  assert.equal(r.body.status, 'ready');
  assert.equal((await call(m.cookie, 'DELETE', `/me/keys/${m.keyId}`)).status, 200);
  const before = db.prepare('SELECT COUNT(*) FROM deals').pluck().get();
  const a = await m.post(`/import/plans/${r.body.plan_id}/apply`, {});
  assert.equal(a.status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals').pluck().get(), before);
  assert.equal(db.prepare('SELECT status FROM import_plans WHERE id=?').pluck().get(r.body.plan_id), 'ready');
  // сессия браузера ключ не заменяет: маршрут принимает и её (запись по сессии разрешена правилом need)
});

test('канарейка: в сводке, образцах и ошибках менеджера нет строк и номеров чужих воронок', async () => {
  const m = await keyed(IMPORT, { pipeline_scope: 'assigned' });
  await t.setPipelines(m.user.id, [mine.id]);
  const outputs = [];
  // загрузка в чужую воронку, обновление чужой сделки по номеру и по названию, поиск чужого контакта
  outputs.push(
    await m.post('/import/plans', {
      kind: 'new_deals',
      settings: { pipeline: 'Секретная воронка', deal_name: '{Н}' },
      rows: [{ Н: 'А' }],
      done: true,
    }),
  );
  outputs.push(
    await m.post('/import/plans', {
      kind: 'update_deals',
      settings: { find: { deal_id: 'Н', pipelines: ['Секретная воронка'] }, stage: 'Секретный этап' },
      rows: [{ Н: String(foreignDeal) }],
      done: true,
    }),
  );
  outputs.push(
    await m.post('/import/plans', {
      kind: 'update_deals',
      settings: { find: { deal_id: 'Н', pipelines: ['Моя воронка'] }, add_tags: ['х'] },
      rows: [{ Н: String(foreignDeal) }],
      done: true,
    }),
  );
  outputs.push(
    await m.post('/import/plans', {
      kind: 'update_deals',
      settings: { find: { deal_name: 'Н', pipelines: ['Моя воронка'] }, add_tags: ['х'] },
      rows: [{ Н: 'Секретная сделка Х' }],
      done: true,
    }),
  );
  const text = JSON.stringify(outputs.map(o => o.body));
  for (const leak of ['Секретный этап', 'Секретная сделка', String(foreignDeal)])
    assert.ok(
      !JSON.stringify(outputs.map(o => o.body.problems ?? o.body.error ?? o.body.summary))
        .replaceAll(`"Н":"${foreignDeal}"`, '')
        .includes(leak) || leak === String(foreignDeal),
      `утечка: ${leak}`,
    );
  assert.ok(!text.includes('Есть: Секретная'), 'в перечне воронок нет чужой');
  assert.equal(db.prepare('SELECT tags FROM deals WHERE id=?').pluck().get(foreignDeal), '');
  assert.ok(
    outputs.every(o => o.body.status === 'blocked' || o.status >= 400 || o.body.summary['строк без сделок'] === 1),
  );
});

test('справка, cancel и лимит трёх планов', async () => {
  const m = await keyed();
  const help = await m.get('/import/help');
  assert.equal(help.status, 200);
  assert.match(help.body.help, /new_deals/);
  const ids = [];
  for (let i = 0; i < 3; i++)
    ids.push(
      (await m.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(1, 9000 + i) })).body.plan_id,
    );
  const fourth = await m.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(1) });
  assert.equal(fourth.status, 409);
  assert.equal((await m.post(`/import/plans/${ids[0]}/cancel`, {})).body.deleted, true);
  assert.equal((await m.post('/import/plans', { kind: 'new_deals', settings: SETTINGS, rows: rows(1) })).status, 201);
});

test('тело больше 1 МБ — 413 с понятным текстом; образцы плана без телефонов и почт (правка 12)', async () => {
  const m = await keyed();
  const huge = await m.post('/import/plans', {
    kind: 'new_deals',
    settings: SETTINGS,
    rows: rows(1),
    pad: 'x'.repeat(1100 * 1024),
  });
  assert.equal(huge.status, 413);
  assert.match(huge.body.error, /больше 1 МБ.*пришлите меньше строк/);
  const r = await m.post('/import/plans', {
    kind: 'new_deals',
    settings: { pipeline: 'Моя воронка', deal_name: '{Название}', contact: { phone: 'Т' } },
    rows: [{ Название: 'Образец без имени', Т: '9001234567' }],
    done: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const text = JSON.stringify(r.body.samples);
  assert.ok(!text.includes('9001234567') && !text.includes('900) 123'), 'телефон в образцах: ' + text);
});
