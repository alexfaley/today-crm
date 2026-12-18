// today CRM: предел частоты запросов и очередь тяжёлых.
//
// Зачем. Сервер обрабатывает запросы по одному, база синхронная: 20 тяжёлых поисков разом держали всех 4 с, и даже
// лёгкий запрос ждал их конца. Скрипт, агент или ключ API в цикле мог заморозить CRM для команды.
//
// Как устроено (своим кодом, без сторонних пакетов):
// 1. Ведро на каждого: пользователь (cookie сессии), ключ API (Bearer), без входа — адрес. 30 запросов разом,
//    пополняется по 10 в секунду; без входа — по адресу, пошире (90 и 30 в секунду). Сверх — 429 и Retry-After.
//    В приложении (server/index.js, rateKeys) ключ узнаётся по базе: личный — ведро сотрудника (все его ключи вместе,
//    с одним тяжёлым слотом), общий — своё, выдуманный — ведро адреса. Браузер — по сессии.
// 2. Тяжёлые запросы (выгрузки, импорт, отчёты, API отчётов) — через очередь: одновременно не больше двух на всю
//    CRM, у одного клиента — один. Следующий тяжёлый
//    запускается через setImmediate — лёгкие запросы, пришедшие за это время, проходят между тяжёлыми.
//    Ждать в очереди дольше 10 с — 503 и Retry-After.
// 3. Поиск (/api/search и текстовый поиск в списках — запрос с q или query) — свой счётчик: у одного клиента
//    не больше трёх поисков разом, сверх — 429; отчёт клиента поиск не отключает. /api/search считается в своём
//    потоке со своей очередью (server/search-thread.js) и общую очередь не проходит; поиск в списках считается
//    в основном потоке и идёт через общую очередь, чтобы лёгкие проходили между ними.
// 4. Сторож задержки: если сервер отстаёт больше чем на секунду, новые тяжёлые запросы и поиски получают 503
//    на пару секунд.
// 5. Ключ подключения звонков и переписки (мостик, server/comms/api.js) — своё ведро: 30 разом, 10 в секунду.
//    Переотправка истории, рассылка или повторы
//    после сбоя получают 429 с Retry-After, мостик повторяет позже; пределы сотрудников (RATE_LIMIT_*) его не меняют.
//    Корзину 'comms:<ключ>' даёт clientKey (server/index.js) запросам событий мостика по общему ключу.
//
// Настройки: RATE_LIMIT=off — выключить (по умолчанию выключен только в юнит-тестах, NODE_ENV=test),
// RATE_LIMIT_RPS, RATE_LIMIT_BURST, HEAVY_CONCURRENCY, HEAVY_PER_CLIENT, HEAVY_WAIT_MS, SEARCH_PER_CLIENT,
// COMMS_RATE_BURST и COMMS_RATE_RPS (ведро ключа подключения).

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

// корзина ключа подключения: своё ведро (пункт 5 выше)
export const COMMS_PREFIX = 'comms:';

