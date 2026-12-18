// Протокол MCP: JSON-RPC 2.0 без пакетов, ревизия 2026-07-28 (без рукопожатия,
// server/discover, заголовки сверяются с телом) и прежние ревизии через initialize. Модуль чистый: без базы и HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LEGACY, MODERN, RpcError, decodeHeaderValue, handleMessage } from '../server/mcp/protocol.js';

const SERVER_INFO = { name: 'today-crm', version: '9.9.9' };
const TOOLS = [
  { name: 'list_leads', description: 'Сделки', inputSchema: { type: 'object', properties: {} } },
  { name: 'сводка', description: 'Имя кириллицей', inputSchema: { type: 'object', properties: {} } },
];
const calls = [];
const ctx = {
  serverInfo: SERVER_INFO,
  instructions: () => 'Инструкция агенту',
  tools: () => TOOLS,
  async callTool(name, args) {
    calls.push([name, args]);
    if (name === 'сводка') return { content: [{ type: 'text', text: 'Ошибка: сломалось' }], isError: true };
    if (name === 'list_leads') return { content: [{ type: 'text', text: JSON.stringify(args) }], isError: false };
    throw new RpcError(-32602, `Нет инструмента ${name}`);
  },
};

const V = MODERN[0];
const META = {
  'io.modelcontextprotocol/protocolVersion': V,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
// запрос новой ревизии и его заголовки (как их ставит клиент)
const modern = (method, params = {}, extraHeaders = {}) => {
  const body = { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { ...META, ...params._meta } } };
  const headers = { 'mcp-protocol-version': V, 'mcp-method': method, ...extraHeaders };
  if (method === 'tools/call' && !('mcp-name' in extraHeaders)) headers['mcp-name'] = params.name;
  for (const [k, v] of Object.entries(headers)) if (v === undefined) delete headers[k];
  return [body, headers];
};
const send = (body, headers = {}) => handleMessage(body, headers, ctx);
const legacy = (method, params, id = 7) => send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

test('initialize прежней ревизии: версия клиента, serverInfo, instructions; неизвестная версия — 2025-11-25', async () => {
  const r = await legacy('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {} });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, {
    jsonrpc: '2.0',
    id: 7,
    result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: 'Инструкция агенту',
    },
  });
  const other = await legacy('initialize', { protocolVersion: '2099-01-01' });
  assert.equal(other.json.result.protocolVersion, '2025-11-25');
  assert.equal(LEGACY[0], '2025-11-25');
  const none = await legacy('initialize');
  assert.equal(none.json.result.protocolVersion, '2025-11-25');
  // прежняя ревизия: ping — пустой результат, tools/list — список как есть
  assert.deepEqual((await legacy('ping')).json.result, {});
  assert.deepEqual((await legacy('tools/list')).json.result, { tools: TOOLS });
});

test('уведомление и ответ клиента — 202 без тела', async () => {
  for (const body of [
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
    { jsonrpc: '2.0', id: 5, result: {} },
    { jsonrpc: '2.0', id: 5, error: { code: -1, message: 'x' } },
  ]) {
    const r = await send(body, { 'mcp-protocol-version': V });
    assert.equal(r.status, 202, JSON.stringify(body));
    assert.equal(r.json, undefined);
  }
});

test('новая ревизия: server/discover — supportedVersions, capabilities.tools, instructions, resultType', async () => {
  const r = await send(...modern('server/discover'));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      resultType: 'complete',
      supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'],
      capabilities: { tools: {} },
      instructions: 'Инструкция агенту',
      _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
    },
  });
  // у каждого результата новой ревизии — resultType и serverInfo в _meta
  for (const [method, params] of [
    ['ping', {}],
    ['tools/list', {}],
    ['tools/call', { name: 'list_leads', arguments: { query: 'а' } }],
  ]) {
    const res = await send(...modern(method, params));
    assert.equal(res.status, 200, method);
    assert.equal(res.json.result.resultType, 'complete', method);
    assert.deepEqual(res.json.result._meta, { 'io.modelcontextprotocol/serverInfo': SERVER_INFO }, method);
  }
  const list = await send(...modern('tools/list'));
  assert.deepEqual(list.json.result.tools, TOOLS);
  const call = await send(...modern('tools/call', { name: 'list_leads', arguments: { query: 'а' } }));
  assert.deepEqual(call.json.result.content, [{ type: 'text', text: '{"query":"а"}' }]);
  assert.equal(call.json.result.isError, false);
});

