// Клиент API v4 прежней CRM (ОМА) для «Переезда из ОМА»: только чтение и скачивание вложений.
// Переезд только читает из ОМА и ничего там не пишет, не меняет и не удаляет: любой метод, кроме GET, клиент
// отклоняет до сети (readOnlyFetch).
// Порт get/walk и скачивания файлов из tools/import/amo_export.py.
//
// Безопасность:
// - адрес аккаунта — только https://<поддомен>.amocrm.ru | .amocrm.com | .kommo.com;
// - токен уходит только на свой аккаунт и хосты хранилища ОМА (get), в журнал и тексты ошибок не попадает;
// - запросы API не идут по редиректам (redirect: 'manual'): токен не уходит на чужой хост;
// - файлы — только https с хостов MIGRATION_FILE_HOSTS, без токена. Каждый переход проверяет клиент,
//   IP проверяет клиент при прямом соединении или прокси в облаке. Размер ограничен maxBytes. Хранилище ОМА отдаёт файл
//   переходом на свою корзину (MIGRATION_FILE_REDIRECT_HOSTS: точный хост и начало пути): туда — только по переходу
//   с хоста ОМА.
// - старые вложения (у примечания нет file_uuid) отдаёт сам аккаунт: download('/download/<имя>', { withToken: true }).
//   Токен уходит только в этот первый запрос и только своему аккаунту, переходы идут без него; 401/403 на нём —
//   AmoAuthError, как у get. С аккаунта переход допускается только в корзину: переход на свой /404 — файл удалён
//   (404), любой другой (страница входа, панель) или страница HTML вместо файла — отказ, страница файлом не станет.
// - soft: true у ошибки — отказ не про сам файл (переход на неразрешённый хост, 403 корзины после перехода — например,
//   истекла подпись ссылки): выгрузка пишет его в files_failed, но следующий проход спросит файл снова.
// - download(url, { maxBytes, to }) пишет тело кусками прямо в файл to (права 600): в памяти лежит один кусок, файл
//   на сотни МБ память процесса не раздувает. Сбой, обрыв, отмена или предел размера — файл to удаляется. Без to
//   тело собирается в Buffer: только для мелких ответов.
// - не чаще rps запросов в секунду; 408, 429 и 5xx — повтор через 2 + попытка·2 с, всего до 6 попыток; после них
//   AmoError с transient: true (временный сбой, выгрузка его повторит).
import dns from 'node:dns';
import fs from 'node:fs/promises';
import net from 'node:net';
import { egressProxyUrl, migrationFetch, ProxyError } from './egress.js';

export const MIGRATION_FILE_HOSTS = Object.freeze(['.amocrm.ru', '.amocrm.com', '.kommo.com']);
// корзины, куда ОМА переводит за телом файла: хост и начало пути (проверено на живой ОМА).
// S3 — файлы хранилища drive-*.amocrm.ru; VK Cloud — старые вложения с <аккаунт>.amocrm.ru/download/<имя>.
export const MIGRATION_FILE_REDIRECT_HOSTS = Object.freeze([
  Object.freeze({ host: 'amocrm-drive-prod.s3.eu-central-1.amazonaws.com', path: '/' }),
  Object.freeze({ host: 'hb.bizmrg.com', path: '/prod_bucket/' }),
]);

const ACCOUNT_HOST = /^([a-z0-9][a-z0-9-]{0,62})\.(amocrm\.ru|amocrm\.com|kommo\.com)$/;
const MAX_ATTEMPTS = 6;
const MAX_REDIRECTS = 5;
const ERROR_BODY_CHARS = 200;

export class BadAccountUrl extends Error {
  constructor(message = 'Адрес аккаунта ОМА: https://<поддомен>.amocrm.ru, .amocrm.com или .kommo.com') {
    super(message);
    this.name = 'BadAccountUrl';
  }
}

// transient: true — ОМА не ответила (сеть, срок запроса, 408, 429 и 5xx после всех попыток, обрыв тела, DNS, тело
// не JSON при коде 200): повтор позже
// может пройти. Без него — ответ окончательный (404, запрет, предел размера, чужой хост).
export class AmoError extends Error {
  constructor(message, { status, transient = false } = {}) {
    super(message);
    this.name = 'AmoError';
    if (status) this.status = status;
    if (transient) this.transient = true;
  }
}

export class AmoAuthError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.name = 'AmoAuthError';
    if (status) this.status = status;
  }
}