export function createRateLimit(options = {}) {
  const env = process.env;
  const enabled = options.enabled ?? (env.RATE_LIMIT ? env.RATE_LIMIT !== 'off' : env.NODE_ENV !== 'test');
  const rps = options.rps ?? num('RATE_LIMIT_RPS', 10),
    burst = options.burst ?? num('RATE_LIMIT_BURST', 30),
    ipRps = options.ipRps ?? rps * 3,
    ipBurst = options.ipBurst ?? burst * 3,
    heavyConcurrency = options.heavyConcurrency ?? num('HEAVY_CONCURRENCY', 2),
    heavyPerClient = options.heavyPerClient ?? num('HEAVY_PER_CLIENT', 1),
    searchPerClient = options.searchPerClient ?? num('SEARCH_PER_CLIENT', 3),
    heavyWaitMs = options.heavyWaitMs ?? num('HEAVY_WAIT_MS', 10000),
    commsBurst = options.commsBurst ?? num('COMMS_RATE_BURST', 30),
    commsRps = options.commsRps ?? num('COMMS_RATE_RPS', 10),
    lagLimitMs = options.lagLimitMs ?? 1000,
    now = options.now ?? (() => Date.now());

  // ведра: ключ → { tokens, at }; старые выкидываем, чтобы карта не росла от сканеров
  const buckets = new Map();
  const take = (key, capacity, perSecond) => {
    const t = now();
    let b = buckets.get(key);
    if (!b) b = { tokens: capacity, at: t };
    b.tokens = Math.min(capacity, b.tokens + ((t - b.at) / 1000) * perSecond);
    b.at = t;
    buckets.delete(key);
    buckets.set(key, b);
    if (buckets.size > 50000) buckets.delete(buckets.keys().next().value);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) / perSecond);
  };

  // clientKey в options (server/index.js, rateKeys): чья корзина у запроса — и ведро, и тяжёлый слот, и счётчик
  // поисков. null — по умолчанию
  const ownKey = options.clientKey;
  const clientKey = req => ownKey?.(req) ?? defaultKey(req);
  const defaultKey = req => {
    const auth = req.get('authorization') || '';
    if (auth.startsWith('Bearer ')) return 'k:' + auth.slice(7, 48);
    const session = /(?:^|;\s*)(?:today_session|opencrm_session)=([^;]+)/.exec(req.headers.cookie || '');
    if (session) return 's:' + session[1].slice(0, 64);
    return 'ip:' + req.ip;
  };

  const HEAVY = [
    /^\/api\/export\//,
    // браузерная загрузка CSV; у серверной загрузки через агента свой пул и свой предел на сотрудника (server/import-pool.js)
    /^\/api\/import\/[^/]+\.csv$/,
    /^\/api\/reports(\/|$)/,
    /^\/api\/v4\/(?:today|opencrm)\//,
    // события v4 — журнал всей базы (решение контроллера 21)
    /^\/api\/v4\/events(\/|$)/,
  ];
  const SEARCH_THREAD = /^\/api\/search(\/|$)/;
  // внешний запрос MCP: не тяжёлый (внутренний отчёт иначе ждал бы слот, который держит сам), своё ведро
  const MCP_PATH = /^\/api\/mcp\/?$/;
  // вид запроса: 'heavy' — общая очередь и один на клиента; 'search' — поиск в списках (основной поток): общая
  // очередь и свой счётчик; 'search-thread' — /api/search (свой поток): только свой счётчик; null — лёгкий
  const kindOf = req => {
    // /api/mcp с любой строкой запроса (?q=…) — не поиск и не тяжёлый: иначе внешний запрос занимал бы место в общей
    // очереди на весь вызов инструмента, и его же тяжёлые внутренние запросы ждали бы до 503
    if (MCP_PATH.test(req.path)) return null;
    if (HEAVY.some(re => re.test(req.path))) return 'heavy';
    if (SEARCH_THREAD.test(req.path)) return 'search-thread';
    const query = req.originalUrl.split('?')[1] || '';
    return /(?:^|&)(q|query)=[^&]/.test(query) ? 'search' : null;
  };

  // сторож задержки: как сильно опаздывает таймер на 250 мс
  let lag = 0,
    lagUntil = 0;
  if (enabled && !options.noLagTimer) {
    let expected = now() + 250;
    setInterval(() => {
      const t = now();
      lag = Math.max(0, t - expected);
      if (lag > lagLimitMs) lagUntil = t + 2000;
      expected = t + 250;
    }, 250).unref();
  }

  const queue = [],
    perClient = new Map(),
    searchesOf = new Map();
  let running = 0;
  const startNext = () => {
    while (running < heavyConcurrency && queue.length) {
      const item = queue.shift();
      if (item.gone) continue;
      clearTimeout(item.timer);
      running += 1;
      item.started = true;
      item.next();
      // по одному за ход: следующий — после того, как лёгкие запросы получили свой
      if (running < heavyConcurrency && queue.length) setImmediate(startNext);
      break;
    }
  };
  const release = (counts, key) => {
    const left = (counts.get(key) || 1) - 1;
    if (left > 0) counts.set(key, left);
    else counts.delete(key);
  };
  const finish = item => {
    if (item.done) return;
    item.done = true;
    release(item.counts, item.key);
    if (item.started) running -= 1;
    else item.gone = true;
    setImmediate(startNext);
  };

  const tooMany = (res, seconds, status = 429, text) => {
    res.set('Retry-After', String(Math.max(1, seconds)));
    return res.status(status).json({
      error: text || `Слишком много запросов. Повторите через ${Math.max(1, seconds)} с`,
      retry_after: Math.max(1, seconds),
    });
  };

  const middleware = (req, res, next) => {
    if (!enabled || !req.path.startsWith('/api/')) return next();
    const key = clientKey(req);
    // вошедшие считаются по своей сессии или ключу: офис за одним адресом не делит предел на всех;
    // без входа — по адресу, с запасом (так подменой cookie предел не обойти). Внешний запрос MCP
    // работы не делает: её делают внутренние запросы инструмента, они идут в ведро клиента по своим адресам и свои 429
    // пережидают. Поэтому у /api/mcp своё ведро клиента, пошире: оно не кончается раньше основного, и агент получает
    // ответ инструмента, а не 429 транспорта
    const own = !key.startsWith('ip:') && MCP_PATH.test(req.path) ? 'mcp:' + key : null;
    const wait = own
      ? take(own, ipBurst, ipRps)
      : key.startsWith('ip:')
        ? take(key, ipBurst, ipRps)
        : key.startsWith(COMMS_PREFIX)
          ? take(key, commsBurst, commsRps)
          : take(key, burst, rps);
    if (wait) return tooMany(res, wait);
    const kind = kindOf(req);
    if (!kind) return next();
    if (now() < lagUntil) return tooMany(res, 2, 503, 'Сервер занят. Повторите через 2 с');
    const counts = kind === 'heavy' ? perClient : searchesOf;
    const mine = counts.get(key) || 0;
    if (kind === 'heavy' && mine >= heavyPerClient)
      return tooMany(res, 2, 429, 'Тяжёлый запрос уже выполняется. Повторите через 2 с');
    if (kind !== 'heavy' && mine >= searchPerClient)
      return tooMany(res, 2, 429, 'Слишком много поисков разом. Повторите через 2 с');
    counts.set(key, mine + 1);
    if (kind === 'search-thread') {
      let freed = false;
      const free = () => {
        if (freed) return;
        freed = true;
        release(searchesOf, key);
      };
      res.once('finish', free);
      res.once('close', free);
      return next();
    }
    const item = { key, counts, next, started: false, done: false, gone: false };
    res.once('finish', () => finish(item));
    res.once('close', () => finish(item));
    item.timer = setTimeout(() => {
      if (item.started || item.done) return;
      item.gone = true;
      tooMany(res, 2, 503, 'Сервер занят. Повторите через 2 с');
    }, heavyWaitMs);
    item.timer.unref?.();
    queue.push(item);
    // тяжёлый никогда не стартует в момент чтения из сети: сначала очередь, запуск — на следующем ходу, после лёгких
    setImmediate(startNext);
  };
  middleware.stats = () => ({
    running,
    queued: queue.filter(i => !i.gone).length,
    searches: [...searchesOf.values()].reduce((n, v) => n + v, 0),
    lag,
    buckets: buckets.size,
  });
  return middleware;
}