test('новая ревизия: версия 1900-01-01 — 400 и −32022 со списком supported и requested', async () => {
  const [body, headers] = modern('server/discover', {
    _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' },
  });
  const r = await send(body, { ...headers, 'mcp-protocol-version': '1900-01-01' });
  assert.equal(r.status, 400);
  assert.equal(r.json.id, 1);
  assert.equal(r.json.error.code, -32022);
  assert.deepEqual(r.json.error.data, { supported: [...MODERN, ...LEGACY], requested: '1900-01-01' });
});

test('заголовки: нет MCP-Protocol-Version, Mcp-Method или Mcp-Name, или не совпали с телом — 400 −32020', async () => {
  const cases = [
    modern('tools/list', {}, { 'mcp-protocol-version': undefined }),
    modern('tools/list', {}, { 'mcp-method': undefined }),
    modern('tools/call', { name: 'list_leads' }, { 'mcp-name': undefined }),
    modern('tools/list', {}, { 'mcp-protocol-version': '2025-11-25' }),
    modern('tools/list', {}, { 'mcp-method': 'tools/call' }),
    modern('tools/call', { name: 'list_leads' }, { 'mcp-name': 'list_tasks' }),
    modern('tools/call', { name: 'list_leads' }, { 'mcp-name': '=?base64?bGlzdF90YXNrcw==?=' }),
  ];
  for (const [body, headers] of cases) {
    const r = await send(body, headers);
    assert.equal(r.status, 400, JSON.stringify(headers));
    assert.equal(r.json.error.code, -32020, JSON.stringify(headers));
    assert.equal(r.json.id, 1);
  }
  assert.equal(calls.filter(([name]) => name === 'list_tasks').length, 0, 'инструмент не вызывался');
});

test('Mcp-Name кириллицей в =?base64?…?= совпадает с телом — 200', async () => {
  const encoded = `=?base64?${Buffer.from('сводка', 'utf8').toString('base64')}?=`;
  assert.equal(decodeHeaderValue(encoded), 'сводка');
  assert.equal(decodeHeaderValue('list_leads'), 'list_leads');
  assert.equal(decodeHeaderValue('=?base64?SGVsbG8sIOS4lueVjA==?='), 'Hello, 世界');
  const r = await send(...modern('tools/call', { name: 'сводка', arguments: {} }, { 'mcp-name': encoded }));
  assert.equal(r.status, 200);
  assert.equal(r.json.result.isError, true);
});

test('нет clientCapabilities — 400 −32602', async () => {
  const [body, headers] = modern('tools/list');
  delete body.params._meta['io.modelcontextprotocol/clientCapabilities'];
  const r = await send(body, headers);
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, -32602);
  assert.equal(r.json.id, 1);
});

test('неизвестный метод: новая ревизия — 404 −32601, прежняя — 200 −32601', async () => {
  const m = await send(...modern('resources/list'));
  assert.equal(m.status, 404);
  assert.equal(m.json.error.code, -32601);
  assert.equal(m.json.id, 1);
  const l = await legacy('resources/list');
  assert.equal(l.status, 200);
  assert.equal(l.json.error.code, -32601);
  assert.equal(l.json.id, 7);
  // server/discover без _meta — прежняя ревизия, такого метода там нет
  const d = await legacy('server/discover');
  assert.equal(d.status, 200);
  assert.equal(d.json.error.code, -32601);
});

