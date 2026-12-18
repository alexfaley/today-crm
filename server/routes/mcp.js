// /api/mcp — MCP-сервер в самой CRM. Вход — только личный ключ MCP сотрудника, роль которого
// даёт api.mcp: общий ключ интеграции не пускают ворота Bearer (401), ключ API — 403, сессия
// браузера — 401. Протокол — server/mcp/protocol.js, инструменты — server/mcp/tools.js: каждый вызов инструмента — это
// внутренний запрос в существующий маршрут с тем же ключом (server/mcp/loopback.js), поэтому права, видимость, скрытие
// полей, журнал (via='mcp') и предел частоты — те же, что у маршрута. Список инструментов — по правам роли,
// права инструмента выведены из объявлений его маршрутов при запуске.
import { readFileSync } from 'node:fs';
import { METHODS } from 'node:http';
import { fail } from '../core.js';
import { apiKey, keyRule } from '../access/route-access.js';
import { mcpToolAllowed } from '../access/policy.js';
import { mcpKeyRefusal } from '../access/key-auth.js';
import { handleMessage } from '../mcp/protocol.js';
import { TOOLS, runTool, toolList } from '../mcp/tools.js';
import { instructionsFor } from '../mcp/instructions.js';
import { loopback } from '../mcp/loopback.js';

// версия MCP — версия CRM
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const SERVER_INFO = Object.freeze({ name: 'today-crm', version });
const MCP_PATH = /^\/api\/mcp\/?$/;
// одновременных вызовов инструментов у сотрудника (по всем его ключам): каждый держит в памяти свои страницы, а сервер
// один на 512 МБ. initialize, tools/list и ping не считаются
const MAX_CALLS = 3;
const BUSY = `Подождите: агент уже выполняет ${MAX_CALLS} запроса`;
const callsOf = new Map();
async function limitedCall(userId, run) {
  const running = callsOf.get(userId) || 0;
  // ошибка инструмента: протокол отдаёт её агенту результатом isError «Ошибка: …»
  if (running >= MAX_CALLS) throw new Error(BUSY);
  callsOf.set(userId, running + 1);
  try {
    return await run();
  } finally {
    const left = (callsOf.get(userId) || 1) - 1;
    if (left > 0) callsOf.set(userId, left);
    else callsOf.delete(userId);
  }
}

// маршрут Express с этим методом и шаблоном (точное совпадение строки шаблона; app.all не считается)
function findRoute(app, method, template) {
  const verb = method.toLowerCase();
  if (!METHODS.includes(method)) return null;
  for (const layer of app.router?.stack || []) {
    const route = layer.route;
    if (!route || route.methods._all || !route.methods[verb]) continue;
    const paths = Array.isArray(route.path) ? route.path : [route.path];
    if (paths.includes(template)) return route;
  }
  return null;
}

// права инструментов из объявлений их маршрутов: у маршрута ключа (/api/v4) — правило keyRule второго обработчика,
// у обычного маршрута — коды need. Маршрута нет или он объявлен иначе — ошибка при запуске: инструмент без известных
// прав в список не попадает молча. Map<имя, { rights, write }>
export function bindToolRights(app, tools) {
  const out = new Map();
  for (const tool of tools) {
    const rights = new Set();
    for (const line of tool.routes) {
      const [method, template] = line.split(' ');
      const route = findRoute(app, method, template);
      const access = route?.stack[0]?.handle?.access;
      let codes = null;
      if (access?.type === 'key') codes = route.stack[1]?.handle?.keyRule?.rights ?? null;
      else if (access?.type === 'need') codes = access.codes;
      if (!codes) throw new Error(`Инструмент MCP ${tool.name}: маршрут ${line} не найден`);
      for (const code of codes) rights.add(code);
    }
    out.set(tool.name, Object.freeze({ rights: Object.freeze([...rights]), write: tool.write === true }));
  }
  return out;
}

// тело запроса /api/mcp не JSON или больше предела express.json (1 МБ): разбор падает до маршрута. Для /api/mcp ошибку
// не отдаём общим обработчиком (500 и стек в журнале): маршрут проверит ключ и ответит ошибкой JSON-RPC (−32700 или
// 413 и −32600). Слой на всё приложение
const TOO_LARGE = Symbol('mcp-too-large');
export function mcpBodyError(error, req, _res, next) {
  const kind = error?.type;
  if ((kind === 'entity.parse.failed' || kind === 'entity.too.large') && MCP_PATH.test(req.path)) {
    req.body = kind === 'entity.too.large' ? TOO_LARGE : undefined;
    return next();
  }
  next(error);
}

export default function registerMcpRoutes(app) {
  const toolRights = bindToolRights(app, TOOLS);
  app.all('/api/mcp', apiKey('crm:read'), keyRule({ rights: ['api.mcp'] }), async (req, res) => {
    const refusal = mcpKeyRefusal(req);
    if (refusal) return fail(res, refusal.status, refusal.error);
    // один POST на сообщение: потока SSE и сессий нет
    if (req.method !== 'POST') {
      res.set('Allow', 'POST');
      return fail(res, 405, 'Адрес MCP принимает только POST');
    }
    if (req.body === TOO_LARGE)
      return res.status(413).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Запрос больше 1 МБ' } });
    // клиент закрыл соединение — новые внутренние запросы не начинаются
    const closed = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) closed.abort();
    });
    const allowed = TOOLS.filter(tool => mcpToolAllowed(req, toolRights.get(tool.name)));
    const ctx = {
      serverInfo: SERVER_INFO,
      instructions: () =>
        instructionsFor(req, {
          allowed: allowed.map(tool => tool.name),
          denied: TOOLS.filter(tool => !allowed.includes(tool)).map(tool => tool.name),
        }),
      tools: () => toolList(allowed),
      callTool: (name, args) => limitedCall(req.user.id, () => runTool(name, args, loopback(req, closed.signal))),
    };
    const { status, json } = await handleMessage(req.body, req.headers, ctx);
    if (json === undefined) return res.status(status).end();
    res.status(status).json(json);
  });
}
