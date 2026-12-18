// Протокол MCP поверх одного POST: JSON-RPC 2.0, ответ — один объект JSON, без сессий и пакетов.
// Две эпохи. Новая ревизия 2026-07-28: версия в params._meta запроса, без рукопожатия, server/discover, заголовки
// MCP-Protocol-Version, Mcp-Method и Mcp-Name сверяются с телом (иначе 400 −32020: клиент видит ошибку новой ревизии и
// не откатывается на прежнюю). Прежние ревизии: initialize, без _meta; заголовка версии может не быть (2025-03-26).
// Модуль чистый: вход, права и HTTP решает маршрут /api/mcp, инструменты — ctx.
// Спецификация: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http

export const MODERN = Object.freeze(['2026-07-28']);
export const LEGACY = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26']);
const SUPPORTED = Object.freeze([...MODERN, ...LEGACY]);

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

// ошибка JSON-RPC с кодом: её бросает ctx.callTool (неизвестный инструмент — −32602), протокол отдаёт её как есть
export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = id => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

// значение заголовка в обёртке =?base64?…?= (не-ASCII имя инструмента) — UTF-8 из base64; без обёртки — как есть.
// Битый base64 или UTF-8 остаётся как есть и потом не совпадёт с телом
const SENTINEL = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });
export function decodeHeaderValue(value) {
  if (typeof value !== 'string') return value;
  const m = SENTINEL.exec(value);
  if (!m || m[1].length % 4 !== 0) return value;
  try {
    return utf8.decode(Buffer.from(m[1], 'base64'));
  } catch {
    return value;
  }
}

const reply = (status, id, result) => ({ status, json: { jsonrpc: '2.0', id, result } });
const failure = (status, id, code, message, data) => ({
  status,
  json: { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } },
});

// tools/call обеих эпох: имя и аргументы проверяются здесь, инструмент решает ctx. Ошибка инструмента — результат
// с isError (агент читает текст); ошибка протокола (RpcError: нет инструмента) — ошибка JSON-RPC
async function callTool(params, ctx) {
  const name = params?.name;
  if (typeof name !== 'string' || !name) throw new RpcError(-32602, 'Нужно имя инструмента');
  const args = params.arguments ?? {};
  if (!isObject(args)) throw new RpcError(-32602, 'arguments: нужен объект');
  try {
    const out = await ctx.callTool(name, args);
    return { content: out.content, isError: out.isError === true };
  } catch (error) {
    if (error instanceof RpcError) throw error;
    return { content: [{ type: 'text', text: `Ошибка: ${error?.message ?? error}` }], isError: true };
  }
}

async function legacyEra(message, headers, ctx) {
  const { id, method, params } = message;
  // заголовок версии прежние ревизии шлют после рукопожатия; на initialize версию выбирает тело (params.protocolVersion)
  const version = method === 'initialize' ? undefined : headers['mcp-protocol-version'];
  if (version !== undefined && !LEGACY.includes(version))
    return failure(400, id, -32600, `Версия протокола ${version} не поддерживается`, { supported: SUPPORTED });
  if (method === 'initialize') {
    const asked = params?.protocolVersion;
    return reply(200, id, {
      protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: ctx.serverInfo,
      instructions: ctx.instructions(),
    });
  }
  if (method === 'ping') return reply(200, id, {});
  if (method === 'tools/list') return reply(200, id, { tools: ctx.tools() });
  if (method === 'tools/call') return reply(200, id, await callTool(params, ctx));
  return failure(200, id, -32601, `Метод ${method} не поддерживается`);
}

// сверка заголовков новой ревизии с телом: нет заголовка или не совпал — 400 −32020 (HeaderMismatch)
function headerMismatch(message, headers, version) {
  const expect = [
    ['MCP-Protocol-Version', headers['mcp-protocol-version'], version],
    ['Mcp-Method', headers['mcp-method'], message.method],
  ];
  if (message.method === 'tools/call')
    expect.push(['Mcp-Name', decodeHeaderValue(headers['mcp-name']), message.params?.name]);
  for (const [name, got, want] of expect) {
    if (got === undefined) return `Нет заголовка ${name}`;
    if (got !== want) return `Заголовок ${name} не совпадает с телом запроса`;
  }
  return null;
}

async function modernEra(message, headers, ctx, version) {
  const { id, method, params } = message;
  if (!SUPPORTED.includes(version))
    return failure(400, id, -32022, `Версия протокола ${version} не поддерживается`, {
      supported: [...SUPPORTED],
      requested: version,
    });
  const mismatch = headerMismatch(message, headers, version);
  if (mismatch) return failure(400, id, -32020, mismatch);
  if (!isObject(params._meta[META_CAPABILITIES]))
    return failure(400, id, -32602, `Нужно поле _meta["${META_CAPABILITIES}"]`);
  const done = result =>
    reply(200, id, { ...result, resultType: 'complete', _meta: { [META_SERVER]: ctx.serverInfo } });
  if (method === 'server/discover')
    return done({ supportedVersions: [...SUPPORTED], capabilities: { tools: {} }, instructions: ctx.instructions() });
  if (method === 'ping') return done({});
  if (method === 'tools/list') return done({ tools: ctx.tools() });
  if (method === 'tools/call') return done(await callTool(params, ctx));
  return failure(404, id, -32601, `Метод ${method} не поддерживается`);
}

// одно сообщение POST /api/mcp → { status, json }. body — разобранное тело (undefined — не JSON), headers — в нижнем
// регистре. 202 — уведомление или ответ клиента, тела нет
export async function handleMessage(body, headers, ctx) {
  if (body === undefined) return failure(400, null, -32700, 'Тело запроса — не JSON');
  if (Array.isArray(body)) return failure(400, null, -32600, 'Пакеты не поддерживаются');
  if (!isObject(body)) return failure(400, null, -32600, 'Нужен объект JSON-RPC');
  // ответ клиента на запрос сервера: сервер запросов не шлёт, принимаем молча
  if (!('method' in body) && ('result' in body || 'error' in body)) return { status: 202 };
  const id = validId(body.id) ? body.id : null;
  if (body.jsonrpc !== '2.0' || typeof body.method !== 'string')
    return failure(400, id, -32600, 'Нужен запрос JSON-RPC 2.0 с полем method');
  if (!('id' in body)) return { status: 202 };
  if (!validId(body.id)) return failure(400, null, -32600, 'id запроса — строка или число');
  if (body.params !== undefined && !isObject(body.params)) return failure(400, id, -32602, 'params: нужен объект');
  try {
    const meta = body.params?._meta;
    const version = isObject(meta) ? meta[META_VERSION] : undefined;
    // версия в _meta — новая ревизия; initialize и прежние версии — прежние ревизии
    if (version !== undefined && body.method !== 'initialize' && !LEGACY.includes(version))
      return await modernEra(body, headers, ctx, version);
    return await legacyEra(body, headers, ctx);
  } catch (error) {
    if (error instanceof RpcError) return failure(200, id, error.code, error.message, error.data);
    throw error;
  }
}
