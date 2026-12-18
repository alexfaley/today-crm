// Инструкция агенту: общая часть и часть по ключу — имя сотрудника, роль, охват сделок и
// воронок, недоступные роли инструменты. Права не меняет: охват и воронки берутся из политики.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';
import { accessFor } from '../server/access/policy.js';
import { instructionsFor } from '../server/mcp/instructions.js';
import { handleMessage, MODERN } from '../server/mcp/protocol.js';

const s = await startServer('mcp-instructions');

// запрос сотрудника, как его собирает вход по ключу: req.user (имя, роль) и req.access (роль, охват)
function requestOf(userId) {
  const row = s.db
    .prepare(
      'SELECT u.id,u.name,u.email,u.group_id,u.role_id,r.name role_name,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=?',
    )
    .get(userId);
  return {
    user: { id: row.id, name: row.name, email: row.email, role_name: row.role_name },
    access: accessFor(row),
    headers: { authorization: 'Bearer tcrm_секретный_ключ_123' },
  };
}
const MANAGER_RIGHTS = ['deals.edit', 'notes.create', 'tasks.create', 'tasks.edit', 'see.notes'];
const DENIED = ['reaction', 'report', 'compare_managers'];

test('менеджер «только свои»: имя, роль, «свои сделки», строка «Недоступно вашей роли: report, compare_managers, reaction»', async () => {
  const role = await s.newRole({
    name: 'Менеджер по MCP',
    deal_scope: 'own',
    pipeline_scope: 'all',
    rights: MANAGER_RIGHTS,
  });
  const user = await s.newUser(role.id);
  const text = instructionsFor(requestOf(user.id), { denied: DENIED });
  assert.match(text, new RegExp(`от имени сотрудника ${user.name}, роль «Менеджер по MCP»`));
  assert.match(text, /Видно то же, что ему: свои сделки, все воронки\./);
  assert.match(text, /^Недоступно вашей роли: report, compare_managers, reaction\.$/m);
  // недоступный инструмент не советуется в сценариях
  assert.match(text, /сводка по воронке — aggregate/);
  assert.doesNotMatch(text, /— report/);
  assert.match(text, /Запись: move_lead_stage, add_task, complete_task, add_note/);
  assert.match(text, /«Нет прав»/);
  assert.match(text, /«Не найдено или нет доступа»/);
  assert.match(text, /all_pages/);
  // звонки и переписка — только чтение
  assert.match(text, /звонки, сообщения и письма — list_communications по сделке, контакту или за период/);
  assert.doesNotMatch(
    instructionsFor(requestOf(user.id), { denied: [...DENIED, 'list_communications'] }),
    /звонки, сообщения и письма/,
  );
  // отдел — «сделки отдела»
  const team = await s.newRole({ name: 'Старший по отделу', deal_scope: 'group', rights: MANAGER_RIGHTS });
  const lead = await s.newUser(team.id);
  s.setGroup(lead.id, s.newGroup());
  assert.match(
    instructionsFor(requestOf(lead.id), { denied: [] }),
    /Видно то же, что ему: сделки отдела, все воронки\./,
  );
});

test('назначенные воронки: названия только назначенных', async () => {
  const sales = await s.newPipeline('Продажи');
  const fairs = await s.newPipeline('Выставки');
  await s.newPipeline('Скрытая воронка');
  const role = await s.newRole({ name: 'Выставочный', deal_scope: 'own', pipeline_scope: 'assigned', rights: [] });
  const user = await s.newUser(role.id);
  await s.setPipelines(user.id, [sales.id, fairs.id]);
  const text = instructionsFor(requestOf(user.id), { denied: ['move_lead_stage'] });
  assert.match(text, /Видно то же, что ему: свои сделки, воронки: Выставки, Продажи\./);
  assert.doesNotMatch(text, /Скрытая/);
  // записи нет — шаг «Запись» без недоступного инструмента
  assert.match(text, /Запись: add_task, complete_task, add_note/);
  // без назначенных воронок
  const empty = await s.newUser(role.id);
  assert.match(instructionsFor(requestOf(empty.id), {}), /свои сделки, воронок не назначено\./);
});

test('администратор: «все сделки», строки «Недоступно» нет', () => {
  const admin = s.db.prepare('SELECT id FROM users WHERE email=?').pluck().get('admin@example.test');
  const req = requestOf(admin);
  const text = instructionsFor(req, { denied: [] });
  assert.match(text, new RegExp(`от имени сотрудника ${req.user.name}, роль «${req.user.role_name}»`));
  assert.match(text, /Видно то же, что ему: все сделки, все воронки\./);
  assert.doesNotMatch(text, /Недоступно/);
  assert.match(text, /сводка по воронке — report или aggregate/);
});

test('не длиннее 4000 знаков; в тексте нет ключа и почты сотрудника', async () => {
  const role = await s.newRole({ name: 'Много воронок', deal_scope: 'own', pipeline_scope: 'assigned', rights: [] });
  const user = await s.newUser(role.id);
  // имя с переносом строки и очень длинное — в обход формы, как могло лечь из старой базы
  s.db.prepare('UPDATE users SET name=? WHERE id=?').run('Иван\nПетров   ' + 'очень длинное имя '.repeat(20), user.id);
  const insert = s.db.prepare('INSERT INTO pipelines (name) VALUES (?)');
  const ids = [];
  for (let i = 0; i < 120; i++) ids.push(Number(insert.run(`Воронка ${i} ${'x'.repeat(150)}`).lastInsertRowid));
  const link = s.db.prepare('INSERT INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)');
  for (const id of ids) link.run(user.id, id);
  const req = requestOf(user.id);
  const text = instructionsFor(req, {
    denied: ['report', 'compare_managers', 'reaction', 'move_lead_stage', 'add_task', 'complete_task', 'add_note'],
  });
  assert.ok(text.length <= 4000, `длина ${text.length}`);
  assert.match(text, /и ещё \d+/);
  assert.doesNotMatch(text, /Иван\n/);
  assert.doesNotMatch(text, /@/);
  assert.doesNotMatch(text, /tcrm_|секретный/);
  assert.ok(!text.includes(req.user.email));
  assert.ok(instructionsFor(requestOf(user.id), {}).length <= 4000);
});

test('initialize и server/discover отдают ту же инструкцию', async () => {
  const role = await s.newRole({ name: 'Проверка протокола', rights: MANAGER_RIGHTS });
  const user = await s.newUser(role.id);
  const req = requestOf(user.id);
  const ctx = {
    serverInfo: { name: 'today-crm', version: '0.0.0' },
    instructions: () => instructionsFor(req, { denied: DENIED }),
    tools: () => [],
    callTool: async () => ({ content: [], isError: false }),
  };
  const legacy = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, {}, ctx);
  const meta = {
    'io.modelcontextprotocol/protocolVersion': MODERN[0],
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const modern = await handleMessage(
    { jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: meta } },
    { 'mcp-protocol-version': MODERN[0], 'mcp-method': 'server/discover' },
    ctx,
  );
  assert.equal(legacy.json.result.instructions, modern.json.result.instructions);
  assert.match(legacy.json.result.instructions, new RegExp(user.name));
});
