// Сторож «403 по каталогу»: каждый маршрут с объявленным правом отказывает сотруднику без прав
// кодом 403 ДО обработчика. Если будущий маршрут проверит право поздно (внутри обработчика, после чтения
// или записи), этот тест это поймает: ответ будет другим или в таблицах появятся новые строки.
// Что доказывает: у каждого маршрута с объявленным правом (need/any) пустая роль получает 403 до обработчика,
// а в таблицах не появляется ни одной строки; ключевые маршруты без ключа отвечают 401.
// Чего НЕ доказывает: что код права верный (у пустой роли любой код даёт 403), что маршрут не понижен до
// signedIn/open, что охват (deal_scope, pipeline_scope) работает и что needAny не слишком широкий. Это закрывают
// снимок объявлений (access-declarations.test.js) и сторож-канарейка. Полным аудитом прав тест не является.
// Второй проход — то же по личному ключу: роль «Пустая» плюс api.personal, запросы с заголовком
// Bearer. Право проверяется раньше решения «только из браузера» (решение контроллера 9): без права — 403 «Нет прав на это
// действие» и у записи в настройки. Маршруты, право которых ключу дано (свои ключи), отвечают по своим правилам:
// список — 200, выпуск — 403 «Это действие — только из браузера». API v4 и v1 с правом сверх входа (keyRule) — 403, и
// /api/mcp ключу API роли без api.mcp — тоже 403.
// Третий проход — через /api/mcp: роль «Пустая» плюс api.mcp, ключ MCP. tools/list — только
// инструменты без прав; каждый из TOOLS вызывается по имени (скрытый тоже): инструмент с правом отказывает тем же
// отказом маршрута, списки без прав — пустые, строки в таблицах не меняются.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'today-crm-sweep-'));
process.env.DATABASE_PATH = join(dir, 'crm.db');
process.env.UPLOAD_DIR = join(dir, 'uploads');
process.env.NODE_ENV = 'test';
const { app, db } = await import('../server/index.js');
const { declaredRoutes } = await import('../server/access/route-access.js');
const { TOOLS } = await import('../server/mcp/tools.js');
const { bindToolRights } = await import('../server/routes/mcp.js');
const helpers = await import('./access-helpers.mjs');

const DENIED = { error: 'Нет прав на это действие' };

// таблицы, которые обработчик мог бы изменить; сессии и поисковый индекс шумят сами по себе
const countRows = () => helpers.countRows(db);

let server, base, ownerCookie;
// who: кука сессии (строка) или { bearer } — личный ключ
const call = async (who, method, path) => {
  const auth = !who ? {} : typeof who === 'string' ? { Cookie: who } : { Authorization: `Bearer ${who.bearer}` };
  const response = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...auth },
    body: method === 'GET' || method === 'HEAD' ? undefined : '{}',
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body, cookie: response.headers.get('set-cookie')?.split(';')[0] };
};
const post = async (cookie, path, body) => {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
  assert.ok(response.status < 300, `${path}: ${response.status}`);
  return response.json();
};
const loginAs = async (email, password) =>
  (
    await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
  ).headers
    .get('set-cookie')
    .split(';')[0];
