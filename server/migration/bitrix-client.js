import dns from 'node:dns';
import {
  AmoAuthError,
  AmoError,
  BadAccountUrl,
  BodyDrop,
  createAmoClient,
  isPrivateAddress,
  streamToFile,
} from './amo-client.js';
import { egressProxyUrl, migrationFetch, ProxyError } from './egress.js';

// Домены порталов, без Bitrix24.Network, сайтов и магазинов. Международные зоны:
// https://helpdesk.bitrix24.com/open/6355275/ и https://helpdesk.bitrix24.com/open/6150819/
export const BITRIX_ZONES = Object.freeze([
  'ru',
  'by',
  'kz',
  'uz',
  'com',
  'de',
  'es',
  'com.br',
  'cn',
  'in',
  'eu',
  'fr',
  'it',
  'pl',
  'id',
  'com.tr',
  'jp',
  'vn',
  'tr',
  'uk',
  'co',
  'mx',
]);
export const WEBHOOK_HINT =
  'Вставьте адрес входящего вебхука облачного Битрикс24 вида https://портал.bitrix24.ru/rest/1/ключ/. Коробочные установки и собственные домены не поддерживаются';
export function webhookOrigin(token) {
  const match =
    typeof token === 'string' &&
    token.length <= 4096 &&
    /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.bitrix24\.([a-z.]+)\/rest\/[1-9]\d*\/[a-z0-9_-]+\/$/i.exec(
      token,
    );
  if (!match || !BITRIX_ZONES.includes(match[2].toLowerCase())) throw new BadAccountUrl(WEBHOOK_HINT);
  return new URL(token).origin;
}

export const isBitrix = url => /^https:\/\/[^.]+\.bitrix24\./.test(url);
export const sourceName = url => (isBitrix(url) ? 'Битрикс24' : 'ОМА');

export const createSourceClient = options =>
  isBitrix(options.baseUrl) ? createBitrixClient(options) : createAmoClient(options);

const READ = new Set([
  'crm.category.list',
  'crm.status.list',
  'user.get',
  'crm.deal.list',
  'crm.lead.list',
  'crm.deal.fields',
  'crm.lead.fields',
  'crm.contact.fields',
  'crm.company.fields',
  'crm.deal.contact.items.get',
  'crm.contact.list',
  'crm.company.list',
  'crm.timeline.comment.list',
  'crm.activity.list',
  'tasks.task.list',
  'disk.file.get',
  'crm.item.get',
]);
function assertMethod(method) {
  if (!READ.has(method)) throw new AmoError('Переезд разрешает только чтение Битрикс24');
}

// Для batch принимаем только пары [метод, параметры]. Готовые строки и вложенные пакеты не пропускаем.
function command([method, params = {}]) {
  assertMethod(method);
  const query = new URLSearchParams();
  function append(key, value) {
    if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) append(key + '[' + k + ']', v);
    else if (value != null) query.append(key, String(value));
  }
  for (const [key, value] of Object.entries(params)) append(key, value);
  return method + '?' + query;
}

const slots = new Map();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const invalid = () => new AmoError('Битрикс24 вернул неполный ответ. Проверьте права вебхука');
const denied = status => new AmoAuthError('Битрикс24 не принимает вебхук. Проверьте адрес и права доступа', { status });
const busy = code => code === 'QUERY_LIMIT_EXCEEDED' || code === 'OPERATION_TIME_LIMIT';
const auth = code =>
  [
    'INVALID_CREDENTIALS',
    'NO_AUTH_FOUND',
    'INVALID_TOKEN',
    'expired_token',
    'insufficient_scope',
    'ACCESS_DENIED',
    'ERROR_ACCESS_DENIED',
  ].includes(code);