/** Адрес аккаунта ОМА → 'https://<поддомен>.<домен>' или BadAccountUrl. Путь, запрос и якорь отбрасываются. */
export function normalizeAccountUrl(raw) {
  if (typeof raw !== 'string') throw new BadAccountUrl();
  let text = raw.trim();
  if (!text) throw new BadAccountUrl();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new BadAccountUrl();
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new BadAccountUrl();
  const host = url.hostname.toLowerCase();
  if (!ACCOUNT_HOST.test(host)) throw new BadAccountUrl();
  return `https://${host}`;
}

/** Ссылка на файл ведёт в хранилище ОМА: https, хост — поддомен из MIGRATION_FILE_HOSTS, порт по умолчанию.
 *  afterRedirect — адрес пришёл переходом с хоста ОМА: тогда можно и корзину из MIGRATION_FILE_REDIRECT_HOSTS
 *  (точный хост, путь с её начала; путь уже без «..»: URL его сворачивает). */
export function isAllowedFileUrl(raw, { afterRedirect = false } = {}) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  if (afterRedirect && isBucket(url)) return true;
  return MIGRATION_FILE_HOSTS.some(suffix => host.length > suffix.length && host.endsWith(suffix));
}

function isBucket(url) {
  const host = url.hostname.toLowerCase();
  return MIGRATION_FILE_REDIRECT_HOSTS.some(r => r.host === host && url.pathname.startsWith(r.path));
}

/** Токен ОМА: только видимые символы ASCII (коды 33–126). Кириллица, пробелы и прочее — признак неверной вставки. */
export const isTokenText = token => typeof token === 'string' && token.length <= 4096 && /^[\x21-\x7e]+$/.test(token);

// --- частные сети ---

const V4_PRIVATE = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].map(([base, bits]) => [v4ToInt(base), bits]);

