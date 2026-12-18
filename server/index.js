// Сервер today CRM: приложение Express, защитные заголовки, подключение маршрутов из server/routes, запуск.
// Общие помощники (база, вход, права, проверка данных, история) — server/core.js.
import { registerEmbedRoutes } from './embed.js';
import express, { json as readJsonBody } from 'express';
import { setActor } from './db.js';
import { COMMS_PREFIX, createRateLimit } from './rate-limit.js';
import { registerLoadMetrics } from './load-metrics.js';
import { readFileSync } from 'node:fs';
import { searchThreadHeap, shrinkSearchThread } from './search-thread.js';
import { reportRows } from './report-screen.js';
import { signedIn, undeclaredRoutes } from './access/route-access.js';
import { registerIntegrations } from './integrations.js';
import { ONE_AUTH, keyGateRefusal, manyAuthorization, rateClient } from './access/key-auth.js';
import { db, event, runStageAutomation, root, fail, uploadDir, publicFormRates } from './core.js';
import { dirname, join, resolve } from 'node:path';
import { runIdleTriggers } from './triggers.js';
import { isWriting } from './write-state.js';
import { BUSY_TEXT, createWriteGate } from './write-gate.js';
import { LEAD_PATH, createLeadQueue } from './lead-queue.js';
import { registerTelegramConnector } from './telegram-connector.js';
import { drainSearchMarks, importPool, startPlanPurge } from './import-runtime.js';
import { copyPool } from './copy-runtime.js';
import { createMigrationTables } from './migration/jobs.js';
import { joinWriters, startMigrationRunner } from './migration/runner.js';
import registerAuthRoutes from './routes/auth.js';
import registerSearchRoutes from './routes/search.js';
import registerDealSettingsRoutes from './routes/deal-settings.js';
import registerUsersRoutes from './routes/users.js';
import registerInvitesRoutes from './routes/invites.js';
import registerMeKeysRoutes from './routes/me-keys.js';
import registerRolesRoutes from './routes/roles.js';
import registerCustomFieldsRoutes from './routes/custom-fields.js';
import registerEntitiesBulkRoutes from './routes/entities-bulk.js';
import registerFilesRoutes from './routes/files.js';
import registerPipelinesRoutes from './routes/pipelines.js';
import registerCopyRoutes from './routes/copy.js';
import registerSkinsRoutes from './routes/skins.js';
import registerInboxRoutes from './routes/inbox.js';
import registerContactsRoutes from './routes/contacts.js';
import registerDealsRoutes from './routes/deals.js';
import registerCommsMediaRoutes from './comms/recording.js';
import registerCommsActionRoutes from './comms/actions.js';
import registerCommsLiveRoutes from './comms/live.js';
import registerChatRoutes from './comms/chat.js';
import registerTemplateRoutes from './comms/templates.js';
import registerAutoReplyRoutes from './comms/autoreply-settings.js';
import registerChatListRoutes from './comms/chat-list.js';
import registerMailings from './comms/mailings.js';
import { startMailings } from './comms/mailing-queue.js';
import registerTasksRoutes from './routes/tasks.js';
import registerTaskChecklistRoutes from './routes/task-checklist.js';
import registerImportExportRoutes, { CSV_TOO_BIG } from './routes/import-export.js';
import registerReportsRoutes from './routes/reports.js';
import registerUndoRoutes from './routes/undo.js';
import registerDuplicatesRoutes from './routes/duplicates.js';
import { duplicateErrorText, isDuplicateError } from './duplicate-answer.js';
import registerMaintenanceRoutes from './routes/maintenance.js';
import registerUpdatesRoutes, { startUpdateChecks } from './routes/updates.js';
import registerDonateRoutes from './routes/donate.js';
import registerImportPlansRoutes from './routes/import-plans.js';
import registerMcpRoutes, { mcpBodyError } from './routes/mcp.js';
import registerMigrationRoutes, { amoClient, cancelSkipsGate } from './routes/migration.js';
import { scheduleMaintenance } from './maintenance.js';
import { scheduleCompress } from './png-compress.js';
import { COMMS_BODY_LIMIT, COMMS_BODY_PATH } from './comms/api.js';
// «Переезд из ОМА» (server/migration/runner.js): таблицы заданий и исполнитель; прерванное перезапуском задание
// продолжается. Выгрузки — в <папка базы>/migrations/<номер задания>. Пока поток переезда пишет, ворота записи держит
// он, как и применение загрузки таблиц: writers — оба писателя
createMigrationTables(db);
// клиент ОМА — общий с маршрутами переезда (server/routes/migration.js): в тестах его подменяет setAmoClientFactory
export const migrationRunner = startMigrationRunner({
  db,
  dataDir: dirname(db.name),
  uploadDir,
  importPool,
  clientFactory: amoClient,
});
migrationRunner.onIdle(() => drainSearchMarks());
// копирование воронки и сделок (server/copy-pool.js) — третий писатель с тем же замком
const writers = joinWriters(importPool, migrationRunner, copyPool);
// запросы, которые ворота записи пропускают без ожидания: опрос уже идущего расчёта и выход
const gateBypass = req =>
  // внешний вызов MCP ворота не ждёт: запись проверяется воротами во внутренних запросах инструмента
  (req.method === 'POST' && /^\/api\/mcp\/?$/.test(req.path)) ||
  (req.method === 'POST' && req.path === '/api/logout') ||
  // копия воронки и «Копировать в» (server/routes/copy.js) в базу из основного потока не пишут: встают в очередь
  // замка писателя сами, второе копирование того же сотрудника получает 409 сразу
  (req.method === 'POST' && (/^\/api\/pipelines\/\d+\/copy$/.test(req.path) || req.path === '/api/deals/bulk-copy')) ||
  // отмена переезда, пока исполнитель работает над заданием: ответ сразу, в базу она тогда не пишет
  cancelSkipsGate(req, migrationRunner) ||
  (() => {
    const m = /^\/api\/import\/plans\/(\d+)\/(apply|compute)$/.exec(req.path);
    return !!m && req.method === 'POST' && importPool.isRunning(Number(m[1]), m[2] === 'apply');
  })();