export function createBitrixClient({
  baseUrl,
  token,
  fetchImpl = migrationFetch,
  lookup = dns.promises.lookup,
  sleep = delay,
  now = Date.now,
  timeoutMs = 120000,
  downloadTimeoutMs = 600000,
  signal,
} = {}) {
  const base = webhookOrigin(token);
  if (baseUrl && baseUrl !== base) throw new BadAccountUrl('Нужен вебхук того же портала Битрикс24');
  const secret = token.split('/').at(-2);
  const encoded = encodeURIComponent(token);
  // Счётчик общий для обзора, счётчика воронок и фоновой выгрузки одного портала.
  async function throttle() {
    const t = now();
    for (const [host, at] of slots) if (at <= t) slots.delete(host);
    const at = slots.get(base) ?? t;
    slots.set(base, at + 500);
    if (at > t) await sleep(at - t);
    signal?.throwIfAborted();
  }
  async function request(url, init, handle, ms) {
    for (let i = 0; i < 6; i++) {
      if (i) await sleep(i * 2000);
      await throttle();
      let res;
      try {
        res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(ms) });
      } catch (error) {
        if (error instanceof ProxyError) throw error;
        continue;
      }
      if ([408, 429].includes(res.status) || res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      try {
        const value = await handle(res);
        if (value !== undefined) return value;
      } catch (error) {
        if (!(error instanceof BodyDrop)) throw error;
      }
    }
    throw new AmoError('Битрикс24 не ответил после шести попыток. Повторите выгрузку позже', { transient: true });
  }
  async function send(method, params) {
    return request(
      token + method + '.json',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) },
      async res => {
        if ([401, 403].includes(res.status)) {
          await res.body?.cancel().catch(() => {});
          throw denied(res.status);
        }
        let data;
        // Не отдаём наверх тело ошибки, URL, диагностические заголовки и ошибки разбора JSON.
        try {
          const text = await res.text();
          data = JSON.parse(text, (key, value) => {
            if (typeof value !== 'string') return value;
            if (
              (method === 'crm.item.get' && key === 'urlMachine') ||
              (method === 'disk.file.get' && key === 'DOWNLOAD_URL')
            )
              return value;
            const cleaned = value.replaceAll(token, '***').replaceAll(encoded, '***');
            return secret.length >= 8 ? cleaned.replaceAll(secret, '***') : cleaned;
          });
        } catch {
          if (res.ok) return;
          throw invalid();
        }
        const errors = [data?.error, ...Object.values(data?.result?.result_error ?? {}).map(e => e.error)].filter(
          Boolean,
        );
        if (errors.some(busy)) return;
        if (errors.some(auth)) throw denied(res.status);
        if (!res.ok || errors.length || data?.result == null)
          throw new AmoError('Битрикс24 отклонил запрос ' + method + '. Проверьте права вебхука', {
            status: res.status,
          });
        return data;
      },
      timeoutMs,
    );
  }
  async function call(method, params = {}) {
    assertMethod(method);
    return send(method, params);
  }
  async function batch(commands) {
    if (!Array.isArray(commands) || !commands.length || commands.length > 50)
      throw new AmoError('В пакете должно быть от 1 до 50 команд');
    const cmd = Object.fromEntries(commands.map((c, i) => ['q' + i, command(c)]));
    const { result } = await send('batch', { halt: 0, cmd });
    return Object.keys(cmd).map(key => {
      const value = result.result?.[key];
      if (value == null) throw invalid();
      return { result: value, next: result.result_next?.[key] };
    });
  }
  // Для больших таблиц CRM не просим подсчёт всех записей на каждой странице.
  async function* walk(method, params = {}, { byId = false, key } = {}) {
    let start = 0,
      last = 0;
    for (;;) {
      const page = await call(
        method,
        byId
          ? { ...params, filter: { ...params.filter, '>ID': last }, order: { ID: 'ASC' }, start: -1 }
          : { ...params, start },
      );
      const rows = key ? page.result[key] : page.result;
      if (!Array.isArray(rows)) throw invalid();
      yield* rows;
      if (byId) {
        if (rows.length < 50) return;
        const id = Number(rows.at(-1).ID);
        if (!Number.isSafeInteger(id) || id <= last) throw invalid();
        last = id;
      } else {
        if (page.next == null) return;
        if (!(Number(page.next) > start)) throw invalid();
        start = Number(page.next);
      }
    }
  }

  async function download(raw, { maxBytes, to }) {
    if (!(Number.isFinite(maxBytes) && maxBytes > 0 && to)) throw new AmoError('Не задан предел или путь файла');
    let url;
    const bad = () => new AmoError('Ссылка не ведёт в файловое хранилище Битрикс24');
    for (let hop = 0; hop <= 5; hop++) {
      try {
        url = new URL(raw, url ?? base);
      } catch {
        throw bad();
      }
      // Ссылка с авторизацией — только с этого портала и только на обработчик скачивания.
      const portal =
        url.origin === base &&
        /^\/(?:rest\/(?:download|crm\.controller\.item\.getfile)\.json|disk\/downloadFile\/\d+\/?)$/i.test(
          url.pathname,
        );
      const cdn = hop > 0 && /^[a-z0-9-]+\.bitrix24-cdn\.(ru|com)$/.test(url.hostname);
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !(portal || cdn)) throw bad();
      if (!egressProxyUrl()) {
        let addresses;
        try {
          addresses = await lookup(url.hostname, { all: true });
        } catch {
          throw new AmoError('Не найден адрес хранилища Битрикс24', { transient: true });
        }
        if (!addresses.length || addresses.some(a => isPrivateAddress(a.address ?? a))) throw bad();
      }
      const out = await request(
        url.href,
        {},
        async res => {
          if (
            !res.ok ||
            (!/attachment/i.test(res.headers.get('content-disposition') || '') &&
              /html|json/i.test(res.headers.get('content-type') || ''))
          ) {
            await res.body?.cancel().catch(() => {});
            const location = res.headers.get('location');
            if (res.status >= 300 && res.status < 400 && location) return { location };
            throw new AmoError('Битрикс24 не отдал файл', { status: res.status });
          }
          return { bytes: await streamToFile(res, maxBytes, to, 'Файл') };
        },
        downloadTimeoutMs,
      );
      if (!out.location) return out;
      raw = out.location;
    }
    throw bad();
  }
  return { base, call, batch, walk, download };
}