function v4ToInt(addr) {
  return addr.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

function isPrivateV4Int(n) {
  return V4_PRIVATE.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
}

// IPv6 → 8 чисел по 16 бит; поддерживает «::» и IPv4 в хвосте (::ffff:10.0.0.5).
function v6ToHextets(addr) {
  let text = addr.split('%')[0];
  const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const n = v4ToInt(tail[1]);
    text = `${text.slice(0, -tail[1].length)}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = rest === undefined ? [] : rest ? rest.split(':') : [];
  const fill = text.includes('::') ? 8 - left.length - right.length : 0;
  return [...left, ...Array(fill).fill('0'), ...right].map(h => parseInt(h, 16));
}

/** Адрес в частной, служебной или широковещательной сети. Нераспознанный адрес считается частным. */
export function isPrivateAddress(address) {
  const addr = String(address ?? '');
  if (net.isIPv4(addr)) return isPrivateV4Int(v4ToInt(addr));
  if (!net.isIPv6(addr)) return true;
  const h = v6ToHextets(addr);
  if (h.length !== 8 || h.some(x => !Number.isInteger(x))) return true;
  const embeddedV4 = h[6] * 65536 + h[7];
  // ::, ::1 и ::a.b.c.d (совместимый, устаревший) — нули в первых 96 битах
  if (h.slice(0, 6).every(x => x === 0)) return isPrivateV4Int(embeddedV4);
  // ::ffff:a.b.c.d — IPv4 в IPv6
  if (h.slice(0, 5).every(x => x === 0) && h[5] === 0xffff) return isPrivateV4Int(embeddedV4);
  // 64:ff9b::/96 — NAT64
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every(x => x === 0)) return isPrivateV4Int(embeddedV4);
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8
  return false;
}

// --- клиент ---

// Метод запроса: из init, а у объекта Request — и его собственный; оба должны быть GET.
function methodsOf(input, init) {
  const out = [String(init?.method ?? 'GET')];
  if (input && typeof input === 'object' && typeof input.method === 'string') out.push(input.method);
  return out.map(m => m.toUpperCase());
}

/** fetch, который пропускает только GET: остальное — AmoError до сети. Клиент ОМА ходит в сеть только через него. */
export function readOnlyFetch(fetchImpl) {
  return async (input, init) => {
    const bad = methodsOf(input, init).find(m => m !== 'GET');
    if (bad) throw new AmoError(`Переезд только читает ОМА: запрос ${bad.slice(0, 16)} не отправлен`);
    return fetchImpl(input, init);
  };
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Обрыв соединения или таймаут при чтении тела ответа: внутренний знак для повтора, наружу не выходит.
export class BodyDrop extends Error {
  constructor(error) {
    super('обрыв ответа');
    this.code = errorCode(error);
  }
}

// Только код или имя ошибки: её текст может нести адрес или что угодно ещё.
function errorCode(error) {
  return String(error?.cause?.code || error?.code || error?.name || 'ошибка');
}

export function createAmoClient({
  baseUrl,
  token,
  fetchImpl = migrationFetch,
  sleep = defaultSleep,
  lookup = dns.promises.lookup,
  rps = 7,
  now = Date.now,
  timeoutMs = 120_000,
  downloadTimeoutMs = 600_000,
} = {}) {
  const base = normalizeAccountUrl(baseUrl);
  const send = readOnlyFetch(fetchImpl);
  if (!isTokenText(token)) throw new TypeError('Нужен токен ОМА');
  if (!(Number.isFinite(rps) && rps > 0)) throw new TypeError('rps — положительное число');

  const secrets = [token, encodeURIComponent(token)];
  const clean = text => {
    let out = String(text ?? '');
    for (const s of secrets) out = out.split(s).join('***');
    return out;
  };
  const amoError = (message, status) => new AmoError(clean(message), { status });
  const amoDown = (message, status) => new AmoError(clean(message), { transient: true, status });
  // предел размера: выгрузка пишет в отчёт «больше N МБ», без адреса
  const tooBig = message => Object.assign(amoError(message), { tooBig: true });
  // отказ не про сам файл: следующий проход выгрузки спросит его снова
  const soft = (message, status) => Object.assign(amoError(message, status), { soft: true });

  // Очередь: место каждому запросу назначается сразу, при вызове, поэтому и параллельные вызовы идут не чаще rps.
  const interval = 1000 / rps;
  let nextAt = 0;
  async function throttle() {
    const t = now();
    const at = Math.max(t, nextAt);
    nextAt = at + interval;
    if (at > t) await sleep(at - t);
  }

  // Запрос с повторами 429, 5xx, сетевых сбоев и обрывов тела. Остальные ответы, в том числе 3xx, разбирает handle(res);
  // обрыв при чтении тела внутри handle — BodyDrop — повторяется в тех же 6 попытках.
  async function request(url, init, label, limitMs, handle) {
    // запись в ОМА отклоняется до первой попытки, без повторов. Проверку не убирать как лишнюю рядом с readOnlyFetch:
    // без неё отказ readOnlyFetch попадёт в catch ниже, повторится 6 раз как «нет связи» и выйдет временным сбоем
    const bad = methodsOf(url, init).find(m => m !== 'GET');
    if (bad) throw amoError(`Переезд только читает ОМА: запрос ${bad.slice(0, 16)} не отправлен`);
    let last = '';
    let lastStatus = 0;
    let drop = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep((2 + (attempt - 1) * 2) * 1000);
      await throttle();
      let res;
      try {
        res = await send(url, { ...init, signal: AbortSignal.timeout(limitMs) });
      } catch (error) {
        if (error instanceof ProxyError) throw error;
        last = `нет связи: ${errorCode(error)}`;
        lastStatus = 0;
        drop = null;
        continue;
      }
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        last = `ответ ${res.status}`;
        lastStatus = res.status;
        drop = null;
        await res.body?.cancel().catch(() => {});
        continue;
      }
      try {
        return await handle(res);
      } catch (error) {
        if (!(error instanceof BodyDrop)) throw error;
        drop = error;
      }
    }
    if (drop) throw amoDown(`ОМА: обрыв ответа на ${label} (${drop.code})`);
    throw amoDown(`ОМА не отвечает на ${label} после ${MAX_ATTEMPTS} попыток (${last})`, lastStatus || undefined);
  }

  async function bodySnippet(res) {
    try {
      const buf = await readLimited(res, 4096, { truncate: true });
      return clean(buf.toString('utf8')).slice(0, ERROR_BODY_CHARS);
    } catch {
      return '';
    }
  }

  // Тело ответа не длиннее limit байт: больше — обрыв чтения и AmoError (или обрезка при truncate).
  async function readLimited(res, limit, { truncate = false, label = 'файл' } = {}) {
    const declared = Number(res.headers.get('content-length'));
    if (!truncate && Number.isFinite(declared) && declared > limit) {
      await res.body?.cancel().catch(() => {});
      throw tooBig(`${label} больше предела ${limit} байт`);
    }
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      let step;
      try {
        step = await reader.read();
      } catch (error) {
        throw new BodyDrop(error);
      }
      const { done, value } = step;
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        if (truncate) {
          chunks.push(value);
          break;
        }
        throw tooBig(`${label} больше предела ${limit} байт`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  // Путь API → полный адрес. Разрешены только свой аккаунт и хранилище ОМА (адрес drive_url из ответа аккаунта).
  function apiUrl(path, params) {
    let url = null;
    if (typeof path === 'string') {
      try {
        if (/^https:\/\//i.test(path)) url = new URL(path);
        else if (path.startsWith('/') && !path.startsWith('//')) url = new URL(path, base);
      } catch {
        url = null;
      }
    }
    const own = url && url.origin === base && !url.username && !url.password;
    if (!url || !(own || isAllowedFileUrl(url.href))) throw amoError('Адрес запроса вне аккаунта ОМА');
    for (const [key, value] of Object.entries(params || {})) {
      if (value === undefined || value === null) continue;
      for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(v));
    }
    return url;
  }

  async function get(path, params) {
    const url = apiUrl(path, params);
    const label = `${url.host}${url.pathname}`;
    return request(
      url.href,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'manual' },
      label,
      timeoutMs,
      res => readJson(res, label),
    );
  }

  async function readJson(res, label) {
    if (res.status === 204) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new AmoAuthError(`ОМА не принимает токен (${res.status}) на ${clean(label)}`, { status: res.status });
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw amoError(`ОМА ответила переходом ${res.status} на ${label}, переход не выполнен`, res.status);
    }
    // у аккаунта с истёкшей подпиской ОМА закрывает API (402 «Пробный или платный период истек»),
    // а выпустить токен не даёт вовсе. Владельцу — что делать, а не код ответа
    if (res.status === 402) {
      await res.body?.cancel().catch(() => {});
      throw amoError(
        'Подписка ОМА истекла: неоплаченному аккаунту ОМА не отдаёт данные. Продлите подписку на время переезда ' +
          'или выгрузите сделки таблицей («Экспорт» в списке сделок ОМА)',
        402,
      );
    }
    if (!res.ok) {
      const snippet = await bodySnippet(res);
      throw amoError(`ОМА ${res.status} на ${label}${snippet ? `: ${snippet}` : ''}`, res.status);
    }
    let text;
    try {
      text = await res.text();
    } catch (error) {
      throw new BodyDrop(error);
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      // страница ошибки прокси с кодом 200: временный сбой, повтор позже может пройти
      throw amoDown(`ОМА прислала не JSON на ${label}`);
    }
  }

  async function* walk(path, key, params, limit = 250) {
    for (let page = 1; ; page++) {
      const data = await get(path, { ...params, page, limit });
      if (!data) return;
      const items = data._embedded?.[key] ?? [];
      yield* items;
      if (!data._links?.next || items.length === 0) return;
    }
  }

  async function assertPublicHost(host) {
    let found;
    try {
      found = await lookup(host, { all: true });
    } catch {
      throw amoDown(`Не найден адрес ${host}`);
    }
    const list = (Array.isArray(found) ? found : [found]).map(a => (typeof a === 'string' ? a : a?.address));
    if (list.length === 0 || list.some(isPrivateAddress)) {
      throw amoError(`Адрес ${host} ведёт во внутреннюю сеть, файл не скачивается`);
    }
  }

  // to — путь файла: тело пишется туда по кускам, ответ — { bytes }. Без to — Buffer (только мелкие ответы).
  // withToken — старое вложение: rawUrl — путь своего аккаунта ('/download/<имя>'), токен только в первом запросе.
  async function download(rawUrl, { maxBytes, to, withToken = false } = {}) {
    if (!(Number.isFinite(maxBytes) && maxBytes > 0)) throw amoError('Не задан предел размера файла');
    if (to !== undefined && (typeof to !== 'string' || !to)) throw amoError('Не задан файл для скачивания');
    let current = String(rawUrl ?? '');
    if (withToken) {
      let own = null;
      try {
        if (current.startsWith('/') && !current.startsWith('//')) own = new URL(current, base);
      } catch {
        own = null;
      }
      if (!own || own.origin !== base) throw amoError('Файл с токеном — только со своего аккаунта ОМА');
      current = own.href;
    }
    // в корзину S3 пускает только переход с хоста ОМА; с самой корзины дальше — только снова на хосты ОМА
    let fromAmo = false;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isAllowedFileUrl(current, { afterRedirect: fromAmo })) {
        if (!hop) throw amoError('Файл не из хранилища ОМА');
        // после перехода current — уже разобранный адрес; в текст только хост: в адресе бывает подпись ссылки
        throw soft(`ОМА перевела за файлом на ${new URL(current).host}, туда переезд не ходит`);
      }
      const url = new URL(current);
      if (!egressProxyUrl()) await assertPublicHost(url.hostname);
      const label = `файл с ${url.host}`;
      const auth = withToken && hop === 0;
      const init = auth
        ? { headers: { Authorization: `Bearer ${token}` }, redirect: 'manual' }
        : { redirect: 'manual' };
      const out = await request(url.href, init, label, downloadTimeoutMs, async res => {
        if (auth && (res.status === 401 || res.status === 403)) {
          await res.body?.cancel().catch(() => {});
          throw new AmoAuthError(`ОМА не принимает токен (${res.status}) на ${clean(label)}`, { status: res.status });
        }
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          await res.body?.cancel().catch(() => {});
          if (!location) throw amoError(`${label}: переход ${res.status} без адреса`, res.status);
          return { location, status: res.status };
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          // 403 корзины после перехода: чаще всего истекла подпись ссылки, следующий проход получит новую
          if (hop > 0 && res.status === 403) throw soft(`${label}: ответ 403`, 403);
          throw amoError(`${label}: ответ ${res.status}`, res.status);
        }
        // свой аккаунт отдаёт файл переходом в корзину; ответ без типа или страница HTML — это не файл
        if (auth && /^$|html/i.test((res.headers.get('content-type') || '').trim())) {
          await res.body?.cancel().catch(() => {});
          throw soft('ОМА прислала страницу вместо файла');
        }
        if (to) return { body: { bytes: await streamToFile(res, maxBytes, to, label) } };
        return { body: await readLimited(res, maxBytes, { label }) };
      });
      if (out.body) return out.body;
      fromAmo = isAllowedFileUrl(url.href);
      let next;
      try {
        next = new URL(out.location, url);
      } catch {
        throw amoError(`${label}: переход на неверный адрес`, out.status);
      }
      // старое вложение: свой аккаунт переводит либо в корзину, либо на свой /404 (файла нет); остальное — страница
      if (auth && !isBucket(next)) {
        if (next.origin === base && /^\/404\/?$/.test(next.pathname)) throw amoError(`${label}: ответ 404`, 404);
        throw soft(`ОМА перевела за файлом на ${next.host}${next.origin === base ? next.pathname.slice(0, 40) : ''}`);
      }
      current = next.href;
    }
    throw amoError(`Слишком много переходов при скачивании файла (больше ${MAX_REDIRECTS})`);
  }

  return { get, walk, download };
}

// Тело ответа прямо в файл file (права 600), кусок за куском: в памяти один кусок. Больше limit байт — обрыв чтения,
// файл удаляется, AmoError (окончательный сбой). Обрыв тела — BodyDrop (повтор), ошибка диска — наружу с кодом.
// Любой сбой удаляет недописанный файл. → число записанных байт.
export async function streamToFile(res, limit, file, label) {
  const tooBig = message => Object.assign(new AmoError(message), { tooBig: true });
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => {});
    throw tooBig(`${label} больше предела ${limit} байт`);
  }
  const reader = res.body?.getReader() ?? null;
  let handle = null;
  let total = 0;
  try {
    handle = await fs.open(file, 'w', 0o600);
    await handle.chmod(0o600);
    while (reader) {
      let step;
      try {
        step = await reader.read();
      } catch (error) {
        throw new BodyDrop(error);
      }
      const { done, value } = step;
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw tooBig(`${label} больше предела ${limit} байт`);
      for (let at = 0; at < value.byteLength;) {
        const { bytesWritten } = await handle.write(value, at, value.byteLength - at);
        at += bytesWritten;
      }
    }
    const done = handle;
    handle = null;
    await done.close();
    return total;
  } catch (error) {
    if (!(error instanceof BodyDrop)) await reader?.cancel().catch(() => {});
    await handle?.close().catch(() => {});
    await fs.rm(file, { force: true }).catch(() => {});
    throw error;
  }
}
