// Лента истории и события v4 считаются в потоке отчётов (heavyRows). Ответ не
// меняется: эталон — те же запросы в основном потоке (HEAVY_ROWS_INLINE=1, как считалось раньше); и невидимое остаётся
// невидимым: сотрудник «только свои» не получает строк чужих сделок ни в ленте, ни в событиях.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const { db, call, login, owner, newRole, newUser, newPipeline, newDeal } = await startServer('heavy-rows');
const pipe = await newPipeline('Воронка хвостов');
const role = await newRole({ name: 'Свои с примечаниями', rights: ['deals.create', 'see.notes', 'api.mcp'] });
const person = await newUser(role.id);
const mine = await login(person.email);
// v4 — только по ключу сотрудника (Bearer): выпуск сессией, как в браузере
const keyOf = async cookie => {
  const made = await call(cookie, 'POST', '/me/keys', { kind: 'mcp', name: 'Хвосты' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { Authorization: `Bearer ${made.body.token}` };
};
const ownerKey = await keyOf(owner),
  mineKey = await keyOf(mine);
const stages = db.prepare('SELECT id FROM stages WHERE pipeline_id=? ORDER BY sort_order,id').all(pipe.id);

const own = [],
  foreign = [];
for (let i = 0; i < 4; i++) {
  own.push(newDeal(`Моя ${i}`, stages[0].id, person.id));
  foreign.push(newDeal(`Чужая ${i}`, stages[0].id, 1));
}
for (const id of [...own, ...foreign]) {
  await call(owner, 'PATCH', `/deals/${id}`, { stage_id: stages[1].id });
  await call(owner, 'PATCH', `/deals/${id}`, { name: `Сделка ${id} +7 999 123-45-67`, stage_id: stages[0].id });
}
const contact = await call(owner, 'POST', '/contacts', { name: 'Контакт хвостов', email: 'tails@example.test' });
await call(owner, 'PATCH', `/deals/${foreign[0]}`, { contact_id: contact.body.id });

const URLS = [
  '/v4/today/history?limit=250',
  '/v4/today/history?limit=3&page=2',
  `/v4/today/history?filter[entity_type]=leads&filter[entity_id][]=${own[0]}`,
  `/v4/today/history?filter[entity_type]=leads&filter[entity_id][]=${foreign[0]}`,
  '/v4/today/history?filter[entity_type]=contacts',
  '/v4/today/history?query=Сделка',
  '/v4/events?limit=250',
  '/v4/events?limit=3&page=2&order[created_at]=asc',
  `/v4/events?filter[entity_id][]=${foreign[0]}`,
  '/v4/events?filter[type][]=lead_status_changed',
  '/v4/events?filter[type][]=lead_added&filter[type][]=custom_field_value_changed',
];

async function both(key, url) {
  delete process.env.HEAVY_ROWS_INLINE;
  const fresh = await call('', 'GET', url, undefined, key);
  process.env.HEAVY_ROWS_INLINE = '1';
  const old = await call('', 'GET', url, undefined, key);
  delete process.env.HEAVY_ROWS_INLINE;
  return { fresh, old };
}

for (const [who, key] of [
  ['администратор', ownerKey],
  ['только свои', mineKey],
]) {
  test(`${who}: ответ из потока отчётов такой же, как из основного потока`, async () => {
    let total = 0;
    for (const url of URLS) {
      const { fresh, old } = await both(key, url);
      assert.equal(fresh.status, old.status, url);
      assert.deepEqual(fresh.body, old.body, url);
      total += JSON.stringify(fresh.body).length;
    }
    assert.ok(total > 2000, 'эталон не пустой');
  });
}

test('только свои: чужих сделок в ленте и событиях нет', async () => {
  for (const url of ['/v4/today/history?limit=250', '/v4/events?limit=250']) {
    const r = await call('', 'GET', url, undefined, mineKey);
    assert.equal(r.status, 200, url);
    const text = JSON.stringify(r.body);
    for (const id of foreign) {
      assert.ok(!text.includes(`"entity_id":${id},`) && !text.includes(`"entity_id":${id}}`), `${url}: чужая ${id}`);
      assert.ok(!text.includes(`Сделка ${id} `), `${url}: имя чужой ${id}`);
    }
    assert.ok(text.includes(`"entity_id":${own[0]}`), `${url}: своя видна`);
  }
  const hidden = await call('', 'GET', `/v4/events?filter[entity_id][]=${foreign[0]}`, undefined, mineKey);
  const none = await call('', 'GET', '/v4/events?filter[entity_id][]=99999999', undefined, mineKey);
  assert.equal(hidden.status, none.status);
  assert.deepEqual(hidden.body, none.body);
});

test('слот отчётов занят: «только свои» отвечает сразу и тем же, администратор ждёт поток', async () => {
  const { runHeavy } = await import('../server/heavy-pool.js');
  const url = '/v4/events?limit=250';
  const expected = (await call('', 'GET', url, undefined, mineKey)).body;
  const adminExpected = (await call('', 'GET', url, undefined, ownerKey)).body;
  const busy = runHeavy('sleep', { ms: 1200 });
  await new Promise(resolve => setTimeout(resolve, 100)); // поток занял слот
  try {
    const started = Date.now();
    const mineNow = await call('', 'GET', url, undefined, mineKey);
    assert.ok(Date.now() - started < 700, `ответ «только свои» ждал слот: ${Date.now() - started} мс`);
    assert.deepEqual(mineNow.body, expected);
    const adminStarted = Date.now();
    const adminNow = await call('', 'GET', url, undefined, ownerKey);
    assert.ok(Date.now() - adminStarted > 500, 'администратор встал в очередь за отчётом');
    assert.deepEqual(adminNow.body, adminExpected);
  } finally {
    await busy;
  }
});
