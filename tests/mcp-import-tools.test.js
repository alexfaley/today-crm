// Инструменты MCP import_preview, import_apply, import_help.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpRequest, mcpTool, startServer } from './access-helpers.mjs';

process.env.IMPORT_WAIT_APPLY_MS = '300';
process.env.IMPORT_WAIT_COMPUTE_MS = '300';
const t = await startServer('mcp-import-tools');
const { db, base, call, login, newRole, newUser, newPipeline } = t;
const { accessFor } = await import('../server/access/policy.js');
const { instructionsFor, IMPORT_PARAGRAPH } = await import('../server/mcp/instructions.js');
const url = base + '/mcp';
await newPipeline('Загрузка MCP');
const IMPORT = ['api.mcp', 'deals.import', 'contacts.import', 'deals.edit', 'contacts.edit', 'contacts.create'];

async function agent(rights) {
  const role = await newRole({ rights });
  const user = await newUser(role.id);
  const made = await call(await login(user.email), 'POST', '/me/keys', { kind: 'mcp', name: 'Агент' });
  const h = { Authorization: `Bearer ${made.body.token}` };
  return {
    user,
    h,
    tool: (name, args) => mcpTool(url, h, name, args),
    names: async () => (await mcpRequest(url, h, 'tools/list', {})).tools.map(x => x.name),
  };
}
const rows = (n, p = 'М') => Array.from({ length: n }, (_, i) => ({ Название: `${p}${i}` }));
const SETTINGS = { pipeline: 'Загрузка MCP', deal_name: '{Название}' };

test('роль без deals.import: tools/list без import_*, прямой вызов — «Нет прав»', async () => {
  const a = await agent(['api.mcp', 'contacts.import', 'deals.edit']);
  const names = await a.names();
  assert.ok(!names.some(n => n.startsWith('import_')));
  const r = await a.tool('import_help', {});
  assert.equal(r.isError, true);
  assert.match(r.text, /^Ошибка: today CRM ответила 403: /);
  const b = await agent(IMPORT);
  const list = await b.names();
  for (const n of ['import_preview', 'import_apply', 'import_help']) assert.ok(list.includes(n), n);
});

test('import_preview → import_preview(done) → import_apply через /api/mcp ключом менеджера', async () => {
  const a = await agent(IMPORT);
  const help = await a.tool('import_help', {});
  assert.equal(help.isError, false);
  assert.match(help.json.help, /new_deals/);
  const first = await a.tool('import_preview', {
    kind: 'new_deals',
    settings: SETTINGS,
    columns: ['Название'],
    rows: [['Ж0'], ['Ж1']],
  });
  assert.equal(first.isError, false, first.text);
  assert.equal(first.json.status, 'collecting');
  const id = first.json.plan_id;
  const more = await a.tool('import_preview', { plan_id: id, rows: rows(3, 'Ж-') });
  assert.equal(more.json.rows, 5);
  const wrong = await a.tool('import_preview', { plan_id: id, settings: SETTINGS });
  assert.equal(wrong.isError, true);
  assert.match(wrong.text, /Настройки задаются только в первом вызове/);
  const plan = await a.tool('import_preview', { plan_id: id, done: true });
  assert.equal(plan.json.status, 'ready', plan.text);
  assert.equal(plan.json.summary.сделок, 5);
  assert.equal((await a.tool('import_preview', { plan_id: id })).json.status, 'ready');
  const applied = await a.tool('import_apply', { plan_id: id });
  assert.equal(applied.isError, false, applied.text);
  assert.equal(applied.json.status, 'applied');
  assert.equal(db.prepare("SELECT COUNT(*) FROM deals WHERE name LIKE 'Ж%'").pluck().get(), 5);
  const again = await a.tool('import_apply', { plan_id: id });
  assert.equal(again.json.status, 'applied');
  assert.equal(db.prepare("SELECT COUNT(*) FROM deals WHERE name LIKE 'Ж%'").pluck().get(), 5);
  // ошибка маршрута как есть
  const missing = await a.tool('import_apply', { plan_id: 99999 });
  assert.equal(missing.text, 'Ошибка: План не найден');
  assert.equal((await a.tool('import_apply', {})).isError, true);
  // снять план
  const second = await a.tool('import_preview', { kind: 'new_deals', settings: SETTINGS, rows: rows(1, 'Сн') });
  const gone = await a.tool('import_preview', { plan_id: second.json.plan_id, cancel: true });
  assert.equal(gone.json.deleted, true);
});