// сотрудник роли с правами rights и его вход
async function member(name, email, rights) {
  const roleId = (
    await post(ownerCookie, '/api/roles', { name, kind: 'staff', rights, deal_scope: 'own', pipeline_scope: 'all' })
  ).id;
  const user = await post(ownerCookie, '/api/users', { name, email, password: 'member-password', role_id: roleId });
  return { user, cookie: await loginAs(email, 'member-password') };
}
const url = path => path.replace(/\{\*[^}]*\}/g, '1').replace(/:[A-Za-z_]\w*/g, '1');
// сделка № 1 видна проверяемому (он её ответственный): иначе вместо 403 ответило бы 404 «не найдена»,
// невидимая сделка и несуществующая отвечают одинаково (это решение плана)
const ownDealOne = userId => db.prepare('UPDATE deals SET owner_id=? WHERE id=1').run(userId);

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  // владельца заводим через API
  const setup = await fetch(base + '/api/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' }),
  });
  ownerCookie = setup.headers.get('set-cookie').split(';')[0];
  const stage = db.prepare('SELECT id FROM stages ORDER BY id LIMIT 1').get().id;
  db.prepare('INSERT INTO deals (id,name,stage_id) VALUES (1,?,?)').run('Сделка', stage);
});
after(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

test('без права каждый маршрут отвечает 403 до обработчика', async () => {
  // роль «Пустая»: ни одного права
  const { user, cookie } = await member('Пустая', 'empty@example.test', []);
  ownDealOne(user.id);

  const routes = declaredRoutes(app);
  const before = countRows();
  for (const t of [
    'activity',
    'deals',
    'tasks',
    'contacts',
    'companies',
    'notes',
    'deal_stage_history',
    'pipelines',
    'stages',
    'users',
    'roles',
    'api_keys',
    'undo_actions',
  ]) {
    assert.ok(t in before, 'таблица в подсчёте: ' + t);
  }

  const bad = [];
  let checked = 0;
  // сначала маршруты с правом, потом остальные: среди них есть выход, он гасит сессию
  const ordered = [...routes].sort(
    (a, b) =>
      (a.access.type === 'need' || a.access.type === 'any' ? 0 : 1) -
      (b.access.type === 'need' || b.access.type === 'any' ? 0 : 1),
  );
  for (const { method, path, access } of ordered) {
    const verb = method === 'ALL' ? 'GET' : method;
    const label = `${method} ${path} (${access.type})`;
    if (access.type === 'need' || access.type === 'any') {
      const r = await call(cookie, verb, url(path));
      checked++;
      if (r.status !== 403 || JSON.stringify(r.body) !== JSON.stringify(DENIED))
        bad.push(`${label}: ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
    } else if (access.type === 'signed' || access.type === 'open') {
      const r = await call(cookie, verb, url(path));
      if (r.status === 403 && JSON.stringify(r.body) === JSON.stringify(DENIED)) bad.push(`${label}: отказ по праву`);
    } else if (access.type === 'key') {
      const r = await call('', verb, url(path));
      if (r.status !== 401 || JSON.stringify(r.body) !== JSON.stringify({ error: 'Нужен действующий ключ API' })) {
        bad.push(`${label}: ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
      }
    }
  }
  assert.deepEqual(bad, [], 'маршруты, не отказавшие вовремя');
  assert.ok(checked >= 100, `проверено маршрутов с правом: ${checked}`);
  // обработчики не запускались: строки во всех таблицах те же, что до обхода
  assert.deepEqual(countRows(), before, 'строки в таблицах не изменились');
});

const BROWSER_ONLY = { error: 'Это действие — только из браузера' };
// правило ключа маршрута API v4 / v1 (keyRule — второй обработчик маршрута)
const keyRuleOf = (method, path) => {
  const layer = app.router.stack.find(
    l =>
      l.route &&
      // app.all (/api/mcp) в Express 5 ставит каждый метод отдельно: ищем по GET
      l.route.methods[method === 'ALL' ? 'get' : method.toLowerCase()] &&
      (Array.isArray(l.route.path) ? l.route.path.includes(path) : l.route.path === path),
  );
  return layer?.route.stack[1]?.handle?.keyRule ?? null;
};

test('по ключу: без права каждый маршрут отвечает 403', async () => {
  // роль «Пустая» плюс api.personal: ключ работает, других прав нет
  const { user, cookie } = await member('Пустая с ключом', 'empty-key@example.test', ['api.personal']);
  ownDealOne(user.id);
  // ключ выпускается из браузера (сессией), как у человека
  const made = await post(cookie, '/api/me/keys', { kind: 'personal', name: 'Сторож 403' });
  const key = { bearer: made.token };
  assert.equal((await call(key, 'GET', '/api/me')).body.id, user.id, 'ключ входит как его владелец');

  const routes = declaredRoutes(app);
  // право маршрута ключу дано (needAny с api.personal — свои ключи): такой маршрут отвечает по своим правилам
  const granted = access => access.codes.some(code => code === 'api.personal');
  const before = countRows();
  const bad = [];
  const own = [];
  let checked = 0,
    keyChecked = 0;
  const keyRoutes = [];
  for (const { method, path, access } of routes) {
    const verb = method === 'ALL' ? 'GET' : method;
    const label = `${method} ${path} (${access.type})`;
    if (access.type === 'need' || access.type === 'any') {
      const r = await call(key, verb, url(path));
      if (granted(access)) {
        own.push(`${method} ${path}: ${r.status} ${JSON.stringify(r.body).slice(0, 60)}`);
        continue;
      }
      checked++;
      // сначала право, потом «только из браузера»: у записи в настройки без права — тот же отказ по праву
      if (r.status !== 403 || JSON.stringify(r.body) !== JSON.stringify(DENIED))
        bad.push(`${label}: ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
    } else if (access.type === 'key') {
      // API v4 и v1: правило ключа маршрута (keyRule — второй обработчик) с правами сверх входа — 403 до обработчика
      const rule = keyRuleOf(method, path);
      if (!rule?.rights.length) continue;
      keyChecked++;
      keyRoutes.push(`${method} ${path}`);
      const r = await call(key, verb, url(path));
      if (r.status !== 403) bad.push(`${label} [${rule.rights}]: ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
    }
  }
  assert.deepEqual(bad, [], 'маршруты, не отказавшие ключу без права');
  assert.ok(checked >= 100, `проверено маршрутов с правом: ${checked}`);
  assert.ok(keyChecked >= 10, `проверено маршрутов API v4 с правом: ${keyChecked}`);
  // /api/mcp — в обходе ключа (правило keyRule с api.mcp): ключ API роли без api.mcp — отказ по праву, и на POST
  assert.ok(keyRoutes.includes('ALL /api/mcp'), 'маршрут /api/mcp в обходе ключа');
  const viaMcp = await call(key, 'POST', '/api/mcp');
  assert.deepEqual([viaMcp.status, viaMcp.body], [403, DENIED], 'POST /api/mcp ключом API роли без api.mcp');
  // право дано: список своих ключей — 200, выпуск ключа по ключу — «только из браузера» (решение контроллера 8)
  assert.deepEqual(
    own.sort(),
    [
      `GET /api/me/keys: 200 ${JSON.stringify((await call(key, 'GET', '/api/me/keys')).body).slice(0, 60)}`,
      `POST /api/me/keys: 403 ${JSON.stringify(BROWSER_ONLY).slice(0, 60)}`,
    ].sort(),
    'маршруты, право которых ключу дано',
  );
  assert.deepEqual(countRows(), before, 'строки в таблицах не изменились');
});

// аргументы каждого инструмента для прохода MCP: записи по номеру 1 (сделка № 1 — чужая), остальное — обычные
// значения. Отказ по праву приходит до обработчика, но аргументы должны пройти проверку самого инструмента: иначе
// инструмент ответил бы ошибкой аргумента, не дойдя до маршрута
const DENY_ARGS = {
  import_preview: {
    kind: 'new_deals',
    settings: { pipeline: 'Воронка', deal_name: '{Название}' },
    rows: [{ Название: 'Х' }],
  },
  import_apply: { plan_id: 1 },
  import_help: {},
  get_account: {},
  list_users: { all_pages: true },
  list_pipelines: {},
  get_pipeline: { pipeline_id: 1 },
  list_leads: { all_pages: true },
  get_lead: { lead_id: 1 },
  list_events: { entity_id: 1, all_pages: true },
  list_notes: { entity: 'leads', entity_id: 1, all_pages: true },
  list_loss_reasons: {},
  list_tags: { entity: 'leads' },
  list_tasks: { state: 'all', all_pages: true },
  list_contacts: { all_pages: true },
  get_contact: { contact_id: 1 },
  list_companies: { all_pages: true },
  get_company: { company_id: 1 },
  list_custom_fields: { entity: 'leads' },
  list_unsorted: { state: 'all', all_pages: true },
  list_history: { entity_type: 'leads', entity_id: 1, all_pages: true },
  aggregate: { entity: 'leads' },
  search: { query: 'Сделка' },
  stage_times: { pipeline_id: 1 },
  report: { pipeline_id: 1 },
  compare_managers: { pipeline_id: 1 },
  reaction: { pipeline_id: 1 },
  move_lead_stage: { lead_id: 1, status_id: 2 },
  add_task: { text: 'Задача по MCP', complete_till: '2030-01-01', lead_id: 1 },
  complete_task: { task_id: 1, result: 'Готово' },
  add_note: { lead_id: 1, text: 'Примечание по MCP' },
  copy_pipeline: { pipeline_id: 1, request_id: 'deny-sweep' },
  copy_leads: { lead_ids: [1], status_id: 1, request_id: 'deny-sweep' },
  list_communications: { lead_id: 1 },
};
// списки, которым без прав и без своих записей положено ноль записей: инструмент → ключ списка в ответе
const EMPTY_LISTS = {
  list_leads: ['leads'],
  list_tasks: ['tasks'],
  list_contacts: ['contacts'],
  list_companies: ['companies'],
  list_unsorted: ['unsorted'],
  search: ['leads', 'contacts', 'companies'],
};

test('MCP: роль без прав — каждый инструмент с правом отказывает, база не меняется', async () => {
  const adminId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
  // роль «Пустая» плюс api.mcp: ключ MCP работает, других прав нет
  const { user, cookie } = await member('Пустая с MCP', 'empty-mcp@example.test', ['api.mcp']);
  // чужие записи, которые списки без прав не должны показать: сделка № 1 у администратора, её задача, контакт,
  // компания и разобранная администратором заявка
  db.prepare('UPDATE deals SET owner_id=? WHERE id=1').run(adminId);
  const pipelineId = db
    .prepare('SELECT s.pipeline_id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.id=1')
    .pluck()
    .get();
  db.prepare('INSERT INTO contacts (name,owner_id) VALUES (?,?)').run('Чужой контакт', adminId);
  db.prepare('INSERT INTO companies (name,owner_id) VALUES (?,?)').run('Чужая компания', adminId);
  db.prepare('INSERT INTO tasks (title,deal_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)').run(
    'Чужая задача',
    1,
    adminId,
    adminId,
    new Date().toISOString(),
  );
  db.prepare(
    "INSERT INTO inbox_leads (pipeline_id,title,contact_name,status,deal_id,created_by,resolved_by,resolved_at) VALUES (?,?,?,'accepted',1,?,?,CURRENT_TIMESTAMP)",
  ).run(pipelineId, 'Чужая заявка', 'Клиент', adminId, adminId);
  // ключ MCP выпускается из браузера (сессией), как у человека
  const made = await post(cookie, '/api/me/keys', { kind: 'mcp', name: 'Сторож 403 MCP' });
  const auth = { Authorization: `Bearer ${made.token}` };
  const mcpUrl = base + '/api/mcp';
  const mcp = (name, args) => helpers.mcpTool(mcpUrl, auth, name, args);

  // таблица аргументов покрывает ровно TOOLS: новый инструмент без строки роняет тест
  assert.deepEqual(Object.keys(DENY_ARGS).sort(), TOOLS.map(t => t.name).sort(), 'DENY_ARGS расходится с TOOLS');
  const rights = bindToolRights(app, TOOLS);
  const free = TOOLS.filter(t => rights.get(t.name).rights.length === 0).map(t => t.name);
  const guarded = TOOLS.filter(t => rights.get(t.name).rights.length > 0);
  assert.ok(guarded.length >= 10, `инструментов с правом: ${guarded.length}`);
  // tools/list — только инструменты без прав
  const listed = (await helpers.mcpRequest(mcpUrl, auth, 'tools/list', {})).tools.map(t => t.name);
  assert.deepEqual(listed, free, 'tools/list роли «Пустая»');

  const before = countRows();
  const bad = [];
  const called = [];
  // тот же отказ, что у маршрута: чтение — ответ CRM 403, запись — «Нет прав: …»
  const refusalOf = tool =>
    tool.write ? `Ошибка: Нет прав: ${DENIED.error}` : `Ошибка: today CRM ответила 403: ${JSON.stringify(DENIED)}`;
  // правка и примечание чужой сделки № 1: видимость сделки решает слой /api/deals/:id до права маршрута — ответ как у
  // несуществующей (это решение плана, см. ownDealOne). Право этих инструментов проверяется ниже, на своей сделке
  const NOT_FOUND = 'Ошибка: Не найдено или нет доступа';
  for (const tool of TOOLS) {
    const r = await mcp(tool.name, DENY_ARGS[tool.name]);
    called.push(tool.name);
    const label = `${tool.name} [${rights.get(tool.name).rights}]`;
    if (rights.get(tool.name).rights.length) {
      if (!r.isError || (r.text !== refusalOf(tool) && !(tool.write && r.text === NOT_FOUND)))
        bad.push(`${label}: ${r.text.slice(0, 120)}`);
      continue;
    }
    if (r.isError && !(tool.name.startsWith('get_') && r.text.startsWith('Ошибка: today CRM ответила 404: ')))
      bad.push(`${label}: ${r.text.slice(0, 120)}`);
    for (const key of EMPTY_LISTS[tool.name] ?? []) {
      const items = tool.name === 'search' ? r.json?.[key] : r.json?._embedded?.[key];
      if (!Array.isArray(items) || items.length) bad.push(`${label}: ${key} — ${JSON.stringify(items).slice(0, 120)}`);
    }
  }
  assert.deepEqual(bad, [], 'инструменты MCP, ответившие роли «Пустая» не так, как положено');
  assert.deepEqual(
    called,
    TOOLS.map(t => t.name),
    'вызваны все инструменты',
  );
  assert.deepEqual(countRows(), before, 'строки в таблицах не изменились (чужая сделка № 1)');
  // сделка № 1 и её задача — свои: каждый инструмент записи отказывает по праву, до обработчика. Смена ответственного
  // пишет историю сделки — счёт строк заново
  db.prepare('UPDATE deals SET owner_id=? WHERE id=1').run(user.id);
  db.prepare('UPDATE tasks SET owner_id=? WHERE deal_id=1').run(user.id);
  const beforeOwn = countRows();
  const ownBad = [];
  for (const tool of TOOLS.filter(t => t.write)) {
    const r = await mcp(tool.name, DENY_ARGS[tool.name]);
    if (!r.isError || r.text !== refusalOf(tool)) ownBad.push(`${tool.name}: ${r.text.slice(0, 120)}`);
  }
  assert.deepEqual(ownBad, [], 'инструменты записи на своей сделке отказывают роли «Пустая» не по праву');
  // маршруты не дошли до записи: строки во всех таблицах те же
  assert.deepEqual(countRows(), beforeOwn, 'строки в таблицах не изменились (своя сделка № 1)');
});
