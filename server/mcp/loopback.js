// Внутренний запрос инструмента MCP к этому же серверу. Инструмент ничего не читает из базы
// сам: он зовёт существующий маршрут CRM по HTTP на тот адрес и порт, куда пришёл запрос /api/mcp, с тем же заголовком
// Authorization. Запрос проходит все слои, как запрос today-crm.py: ворота Bearer, предел частоты, вход по ключу,
// need/keyRule, видимость, present и пометку источника via='mcp'. Ни одной своей проверки прав здесь нет.
//
// Что здесь есть — защита самого внутреннего запроса:
// - адрес: только /api/… этого сервера, не /api/mcp (запрос не зацикливается) и без сегментов «.» и «..»; метод — GET,
//   POST или PATCH (инструменты больше ничего не шлют). Маршрут инструмента дополнительно сверяет runTool;
// - заголовки: Authorization запроса /api/mcp, Accept, X-Forwarded-For (адрес агента) и тело JSON. Куки и остальные
//   заголовки агента не передаются;
// - 429 и 503 с Retry-After до 30 с пережидаются, до 5 повторов (как в today-crm.py); клиент закрыл соединение —
//   ожидание прерывается и новые запросы не начинаются; на запрос — 60 с (свой код PAGE_TIME_UP), на весь вызов инструмента — 120 с (после —
//   «Запрос занял слишком много времени», all_pages отдаёт собранное с _truncated), на ответ — не больше 16 МБ;
// - сбой соединения агенту — нейтральным текстом «CRM не ответила, попробуйте ещё раз», адрес и код — в журнал сервера.
import { Agent, request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { PAGE_TIME_UP, TIME_UP } from './tools.js';

const TIMEOUT_MS = 60_000;
const RETRIES = 5;
const MAX_RETRY_AFTER = 30;
const MAX_RESPONSE = 16 * 1024 * 1024;
const METHODS = new Set(['GET', 'POST', 'PATCH']);
const MCP_SELF = /^\/api\/mcp(?:\/|$)/;
// соединения к себе живут между вызовами: агент шлёт десятки запросов подряд
const agent = new Agent({ keepAlive: true, maxSockets: 16 });

const CLOSED = 'внутренний запрос отменён: клиент закрыл соединение';
const NO_ANSWER = 'CRM не ответила, попробуйте ещё раз';
const TIME_UP_TEXT = 'Запрос занял слишком много времени';
const pageTimeUpText = seconds => `CRM не ответила на запрос за ${seconds} секунд`;
// общий срок вызова инструмента: все страницы all_pages и все повторы
export const DEADLINE_MS = 120_000;

// адрес внутреннего запроса: путь от /api/ со строкой запроса, без схемы и хоста
function allowedPath(method, path) {
  if (!METHODS.has(method) || typeof path !== 'string') return false;
  if (!path.startsWith('/api/') || /[\s\\#]/.test(path)) return false;
  // управляющие символы (Node и так не отправит такой путь, но пусть отказ будет здесь)
  if ([...path].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return false;
  const pathname = path.split('?')[0];
  if (MCP_SELF.test(pathname)) return false;
  return !pathname.split('/').some(part => /^(?:\.|%2e){1,2}$/i.test(part));
}

// Retry-After в секундах у 429 и 503, если ждать не дольше 30 с; иначе null — ответ отдаётся как есть
function retryAfter(response) {
  if (response.status !== 429 && response.status !== 503) return null;
  const value = String(response.retryAfter ?? '');
  if (!/^\d+$/.test(value) || Number(value) > MAX_RETRY_AFTER) return null;
  return Number(value);
}

// ошибка, текст которой можно отдать агенту как есть (у сбоев соединения текст нейтральный: адреса — только в журнал)
class Refusal extends Error {}
const timeUp = () => Object.assign(new Refusal(TIME_UP_TEXT), { code: TIME_UP });
// seconds — срок страницы из pageMs: пометка у all_pages берёт число отсюда
const pageTimeUp = ms => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return Object.assign(new Refusal(pageTimeUpText(seconds)), { code: PAGE_TIME_UP, seconds });
};

// req — запрос /api/mcp после входа по ключу; signal — клиент закрыл соединение; deadlineMs — общий срок вызова
// инструмента на все страницы и повторы. io.call(method, path, body?) → { status, text } последнего ответа (после
// повторов). Один loopback — на один вызов инструмента: срок считается от его создания
export function loopback(req, signal, { deadlineMs = DEADLINE_MS, pageMs = TIMEOUT_MS } = {}) {
  const host = req.socket.localAddress;
  const port = req.socket.localPort;
  const authorization = req.get('authorization');
  const forwardedFor = req.ip;
  const deadline = AbortSignal.timeout(deadlineMs);
  const stopped = AbortSignal.any([signal, deadline]);

  const once = (method, path, payload) =>
    new Promise((resolve, reject) => {
      const headers = { Accept: 'application/json', Authorization: authorization };
      if (forwardedFor) headers['X-Forwarded-For'] = forwardedFor;
      if (payload != null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const timeout = AbortSignal.timeout(pageMs);
      let refusal = null;
      // любой сбой — один ответ: отмена клиентом, срок, свой отказ или нейтральный текст (подробности — в журнал)
      const failed = error => {
        if (refusal) return reject(refusal);
        if (signal.aborted) return reject(new Refusal(CLOSED));
        if (deadline.aborted) return reject(timeUp());
        if (timeout.aborted) return reject(pageTimeUp(pageMs));
        console.error(`MCP: внутренний запрос ${method} ${path.split('?')[0]}:`, error?.code ?? '', error?.message);
        reject(new Refusal(NO_ANSWER));
      };
      const outgoing = request(
        { host, port, method, path, headers, agent, signal: AbortSignal.any([stopped, timeout]) },
        response => {
          const chunks = [];
          let size = 0;
          response.on('data', chunk => {
            size += chunk.length;
            if (size <= MAX_RESPONSE) return chunks.push(chunk);
            refusal ??= new Refusal('ответ CRM больше 16 МБ: сузьте запрос');
            outgoing.destroy(refusal);
          });
          response.on('end', () =>
            resolve({
              status: response.statusCode,
              retryAfter: response.headers['retry-after'],
              text: Buffer.concat(chunks).toString('utf8'),
            }),
          );
          response.on('error', failed);
        },
      );
      outgoing.on('error', failed);
      outgoing.end(payload ?? undefined);
    });

  return {
    async call(method, path, body) {
      if (!allowedPath(method, path)) throw new Error(`внутренний запрос ${method} ${path}: адрес не разрешён`);
      const payload = body === undefined ? null : JSON.stringify(body);
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted) throw new Refusal(CLOSED);
        if (deadline.aborted) throw timeUp();
        const response = await once(method, path, payload);
        const wait = attempt < RETRIES ? retryAfter(response) : null;
        if (wait === null) return { status: response.status, text: response.text };
        try {
          await sleep(wait * 1000, undefined, { signal: stopped });
        } catch {
          throw signal.aborted ? new Refusal(CLOSED) : timeUp();
        }
      }
    },
  };
}