test('план с ошибками: import_apply отдаёт 409 с номерами строк', async () => {
  const a = await agent(IMPORT);
  const r = await a.tool('import_preview', {
    kind: 'new_deals',
    settings: {
      pipeline: 'Загрузка MCP',
      deal_name: '{Название}',
      stage: { column: 'Э', map: { бред: 'Нет такого' } },
    },
    rows: [
      { Название: 'Е1', Э: '' },
      { Название: 'Е2', Э: 'бред' },
    ],
    done: true,
  });
  assert.equal(r.json.status, 'blocked');
  const apply = await a.tool('import_apply', { plan_id: r.json.plan_id });
  assert.equal(apply.isError, true);
  assert.match(apply.text, /есть ошибки[\s\S]*"row":2/);
});

test('import_apply на долгом применении: «applying», второй вызов — результат (поток замедлен в тесте)', async () => {
  try {
    const a = await agent(IMPORT);
    const r = await a.tool('import_preview', { kind: 'new_deals', settings: SETTINGS, rows: rows(4, 'Д'), done: true });
    assert.equal(r.json.status, 'ready');
    process.env.IMPORT_TEST_SLEEP_MS = '900'; // замедляется только применение
    const slow = await a.tool('import_apply', { plan_id: r.json.plan_id });
    assert.equal(slow.isError, false, slow.text);
    assert.equal(slow.json.status, 'applying');
    assert.match(slow.json.next, /ещё раз/);
    // повторный import_apply во время записи: внешний POST /api/mcp ворота не ждёт, ответ приходит за срок ожидания маршрута
    const t0 = Date.now();
    const again = await a.tool('import_apply', { plan_id: r.json.plan_id });
    assert.ok(Date.now() - t0 < 1500, `повтор ответил за ${Date.now() - t0} мс`);
    assert.ok(['applying', 'applied'].includes(again.json?.status), again.text);
    let last;
    for (let i = 0; i < 20 && last?.json?.status !== 'applied'; i++)
      last = await a.tool('import_apply', { plan_id: r.json.plan_id });
    assert.equal(last.json.status, 'applied');
    assert.equal(db.prepare("SELECT COUNT(*) FROM deals WHERE name LIKE 'Д%'").pluck().get(), 4);
  } finally {
    delete process.env.IMPORT_TEST_SLEEP_MS;
  }
});

test('второй расчёт того же сотрудника, пока идёт первый: 409 с понятным текстом (правка 2.4)', async () => {
  process.env.IMPORT_TEST_SLEEP_MS = '900';
  try {
    const a = await agent(IMPORT);
    const first = await a.tool('import_preview', {
      kind: 'new_deals',
      settings: SETTINGS,
      rows: rows(2, 'Дв1'),
      done: true,
    });
    assert.equal(first.json.status, 'computing', 'расчёт идёт дольше срока ожидания маршрута: ' + first.text);
    const second = await a.tool('import_preview', {
      kind: 'new_deals',
      settings: SETTINGS,
      rows: rows(2, 'Дв2'),
      done: true,
    });
    assert.equal(second.isError, true);
    assert.match(second.text, /уже идёт расчёт или применение/);
    // дождаться конца первого и убедиться, что после него второй считается
    let again;
    for (let i = 0; i < 20 && again?.json?.status !== 'ready'; i++) {
      await new Promise(r => setTimeout(r, 150));
      again = await a.tool('import_preview', { plan_id: first.json.plan_id });
    }
    assert.equal(again.json.status, 'ready');
    delete process.env.IMPORT_TEST_SLEEP_MS;
    const third = await a.tool('import_preview', {
      kind: 'new_deals',
      settings: SETTINGS,
      rows: rows(2, 'Дв3'),
      done: true,
    });
    assert.equal(third.json.status, 'ready');
  } finally {
    delete process.env.IMPORT_TEST_SLEEP_MS;
  }
});

test('instructions: абзац про загрузку до 600 знаков, у администратора всё не длиннее 4000', async () => {
  assert.ok(IMPORT_PARAGRAPH.length <= 600, String(IMPORT_PARAGRAPH.length));
  const row = db
    .prepare(
      'SELECT u.id,u.name,u.email,u.group_id,u.role_id,r.name role_name,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u JOIN roles r ON r.id=u.role_id WHERE u.email=?',
    )
    .get('admin@example.test');
  const req = {
    user: { id: row.id, name: row.name, email: row.email, role_name: row.role_name },
    access: accessFor(row),
  };
  const text = instructionsFor(req, {});
  assert.ok(text.length <= 4000, String(text.length));
  assert.ok(text.includes('import_help') && text.includes(IMPORT_PARAGRAPH));
  const without = instructionsFor(req, { allowed: ['list_pipelines'], denied: ['import_preview'] });
  assert.ok(!without.includes(IMPORT_PARAGRAPH));
});
