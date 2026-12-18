/* global process, fetch */
// Общие помощники тестов прав: сервер на временной базе, вход, роли, сотрудники, отделы и воронки.
// Роль и назначенные воронки сотрудника ставятся через API, как в интерфейсе (PATCH /api/users: role_id, pipeline_ids).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

export async function startServer(prefix = 'access-stage2') {
  const dir = mkdtempSync(join(tmpdir(), `today-crm-${prefix}-`));
  Object.assign(process.env, {
    DATABASE_PATH: join(dir, 'crm.db'),
    UPLOAD_DIR: join(dir, 'uploads'),
    NODE_ENV: 'test',
  });
  const { app, db } = await import('../server/index.js');
  const server = await new Promise(done => {
    const listener = app.listen(0, '127.0.0.1', () => done(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // headers — дополнительные заголовки (Authorization: Bearer … для входа по ключу)
  const call = async (cookie, method, path, body, headers = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // не JSON — как есть
    }
    return {
      status: response.status,
      body: parsed,
      cookie: response.headers.get('set-cookie')?.split(';')[0],
      headers: response.headers,
    };
  };
  const login = async (email, password = 'member-password') => {
    const r = await call('', 'POST', '/login', { email, password });
    assert.equal(r.status, 200, 'вход ' + email);
    return r.cookie;
  };
  const setup = await call('', 'POST', '/setup', {
    name: 'Админ',
    email: 'admin@example.test',
    password: 'passphrase-for-tests',
  });
  const owner = setup.cookie;

  let roleNo = 0;
  const newRole = async body => {
    const r = await call(owner, 'POST', '/roles', {
      name: `Роль ${++roleNo}`,
      kind: 'staff',
      deal_scope: 'own',
      pipeline_scope: 'all',
      rights: [],
      ...body,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  // сотрудник без роли в вызове заводится с обычной ролью (basicRoleId); другую ставит setRole
  let basicRoleId = null;
  let userNo = 0;
  const newUser = async (roleId, extra = {}) => {
    if (roleId == null) {
      basicRoleId ??= (await newRole({ name: 'Обычная для заведения', rights: ['deals.create'] })).id;
      roleId = basicRoleId;
    }
    const email = `s${++userNo}@example.test`;
    const r = await call(owner, 'POST', '/users', {
      name: `Сотрудник ${userNo}`,
      email,
      password: 'member-password',
      role_id: roleId,
      ...extra,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { ...r.body, email };
  };
  // правка сотрудника администратором: роль и воронки — теми же запросами, что шлёт окно сотрудника
  const patchUser = async (userId, body) => {
    const r = await call(owner, 'PATCH', `/users/${userId}`, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const setRole = (userId, roleId) => patchUser(userId, { role_id: roleId });
  const setPipelines = (userId, ids) => patchUser(userId, { pipeline_ids: ids });
  let groupNo = 0;
  const newGroup = (name = `Отдел ${++groupNo}`) =>
    Number(db.prepare('INSERT INTO user_groups (name) VALUES (?)').run(name).lastInsertRowid);
  const setGroup = (userId, groupId) => db.prepare('UPDATE users SET group_id=? WHERE id=?').run(groupId, userId);
  const disable = userId => db.prepare('UPDATE users SET disabled_at=? WHERE id=?').run(1, userId);
  // воронка с обычными этапами; возвращает { id, active, won, lost } (номера этапов)
  const newPipeline = async name => {
    const r = await call(owner, 'POST', '/pipelines', { name });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const stages = db.prepare('SELECT id,kind FROM stages WHERE pipeline_id=? ORDER BY sort_order,id').all(r.body.id);
    return {
      id: r.body.id,
      active: stages.find(s => s.kind === 'active').id,
      won: stages.find(s => s.kind === 'won')?.id,
      lost: stages.find(s => s.kind === 'lost')?.id,
    };
  };
  const newDeal = (name, stageId, ownerId) =>
    Number(
      db.prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)').run(name, stageId, ownerId)
        .lastInsertRowid,
    );
  return {
    db,
    base,
    call,
    login,
    owner,
    newRole,
    newUser,
    setRole,
    setPipelines,
    newGroup,
    setGroup,
    disable,
    newPipeline,
    newDeal,
  };
}

// строки во всех таблицах, которые обработчик мог бы изменить (сторожа 403 и канарейка: «база не изменилась»); сессии и
// поисковый индекс шумят сами по себе
export function countRows(db) {
  const names = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_%' AND name NOT LIKE '%_fts%' AND name!='sessions'",
    )
    .pluck()
    .all();
  const counts = {};
  for (const name of names) counts[name] = db.prepare(`SELECT COUNT(*) FROM "${name}"`).pluck().get();
  return counts;
}

// один запрос JSON-RPC в /api/mcp прежней ревизии (без рукопожатия: сессий нет) → тело ответа. url — полный адрес
// /api/mcp, headers — вход (Authorization: Bearer …)
let rpcNo = 0;
export async function mcpRequest(url, headers, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-11-25',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcNo, method, params }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, `${method}: ${response.status} ${text.slice(0, 200)}`);
  const body = JSON.parse(text);
  assert.ok(body.result, `${method}: ${text.slice(0, 300)}`);
  return body.result;
}
// вызов инструмента → { isError, text, json }: json — разобранный текст ответа, если это JSON
export async function mcpTool(url, headers, name, args) {
  const result = await mcpRequest(url, headers, 'tools/call', { name, arguments: args });
  const text = result.content.map(part => part.text).join('\n');
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { isError: result.isError === true, text, json };
}
