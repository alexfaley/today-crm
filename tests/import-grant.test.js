// Допуск загрузки из запроса: права, видимость, ответственные, поля.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const ctx = await startServer('import-grant');
const { db, newRole, newUser, newGroup, setGroup, newPipeline, call, owner } = ctx;
const { importGrant } = await import('../server/access/policy.js');
const grantOf = (id, via = 'mcp') => importGrant({ user: { id }, via });
const adminId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
const IMPORT = ['deals.import', 'contacts.import', 'deals.edit', 'contacts.edit', 'contacts.create'];

test('администратор: все права, все воронки', () => {
  const g = grantOf(adminId);
  assert.ok(g);
  for (const key of [
    'dealsImport',
    'contactsImport',
    'dealsEdit',
    'contactsEdit',
    'contactsCreate',
    'pipelinesAdmin',
    'contactDetails',
  ])
    assert.equal(g[key], true, key);
  assert.equal(g.pipelineIds, null);
  assert.equal(g.vis.deals, 'all');
  assert.equal(g.via, 'mcp');
  assert.ok(g.assignableOwners.some(u => u.id === adminId && u.email === 'admin@example.test'));
});

test('менеджер «только свои» с deals.import: свои сделки, только себя в ответственных', async () => {
  const role = await newRole({ rights: IMPORT });
  const a = await newUser(role.id),
    b = await newUser(role.id);
  const g = grantOf(a.id);
  assert.equal(g.vis.deals, 'own');
  assert.deepEqual(
    g.assignableOwners.map(u => u.id),
    [a.id],
  );
  assert.deepEqual(g.entityOwners, [a.id]);
  assert.equal(g.pipelinesAdmin, false);
  assert.equal(g.contactsImport, true);
  assert.ok(!g.assignableOwners.some(u => u.id === b.id));
});

test('руководитель отдела: ответственные — отдел', async () => {
  const role = await newRole({ deal_scope: 'group', rights: IMPORT });
  const dept = newGroup(),
    other = newGroup();
  const head = await newUser(role.id),
    mate = await newUser(role.id),
    stranger = await newUser(role.id);
  setGroup(head.id, dept);
  setGroup(mate.id, dept);
  setGroup(stranger.id, other);
  const ids = grantOf(head.id)
    .assignableOwners.map(u => u.id)
    .sort();
  assert.deepEqual(ids, [head.id, mate.id].sort());
});

test('роль без deals.import — null; гость — null; чужой и неизвестный сотрудник — null', async () => {
  const role = await newRole({ rights: ['deals.create', 'contacts.import'] });
  const u = await newUser(role.id);
  assert.equal(grantOf(u.id), null);
  assert.equal(grantOf(999999), null);
  assert.equal(importGrant({}), null);
  const guestRole = db.prepare("SELECT id FROM roles WHERE kind='guest' LIMIT 1").pluck().get();
  const gid = Number(
    db
      .prepare('INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,?)')
      .run('Гость', 'g@example.test', 'x', guestRole).lastInsertRowid,
  );
  assert.equal(grantOf(gid), null);
});

test('воронки, base и поля: назначенные воронки, только из API и мессенджеры скрыты от роли', async () => {
  const p1 = await newPipeline('П1');
  await newPipeline('П2');
  const role = await newRole({ pipeline_scope: 'assigned', rights: IMPORT });
  const u = await newUser(role.id);
  await ctx.setPipelines(u.id, [p1.id]);
  const mk = async body => (await call(owner, 'POST', '/custom-fields', body)).body;
  const apiField = await mk({ entity_type: 'deal', name: 'Из API', field_type: 'text', api_only: true });
  const tg = await mk({ entity_type: 'contact', name: 'Telegram', field_type: 'text' });
  const city = await mk({ entity_type: 'contact', name: 'Город', field_type: 'text' });
  const g = grantOf(u.id);
  assert.deepEqual(g.pipelineIds, [p1.id]);
  assert.ok(g.apiOnlyFields.includes(apiField.id), 'api_only по ключу');
  assert.ok(g.hiddenFields.includes(tg.id), 'мессенджер скрыт без see.contact_details');
  assert.ok(!g.hiddenFields.includes(city.id) && !g.apiOnlyFields.includes(city.id));
  // тот же человек без ключа (браузер): api_only не мешает
  assert.ok(!importGrant({ user: { id: u.id } }).apiOnlyFields.includes(apiField.id));
  // с see.contact_details мессенджер доступен
  const rich = await newRole({ rights: [...IMPORT, 'see.contact_details'] });
  const r = await newUser(rich.id);
  assert.ok(!grantOf(r.id).hiddenFields.includes(tg.id));
  assert.equal(grantOf(r.id).contactDetails, true);
});

test('допуск сериализуется (structuredClone) без потерь и заморожен', () => {
  const g = grantOf(adminId);
  assert.deepEqual(structuredClone(g), JSON.parse(JSON.stringify(g)));
  assert.ok(Object.isFrozen(g) && Object.isFrozen(g.vis) && Object.isFrozen(g.assignableOwners));
});

test('«База» открывает контакты и компании для ответственных', async () => {
  const role = await newRole({ rights: [...IMPORT, 'section.base'] });
  const a = await newUser(role.id),
    b = await newUser(role.id);
  const g = grantOf(a.id);
  assert.deepEqual(
    g.assignableOwners.map(u => u.id),
    [a.id],
  );
  assert.ok(g.entityOwners.includes(b.id), 'с Базой ответственным контакта может быть любой включённый');
});
