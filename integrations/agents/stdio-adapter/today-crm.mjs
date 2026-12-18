/* global AbortSignal, fetch */
import { Buffer } from 'node:buffer';
import process, { stdin, stdout, stderr, env } from 'node:process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { URL } from 'node:url';

const VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const READ_METHODS = new Set(['initialize', 'server/discover', 'tools/list', 'ping']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const DEADLINE_MS = 150_000;
const crmUrl = env.TODAY_CRM_URL || env.OPENCRM_URL;
const token = env.TODAY_CRM_TOKEN || env.OPENCRM_TOKEN;

function endpointFor(address) {
  try {
    const url = new URL(address);
    const transportAllowed = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
    if (transportAllowed && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password)
      return new URL('/api/mcp', url);
  } catch {
    // Введённый адрес может содержать секрет. Печатаем только подсказку ниже.
  }
  return null;
}

const endpoint = endpointFor(crmUrl);
if (!endpoint || !token?.trim()) {
  stderr.write(
    'Укажите TODAY_CRM_URL (адрес без пути, HTTPS или локальный HTTP) и личный ключ MCP в TODAY_CRM_TOKEN.\n',
  );
  process.exitCode = 1;
} else {
  await relay(endpoint, token);
}

function toolHeader(name) {
  if (/^[\x20-\x7e]*$/.test(name) && name.trim() === name && !name.startsWith('=?base64?')) return name;
  return `=?base64?${Buffer.from(name, 'utf8').toString('base64')}?=`;
}

function protocolHeaders(message, negotiatedVersion) {
  const revision = message?.params?._meta?.[VERSION_META];
  if (typeof revision !== 'string' || !revision)
    return negotiatedVersion ? { 'MCP-Protocol-Version': negotiatedVersion } : {};

  const headers = { 'MCP-Protocol-Version': revision };
  if (typeof message.method === 'string') headers['Mcp-Method'] = message.method;
  if (message.method === 'tools/call' && typeof message.params.name === 'string')
    headers['Mcp-Name'] = toolHeader(message.params.name);
  return headers;
}

function errorReply(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function post(endpoint, token, message, negotiatedVersion) {
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...protocolHeaders(message, negotiatedVersion),
  };
  const body = JSON.stringify(message);

  for (let attempt = 0; ; attempt++) {
    // Ошибка прокси может прийти уже после записи. Повторяем только служебные запросы чтения.
    const response = await fetch(endpoint, { method: 'POST', headers, body, signal, redirect: 'manual' });
    const retryAfter = response.headers.get('Retry-After');
    if (
      attempt < 5 &&
      READ_METHODS.has(message?.method) &&
      (response.status === 429 || response.status === 503) &&
      /^\d+$/.test(retryAfter ?? '') &&
      Number(retryAfter) <= 30
    ) {
      await response.body?.cancel();
      await sleep(Number(retryAfter) * 1000, undefined, { signal });
      continue;
    }
    return response;
  }
}

async function forward(endpoint, token, message, negotiatedVersion) {
  const id = typeof message?.id === 'string' || Number.isFinite(message?.id) ? message.id : null;
  const notification = typeof message?.method === 'string' && !Object.hasOwn(message, 'id');
  try {
    const response = await post(endpoint, token, message, negotiatedVersion);
    if (response.status === 202 || notification) {
      await response.body?.cancel();
      return;
    }
    const payload = await response.json().catch(() => null);
    if (payload?.jsonrpc === '2.0' && payload.id === id) return payload;
    if (payload?.jsonrpc === '2.0' && payload.id === null && payload.error) return { ...payload, id };
    return errorReply(id, -32000, `CRM вернула HTTP ${response.status} без ответа JSON-RPC на этот запрос.`);
  } catch {
    // Текст сетевого исключения может включать адрес или заголовок. В stdout отдаём только свой ответ JSON-RPC.
    if (!notification) return errorReply(id, -32000, 'CRM не ответила или соединение прервалось.');
  }
}

async function relay(endpoint, token) {
  let negotiatedVersion;
  const lines = createInterface({ input: stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      await write(errorReply(null, -32700, 'Входная строка не содержит JSON.'));
      continue;
    }
    const reply = await forward(endpoint, token, message, negotiatedVersion);
    if (!reply) continue;
    if (message?.method === 'initialize' && reply.result?.protocolVersion)
      negotiatedVersion = reply.result.protocolVersion;
    await write(reply);
  }
}

function write(message) {
  return new Promise((resolve, reject) => {
    stdout.write(`${JSON.stringify(message)}\n`, error => (error ? reject(error) : resolve()));
  });
}