// заявки с формы сайта на время записи уходят в файл (server/lead-queue.js): посетителю успех, перенос в базу позже. До
// постановки те же проверки, что в маршруте формы (routes/inbox.js): активная форма, ловушка бота, предел частоты на адрес
// и форму (тот счётчик, что у маршрута). /api/v1/leads в очередь не идёт: он ждёт ворота и отвечает с id
const leadDivert = (req, res) => {
  if (req.method !== 'POST' || !LEAD_PATH.test(req.originalUrl)) return false;
  const match = /^\/api\/public\/forms\/([^/?]+)/.exec(req.path);
  let token;
  try {
    token = decodeURIComponent(match[1]);
  } catch {
    fail(res, 404, 'Форма не найдена'); // битый %-код: 404, как у несуществующей формы, не 500
    return true;
  }
  const form = db.prepare('SELECT id FROM lead_forms WHERE token=? AND active=1').get(token);
  if (!form) {
    fail(res, 404, 'Форма не найдена');
    return true;
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return false; // не заявка: обычный маршрут решит
  // ловушка бота: молчаливый успех без записи, как в маршруте
  if (req.body.website_hidden) {
    res.status(201).json({ ok: true });
    return true;
  }
  const key = `${req.ip}:${form.id}`,
    now = Date.now(),
    recent = (publicFormRates.get(key) || []).filter(t => now - t < 60000);
  if (recent.length >= 20) {
    fail(res, 429, 'Слишком много отправок. Повторите позже');
    return true;
  }
  if (!leadQueue.enqueue(req)) return false;
  recent.push(now);
  publicFormRates.set(key, recent);
  res.status(201).json({ ok: true, id: null, queued: true });
  return true;
};
// события мостика подключений (server/comms/api.js) ворота не ждут: пока поток пишет, мостик сразу получает 503
// с Retry-After и повторяет сам («Нагрузка и скорость», п. 3) — сотни событий не висят у ворот по 90 с
const commsDivert = (req, res) => {
  if (!COMMS_BODY_PATH.test(req.path)) return false;
  res.set('Retry-After', String(writers.retryAfter()));
  fail(res, 503, BUSY_TEXT);
  return true;
};
const app = express().disable('x-powered-by');
// адреса — с учётом регистра: иначе /API/… доходит до маршрутов /api мимо проверок
// по req.path — ворот ключа, Origin, предела частоты и no-store. Ставится до первого маршрута: роутер Express 5
// берёт настройку при создании
app.set('case sensitive routing', true);
// за обратным прокси (Caddy) настоящий адрес посетителя — в X-Forwarded-For; TRUST_PROXY=1 — доверять одному прокси.
// Без этого лимиты по адресу (формы заявок) считаются общими на всех посетителей.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
// today CRM: строгий CSP из самого приложения (перекрывает мягкий из сниппета Caddy). Только свои скрипты, стили,
// шрифты и запросы; картинки ещё data: и blob: (превью вставленных скриншотов). CSP_MODE=report — режим «только отчёт».
const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const cspHeader = process.env.CSP_MODE === 'report' ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const refuseForeignSite = res => res.status(403).json({ error: 'Запрос с другого сайта отклонён' });
// заголовки защиты на каждый ответ; /api не кэшируется
function setSecurityHeaders(req, res, next) {
  setActor(null);
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
  res.set(cspHeader, csp);
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  // два заголовка Authorization — 400 до всего: Node читает первый, Caddy пропускает по
  // любому, и «Basic …» + «Bearer tcrm_…» прошёл бы правило Caddy с ключом, а сервер увидел бы пароль. Проверка здесь,
  // а не в воротах после предела частоты: ни предел, ни ворота, ни вход не должны читать такой заголовок вовсе;
  // ответ без базы и без состояния, поток таких запросов стоит не дороже 404
  if (req.path.startsWith('/api') && manyAuthorization(req)) return fail(res, 400, ONE_AUTH);
  return next();
}
// откуда пришёл запрос: хост из Origin, а без него из Referer; '' — заголовков нет, null — адрес не разбирается
function sourceHost(req) {
  const address = req.get('origin') || req.get('referer');
  if (!address) return '';
  try {
    return new URL(address).host;
  } catch {
    return null;
  }
}
const FOREIGN_FETCH_SITES = new Set(['cross-site', 'same-site']);
// запись в /api только со своего сайта: хост Origin (или Referer) равен Host, Sec-Fetch-Site не чужой
function requireSameSite(req, res, next) {
  if (!req.path.startsWith('/api/') || SAFE_METHODS.has(req.method)) return next();
  const host = sourceHost(req);
  if (host === null) return res.status(403).json({ error: 'Неверный Origin' });
  if (host && host !== req.get('host')) return refuseForeignSite(res);
  if (FOREIGN_FETCH_SITES.has(req.get('sec-fetch-site'))) return refuseForeignSite(res);
  return next();
}
app.use(setSecurityHeaders);
app.use(requireSameSite);
// предел частоты запросов и очередь тяжёлых (server/rate-limit.js). Корзина запроса с ключом: личный ключ — сотрудник (все его ключи делят ведро и один тяжёлый слот), общий — ключ, выдуманный — адрес.
// Браузер — по сессии, как раньше: две сессии одного сотрудника (два устройства) друг друга не держат
// События мостика по общему ключу (ключ подключения, comms:write) — своё ведро ключа 'comms:<ключ>' (30 разом, 10 в секунду,
// server/rate-limit.js): мостик, заваливший CRM событиями, получает 429 и не делит ведро с сотрудниками
export const rateKeys = {
  clientKey: req => {
    const key = rateClient(db, req);
    return key?.startsWith('k:') && COMMS_BODY_PATH.test(req.path) ? COMMS_PREFIX + key.slice(2) : key;
  },
};
export const rateLimit = createRateLimit(rateKeys);
// замеры нагрузочного теста — до предела частоты, чтобы в время ответа входило ожидание в очереди тяжёлых
registerLoadMetrics(app, {
  enabled: process.env.LOAD_METRICS === '1',
  stats: rateLimit.stats,
  // разбивка памяти: основной поток, поток поиска, снимки отчётов, своя память процесса (Linux: RssAnon)
  memory: async () => {
    const mb = v => (v == null ? null : Math.round(v / 1048576));
    const m = process.memoryUsage(),
      search = await searchThreadHeap().catch(() => null);
    // своя память процесса без страниц файла базы (mmap) — есть только на Linux
    const anon = (() => {
      try {
        return Number(/RssAnon:\s+(\d+)/.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]) * 1024 || null;
      } catch {
        return null;
      }
    })();
    return {
      rss_anon_mb: mb(anon),
      main_heap_total_mb: mb(m.heapTotal),
      main_heap_used_mb: mb(m.heapUsed),
      external_mb: mb(m.external),
      array_buffers_mb: mb(m.arrayBuffers),
      search_heap_total_mb: mb(search?.total_heap_size),
      search_heap_used_mb: mb(search?.used_heap_size),
      report_snapshots: reportRows.stats(),
    };
  },
  shrink: async () => {
    db.pragma('shrink_memory');
    await shrinkSearchThread();
  },
});
app.use(rateLimit);
// своя установка с коннектором Telegram (TODAY_CRM_TELEGRAM_URL): /telegram/ — страница подключения в коннекторе.
// До разбора тела: форму коннектору передаём как есть (server/telegram-connector.js)
registerTelegramConnector(app);
// ворота ключа: запрос к /api с заголовком Bearer проходит дальше только
// с ключом, которому туда можно, — иначе 401 до любого маршрута. /api/v1 и /api/v4 — любой неотозванный ключ (общий
// как раньше), остальные адреса — только живой личный; открытые маршруты (open) ключ не принимают вовсе. Так правило
// Caddy «пропустить запрос с ключом» не открывает форму входа мимо пароля Caddy. Стоит после предела частоты: поток
// выдуманных ключей упирается в предел адреса (rateClient). Слой на всё приложение: проверка объявленности маршрутов
// его не считает. Чей ключ и что ему можно, решают auth (личный) и ворота /api/v1, /api/v4 (общий)
app.use((req, res, next) => {
  if (!req.path.startsWith('/api')) return next();
  const refusal = keyGateRefusal(db, req);
  if (refusal) return fail(res, 401, refusal);
  next();
});
// тело JSON не больше 1 МБ (файлы и скины приходят не в JSON, у них свои пределы), события мостика подключений
// (server/comms/api.js) — не больше 64 КБ. Один слой на всё приложение: путь он выбирает сам
const jsonBody = readJsonBody({ limit: '1mb' });
const commsJsonBody = readJsonBody({ limit: COMMS_BODY_LIMIT });
app.use((req, res, next) => (COMMS_BODY_PATH.test(req.path) ? commsJsonBody : jsonBody)(req, res, next));
// тело /api/mcp не JSON — ответ маршрута MCP (ошибка JSON-RPC после входа по ключу), а не 500
app.use(mcpBodyError);
// ворота записи (server/write-gate.js): пока поток применяет загрузку, запись ждёт до 90 секунд; слой на всё приложение,
// путь проверяет сам; стоит после разбора тела: заявкам с форм и из API нужно тело для очереди (server/lead-queue.js)
export const leadQueue = createLeadQueue({
  file: process.env.LEAD_QUEUE_FILE || resolve(uploadDir, '..', 'lead-queue.jsonl'),
});
app.use(
  createWriteGate(writers, { bypass: gateBypass, divert: (req, res) => commsDivert(req, res) || leadDivert(req, res) }),
);
// маршруты API — в порядке регистрации (порядок важен: проверка доступа к сделке стоит перед её маршрутами)
registerAuthRoutes(app);
registerSearchRoutes(app);
registerDealSettingsRoutes(app);
registerUsersRoutes(app);
registerInvitesRoutes(app);
registerMeKeysRoutes(app);
registerRolesRoutes(app);
registerCustomFieldsRoutes(app);
registerEntitiesBulkRoutes(app);
registerFilesRoutes(app);
registerPipelinesRoutes(app);
// до сделок: /api/deals/bulk-copy иначе поймал бы слой видимости /api/deals/:id
registerCopyRoutes(app);
registerSkinsRoutes(app);
registerInboxRoutes(app);
registerContactsRoutes(app);
registerDuplicatesRoutes(app);
registerDealsRoutes(app);
// запись звонка и вложения сервиса через CRM (адрес у сервиса браузеру не уходит)
registerCommsMediaRoutes(app);
// «Позвонить» и «Написать»: вебхук мостику подключения сразу; файлы сообщения — подписанными ссылками
registerCommsActionRoutes(app);
// ждущий запрос переписки: события из памяти процесса, в покое база не читается (server/comms/live.js)
registerCommsLiveRoutes(app, { signedIn });
// окно чата: разговоры сделки и «прочитано» (после слоя видимости /api/deals/:id)
registerChatRoutes(app);
registerChatListRoutes(app);
registerMailings(app);
registerTemplateRoutes(app);
registerAutoReplyRoutes(app);
registerTasksRoutes(app);
registerTaskChecklistRoutes(app);
registerUndoRoutes(app);
registerImportExportRoutes(app);
registerImportPlansRoutes(app);
registerMaintenanceRoutes(app);
registerMigrationRoutes(app, { runner: migrationRunner, dataDir: dirname(db.name), writers });
registerUpdatesRoutes(app);
registerDonateRoutes(app);
// интеграции: ключи API, открытый API v1 и v4, вебхуки
registerIntegrations(app, db, { event, runStageAutomation });
// MCP в самой CRM: после маршрутов, которые зовут инструменты, — права инструментов берутся из них
registerMcpRoutes(app);
// скрипт MCP для скачивания: один файл из mcp/, без кэша; другие файлы папки не отдаются
app.get('/mcp/today-crm.py', (_req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.type('text/x-python; charset=utf-8').sendFile(resolve(root, 'mcp/today_crm_mcp.py'), { dotfiles: 'allow' });
});
// окно «Отчётов» для промо-сайта — только в демо (server/embed.js), до раздачи файлов
registerEmbedRoutes(app, { csp, cspHeader, file: resolve(root, 'dist/embed-reports.html') });
app.use(express.static(join(root, 'dist')));
registerReportsRoutes(app);
app.get('/{*path}', (req, res) => {
  if (req.path.startsWith('/api/')) return fail(res, 404, 'Маршрут не найден');
  res.sendFile(resolve(root, 'dist/index.html'));
});
// маршрут /api без объявленного права (server/access/route-access.js) — сервер не запускается, и в тестах тоже:
// забытое объявление останавливает запуск, а не открывает маршрут
{
  const missing = undeclaredRoutes(app);
  if (missing.length) throw new Error('Маршруты без права: ' + missing.join(', '));
}
app.use((err, _req, res, _next) => {
  if (['ENOSPC', 'EDQUOT', 'SQLITE_FULL'].includes(err?.code))
    return fail(
      res,
      507,
      process.env.TODAY_CRM_COMPANY_DISK === '1'
        ? 'Не хватает места в хранилище компании. Лимит — 1 ГБ. Освободите место и повторите попытку.'
        : 'Не хватает места на диске сервера.',
    );
  // тело запроса не JSON: 400, а не «Ошибка сервера»
  if (err?.type === 'entity.parse.failed') return fail(res, 400, 'Тело запроса не JSON');
  // тело запроса загрузки больше предела express.json (1 МБ): понятный текст вместо «Ошибка сервера»
  if (err?.type === 'entity.too.large' && _req.path === '/api/me/custom-skin')
    return fail(res, 413, 'Скин с картинками больше 10 МБ');
  // файл CSV с экрана сделок или контактов — человеку; планы загрузки (/api/import/plans) — агенту
  if (err?.type === 'entity.too.large' && /^\/api\/import\/[\w-]+\.csv$/.test(_req.path))
    return fail(res, 413, CSV_TOO_BIG);
  if (err?.type === 'entity.too.large' && _req.path.startsWith('/api/import/'))
    return fail(res, 413, 'Тело запроса больше 1 МБ: пришлите меньше строк (разумно 100–200 за вызов)');
  if (err?.type === 'entity.too.large' && /^\/api\/v1\/messages\/[^/]+\/files$/.test(_req.path))
    return fail(res, 413, 'Файл больше 15 МБ');
  if (err?.type === 'entity.too.large' && COMMS_BODY_PATH.test(_req.path))
    return fail(res, 413, 'Событие больше 64 КБ');
  // остальные маршруты: 413 без записи в журнал ошибок — сервер исправен, запрос слишком велик
  if (err?.type === 'entity.too.large')
    return fail(res, 413, 'Запрос больше 1 МБ: сократите текст или отправьте данные частями');
  // дубль контакта или компании, который база отменила на пути без своей проверки: 409
  if (isDuplicateError(err)) return fail(res, 409, duplicateErrorText(err));
  // база занята потоком загрузки (запись мимо ворот): не 500, а «повторите»
  if (err?.code === 'SQLITE_BUSY' || err?.code === 'SQLITE_BUSY_SNAPSHOT') {
    const after = writers.retryAfter();
    res.set('Retry-After', String(after));
    // «идёт загрузка» — только когда поток записи правда держит базу
    return fail(
      res,
      503,
      isWriting()
        ? `Сейчас идёт загрузка таблицы, повторите запрос через ${after} с`
        : `База занята, повторите запрос через ${after} с`,
    );
  }
  console.error(err);
  fail(res, 500, 'Ошибка сервера');
});
// today CRM: проверка триггеров «без движения» раз в час (первая — через минуту после запуска)
const runIdleNow = (now = new Date()) => {
  if (isWriting()) return 0; // такт после загрузки: поток записи держит базу
  try {
    return runIdleTriggers(db, { event, now });
  } catch (error) {
    console.error('triggers:', error.message);
    return 0;
  }
};
if (process.env.NODE_ENV !== 'test') {
  setTimeout(runIdleNow, 60000).unref?.();
  setInterval(runIdleNow, 3600000).unref?.();
  // самообслуживание: каждую ночь в 03:00 по Москве (server/maintenance.js)
  scheduleMaintenance(db, uploadDir);
  // сжатие PNG в JPEG раз в неделю ночью (server/png-compress.js)
  scheduleCompress(db, uploadDir);
  startUpdateChecks();
  startPlanPurge();
  startMailings();
}
if (process.env.NODE_ENV !== 'test') {
  const port = Number(process.env.PORT) || 3001,
    host = process.env.HOST || '127.0.0.1';
  app.listen(port, host, () => {
    console.log(`today CRM: http://${host}:${port}`);
    // заявки, принятые в очередь во время загрузки, возвращаются в CRM при свободной базе и при старте процесса
    const self = `http://127.0.0.1:${port}`;
    const flush = () => leadQueue.replay(self, { writing: () => writers.writing() });
    writers.onIdle(() => setTimeout(flush, 500).unref());
    setInterval(() => leadQueue.pending() && flush(), 30_000).unref(); // 429 и 5xx при возврате: повтор раз в 30 с
    flush();
  });
}
export { app, db, runIdleNow };
