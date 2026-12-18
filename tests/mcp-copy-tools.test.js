// Инструменты MCP copy_pipeline и copy_leads: предпросмотр без записи, копирование в правах сотрудника
// и защита от повтора: тот же request_id второй раз ничего не копирует и отдаёт прежний итог (server/routes/copy.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpRequest, mcpTool, startServer } from './access-helpers.mjs';

const t = await startServer('mcp-copy-tools');
const { db, base, call, owner, login, newRole, newUser, newPipeline, newDeal } = t;
const url = base + '/mcp';
const admin = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
const count = (sql, ...params) =>
  db
    .prepare(sql)
    .pluck()
    .get(...params);

async function agentOf(cookie) {
  const made = await call(cookie, 'POST', '/me/keys', { kind: 'mcp', name: 'Агент копий' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const h = { Authorization: `Bearer ${made.body.token}` };
  return {
    tool: (name, args) => mcpTool(url, h, name, args),
    names: async () => (await mcpRequest(url, h, 'tools/list', {})).tools.map(x => x.name),
  };
}

test('copy_pipeline: preview ничего не пишет; копия с request_id одна, повтор — тот же итог с repeated', async () => {
  const p = await newPipeline('Воронка для MCP-копии');
  newDeal('Сделка MCP-копии', p.active, admin);
  const a = await agentOf(owner);
  assert.ok((await a.names()).includes('copy_pipeline'));
  const pipelinesBefore = count('SELECT COUNT(*) FROM pipelines');

  const preview = await a.tool('copy_pipeline', { pipeline_id: p.id, preview: true });
  assert.equal(preview.isError, false, preview.text);
  assert.equal(preview.json.count, 1);
  assert.deepEqual(preview.json.hidden, []);
  assert.equal(count('SELECT COUNT(*) FROM pipelines'), pipelinesBefore);

  const noId = await a.tool('copy_pipeline', { pipeline_id: p.id });
  assert.equal(noId.isError, true);
  assert.match(noId.text, /request_id/);

  const args = { pipeline_id: p.id, name: 'MCP-копия', request_id: 'copy-1' };
  const first = await a.tool('copy_pipeline', args);
  assert.equal(first.isError, false, first.text);
  assert.equal(first.json.copied, 1);
  const again = await a.tool('copy_pipeline', args);
  assert.equal(again.isError, false, again.text);
  assert.equal(again.json.id, first.json.id);
  assert.equal(again.json.repeated, true);
  assert.equal(count("SELECT COUNT(*) FROM pipelines WHERE name='MCP-копия'"), 1);
  // в журнале сделки копия подписана «через MCP»
  const copyDeal = count(
    'SELECT d.id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=? LIMIT 1',
    first.json.id,
  );
  assert.equal(count('SELECT via FROM activity WHERE deal_id=? ORDER BY id LIMIT 1', copyDeal), 'mcp');

  // новый request_id — новая копия
  const second = await a.tool('copy_pipeline', { ...args, request_id: 'copy-2' });
  assert.notEqual(second.json.id, first.json.id);
  assert.equal(count("SELECT COUNT(*) FROM pipelines WHERE name='MCP-копия'"), 2);
});

test('copy_leads: копии на этапе, повтор с тем же request_id не копирует второй раз; отказ не запоминается', async () => {
  const from = await newPipeline('Откуда MCP'),
    to = await newPipeline('Куда MCP');
  const a = newDeal('MCP первая', from.active, admin),
    b = newDeal('MCP вторая', from.active, admin);
  const agent = await agentOf(owner);
  const inTo = () =>
    count('SELECT COUNT(*) FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=?', to.id);

  // этап отказа без причины — отказ; тот же request_id потом проходит: отказ не запоминается
  const lostNoReason = await agent.tool('copy_leads', { lead_ids: [a], status_id: to.lost, request_id: 'leads-1' });
  assert.equal(lostNoReason.isError, true);
  const args = { lead_ids: [a, b], status_id: to.active, request_id: 'leads-1' };
  const first = await agent.tool('copy_leads', args);
  assert.equal(first.isError, false, first.text);
  assert.equal(first.json.copied, 2);
  const again = await agent.tool('copy_leads', args);
  assert.equal(again.json.repeated, true);
  assert.equal(again.json.first_id, first.json.first_id);
  assert.equal(inTo(), 2);

  // request_id — у каждого сотрудника свой: чужой с тем же request_id копирует своё
  const role = await newRole({ name: 'Копирует сделки', deal_scope: 'all', rights: ['api.mcp', 'deals.create'] });
  const manager = await agentOf(await login((await newUser(role.id)).email));
  assert.ok(!(await manager.names()).includes('copy_pipeline'));
  const his = await manager.tool('copy_leads', { lead_ids: [a], status_id: to.active, request_id: 'leads-1' });
  assert.equal(his.isError, false, his.text);
  assert.equal(his.json.repeated, undefined);
  assert.equal(inTo(), 3);
  // копию воронки менеджер не делает: «Нет прав»
  const denied = await manager.tool('copy_pipeline', { pipeline_id: from.id, request_id: 'x' });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /Нет прав/);
});

test('повтор, пока первое копирование идёт, ждёт его итог и не копирует второй раз', async () => {
  const from = await newPipeline('Откуда параллельно'),
    to = await newPipeline('Куда параллельно');
  const ids = Array.from({ length: 30 }, (_, i) => newDeal(`Параллельная ${i}`, from.active, admin));
  const body = { ids, stage_id: to.active, request_id: 'parallel-1' };
  const [one, two] = await Promise.all([
    call(owner, 'POST', '/deals/bulk-copy', body),
    call(owner, 'POST', '/deals/bulk-copy', body),
  ]);
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(two.status, 200, JSON.stringify(two.body));
  assert.equal(one.body.first_id, two.body.first_id);
  assert.equal([one.body.repeated, two.body.repeated].filter(Boolean).length, 1);
  assert.equal(count('SELECT COUNT(*) FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=?', to.id), 30);
  assert.equal((await call(owner, 'POST', '/deals/bulk-copy', { ...body, request_id: 'x'.repeat(101) })).status, 400);
});