test('пакет — 400 −32600; не JSON — 400 −32700', async () => {
  const batch = await send([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
  assert.equal(batch.status, 400);
  assert.equal(batch.json.error.code, -32600);
  assert.equal(batch.json.error.message, 'Пакеты не поддерживаются');
  assert.equal(batch.json.id, null);
  const broken = await send(undefined);
  assert.equal(broken.status, 400);
  assert.equal(broken.json.error.code, -32700);
  assert.equal(broken.json.id, null);
  for (const body of [
    'ping',
    null,
    42,
    { jsonrpc: '1.0', id: 1, method: 'ping' },
    { id: 1, method: 'ping' },
    { jsonrpc: '2.0', id: 1, method: 5 },
    { jsonrpc: '2.0', id: { x: 1 }, method: 'ping' },
    { jsonrpc: '2.0', id: null, method: 'ping' },
  ]) {
    const r = await send(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, -32600, JSON.stringify(body));
  }
});

test('tools/call неизвестного инструмента — −32602', async () => {
  const l = await legacy('tools/call', { name: 'drop_database', arguments: {} });
  assert.equal(l.status, 200);
  assert.equal(l.json.error.code, -32602);
  assert.equal(l.json.error.message, 'Нет инструмента drop_database');
  const m = await send(...modern('tools/call', { name: 'drop_database', arguments: {} }));
  assert.equal(m.status, 200);
  assert.equal(m.json.error.code, -32602);
  // имя не строка и аргументы не объект — тоже −32602, без вызова инструмента
  const before = calls.length;
  for (const params of [{ name: 5 }, { name: 'list_leads', arguments: [1] }, { name: 'list_leads', arguments: 'x' }]) {
    const r = await legacy('tools/call', params);
    assert.equal(r.json.error.code, -32602, JSON.stringify(params));
  }
  assert.equal(calls.length, before);
  // аргументов нет — пустой объект
  const empty = await legacy('tools/call', { name: 'list_leads' });
  assert.deepEqual(empty.json.result, { content: [{ type: 'text', text: '{}' }], isError: false });
});

test('прежняя ревизия: заголовок MCP-Protocol-Version 2024-01-01 — 400; без заголовка — работает', async () => {
  const body = { jsonrpc: '2.0', id: 3, method: 'tools/list' };
  const bad = await send(body, { 'mcp-protocol-version': '2024-01-01' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, -32600);
  assert.equal(bad.json.id, 3);
  // новая ревизия в заголовке без _meta в теле — тоже не прежняя ревизия
  assert.equal((await send(body, { 'mcp-protocol-version': V })).status, 400);
  for (const version of LEGACY) assert.equal((await send(body, { 'mcp-protocol-version': version })).status, 200);
  const ok = await send(body);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.result, { tools: TOOLS });
});

test('ошибка инструмента — result.isError, не ошибка JSON-RPC', async () => {
  const r = await legacy('tools/call', { name: 'сводка', arguments: {} });
  assert.equal(r.status, 200);
  assert.equal(r.json.error, undefined);
  assert.deepEqual(r.json.result, { content: [{ type: 'text', text: 'Ошибка: сломалось' }], isError: true });
  // инструмент бросил обычную ошибку — тоже isError с текстом, сервер отвечает
  const throwing = { ...ctx, callTool: async () => Promise.reject(new Error('не понял дату: вчера')) };
  const t = await handleMessage({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'x' } }, {}, throwing);
  assert.equal(t.status, 200);
  assert.deepEqual(t.json.result, { content: [{ type: 'text', text: 'Ошибка: не понял дату: вчера' }], isError: true });
});

// финальная проверка: клиент 2025 шлёт MCP-Protocol-Version только после рукопожатия, но некоторые ставят его и на
// initialize (в том числе ту же версию, что в теле). Заголовок на initialize не решает ничего: версию выбирает тело
test('initialize прежней ревизии: заголовок MCP-Protocol-Version не мешает, версию решает тело', async () => {
  const init = { jsonrpc: '2.0', id: 11, method: 'initialize', params: { protocolVersion: '2025-11-25' } };
  for (const header of ['2025-11-25', '2025-06-18', V, '2024-01-01']) {
    const r = await send(init, { 'mcp-protocol-version': header });
    assert.equal(r.status, 200, `${header}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.result.protocolVersion, '2025-11-25', header);
  }
  // после рукопожатия заголовок по-прежнему сверяется
  const list = await send({ jsonrpc: '2.0', id: 12, method: 'tools/list' }, { 'mcp-protocol-version': '2024-01-01' });
  assert.equal(list.status, 400);
});
