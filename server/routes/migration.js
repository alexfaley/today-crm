// Маршруты «Переезда из другой CRM» (права, журнал, экран).
// Все — need('settings.maintenance'), затем mayMigrate (server/access/policy.js): только владелец CRM и только из
// браузера, по ключу API и через MCP закрыты (403 MIGRATE_DENIED).
//
//   GET  /api/migration                      короткое задание (slimJob) или null: живое, иначе остановленная выгрузка
//                                            (failed_export) за 24 часа, иначе последнее законченное. Опрос раз в 3 с
//   GET  /api/migration/report               { id, status, accountUrl, accountName, error, finishedAt, report } —
//                                            report_json последнего законченного задания (done, failed, cancelled)
//   GET  /api/migration/plan                 план показанного задания целиком (со списком склеек), 404 — плана нет
//   GET  /api/migration/pipelines/:id/count  { id, count } — число сделок воронки ОМА (countLeads) в connected, planned,
//                                            failed_export: один клиент на задание, один счёт за раз, итог 10 минут
//   POST /api/migration/csv      тело — файл выгрузки сделок ОМА (CSV) как есть, имя — в X-File-Name
//                                            (encodeURIComponent). Файл больше CSV_MAX_BYTES (20 МБ) — 413 сразу по
//                                            Content-Length или по ходу приёма; разбор в потоке переезда
//                                            (runner.readCsv); понятная ошибка разбора — 400 её текстом. Задание
//                                            connected с обзором из файла, адрес «amo-csv:<имя файла>», без токена,
//                                            файл — в папке задания (стирается с ней), 201
//   POST /api/migration/connect  { url, token } или { source: "bitrix24", webhook }   проверка адреса и токена (fetchOverview) → задание connected, 201.
//                                            Токен — видимые символы ASCII (isTokenText), иначе 400 сразу, без ОМА.
//                                            Вызовы ОМА из маршрутов: запрос до 15 с, весь вызов до 45 с, затем 502
//                                            «ОМА не отвечает»; запись после ожидания ОМА при занятой базе — 503
//   PUT  /api/migration/settings { pipelines, loose, files, users }
//   POST /api/migration/plan                 выгрузка и план (startExport) из connected или planned, 202
//   POST /api/migration/start                перенос (startLoad) только из planned, при свободном месте и без занятых
//                                            имён, заданных вручную (nameConflicts с explicit), 202; токен стирается
//   POST /api/migration/token    { token }   новый токен только из paused_auth: сначала проверка в ОМА, затем setToken
//   POST /api/migration/cancel               отмена живого задания или failed_export. Не ждёт ворота записи, пока
//                                            исполнитель работает над заданием (cancelSkipsGate): тогда runner.cancel
//                                            в базу не пишет, а строка журнала ждёт конца транзакции
//   POST /api/migration/retry                повтор выгрузки только из failed_export, 202
//   POST /api/migration/seen                 законченные задания отмечены просмотренными (уведомление гаснет)
//
// Настройки (settings_json; их читают runner.js, plan.js и load-people.js):
//   pipelines: [{ id, archive?, targetName? }] — воронки ОМА из обзора, порядок массива — порядок переноса; name
//              сервер берёт из обзора; targetName — имя воронки в CRM (1–100 символов), нет — план подставит
//              «<имя> (ОМА)» при совпадении названий;
//   loose:     true — перенести и контакты с компаниями без сделок;
//   files:     'open' (по умолчанию) | 'all' | 'none';
//   users:     { <id сотрудника ОМА>: { mode: 'me' } | { mode: 'user', userId } | { mode: 'create', roleId? } } —
//              форма load-people.js: 'me' — владелец, запустивший переезд; 'user' — сотрудник CRM; 'create' —
//              учётка с именем и почтой из ОМА (почта обязательна), роль roleId или встроенная роль менеджера.
//              Сотрудник ОМА без выбора — ответственным ставится владелец (план показывает его в unmappedUsers).
//              'user' — только включённый сотрудник, не гость (mayAssignOwner); 'create' — почты нет ни у кого в CRM,
//              роль не владельца. Проверка повторяется перед планом, повтором выгрузки и переносом (409).
// Настройки меняются в connected, planned и failed_export; правка в planned делает план устаревшим: задание
// возвращается в connected, план строится заново.
//
// Журнал действий: строка на connect, plan, start, cancel, retry, token и итог каждой работы исполнителя
// (onFinish) — access_activity, как заведённые переездом учётки в load-people.js: запись о владельце, автор —
// владелец. В строке адрес аккаунта, воронки и числа. Токена нет ни в ответах, ни в журнале, ни в текстах ошибок.
// Строка, отложенная до конца транзакции воронки, живёт в памяти: перезапуск в это время её теряет.
import { createSourceClient, isBitrix, sourceName, webhookOrigin, WEBHOOK_HINT } from '../migration/bitrix-client.js';
import { bitrixCount, bitrixOverview } from '../migration/bitrix-export.js';
import { migrationFetch, ProxyError } from '../migration/egress.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { finished } from 'node:stream/promises';
import { CSV_ACCOUNT_PREFIX, CSV_MAX_BYTES, CSV_TOO_BIG, csvFile, isAmoCsv } from '../migration/amo-csv.js';
import { accessEvent, db, fail } from '../core.js';
import { need } from '../access/route-access.js';
import { MIGRATE_DENIED, mayAssignOwner, mayMigrate, roleAssignError } from '../access/policy.js';
import { isWriting } from '../write-state.js';
import { AmoAuthError, AmoError, BadAccountUrl, isTokenText, normalizeAccountUrl } from '../migration/amo-client.js';
import { countLeads, fetchOverview } from '../migration/amo-export.js';
import {
  MigrationBusyError,
  activeJob,
  createJob,
  getJob,
  jobDir,
  jobToken,
  removeJobDir,
  setStatus,
  updateJob,
} from '../migration/jobs.js';

// Фабрика обоих источников, имя amoClient оставлено для совместимости. Одна на маршруты и исполнителя (server/index.js). Подмена — только в тестах
let factory = createSourceClient;
export const amoClient = options => factory(options);
export function setAmoClientFactory(fn) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Подмена клиента ОМА — только в тестах');
  factory = fn;
}

const ERROR_CHARS = 300;
const TARGET_NAME_MAX = 100;
const FILES = ['open', 'all', 'none'];
const FILES_TEXT = { open: 'только открытых сделок', all: 'все', none: 'без файлов' };
const FINISHED = ['done', 'failed', 'cancelled'];
const SETTINGS_STATUSES = ['connected', 'planned', 'failed_export'];

const AUTH_DENIED = 'ОМА не принимает токен';
const AMO_DOWN = 'ОМА ответила ошибкой. Проверьте адрес аккаунта и повторите';
const AMO_SILENT = 'ОМА не отвечает. Проверьте адрес аккаунта и повторите позже';
const COUNT_TTL_MS = 10 * 60_000;
// переводы строк и служебные символы (коды 0–31 и 127)
const hasControl = text => [...text].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const SERVER_ERROR = 'Ошибка сервера';
const NEED_TOKEN = 'Вставьте токен ОМА';
const BAD_TOKEN =
  'В токене есть лишние символы: пробелы, кириллица или знаки вне латиницы. Скопируйте токен заново целиком';
const BUSY_TEXT = 'Переезд уже идёт: дождитесь конца или отмените его';
const STOPPED_TEXT = 'Есть остановленная выгрузка: повторите её или отмените';

const parse = text => {
  try {
    return JSON.parse(text || '{}') ?? {};
  } catch {
    return {};
  }
};
const short = text => (text ? String(text).slice(0, ERROR_CHARS) : '');
// токен из запроса → { token } или { error }: пустой — «вставьте», с лишними символами (вставка с пробелом внутри,
// кириллицей, переводом строки) — свой текст сразу, без шести попыток к ОМА
function tokenOf(raw) {
  const clean = typeof raw === 'string' ? raw.trim() : '';
  if (!clean) return { error: NEED_TOKEN };
  if (!isTokenText(clean)) return { error: BAD_TOKEN };
  return { token: clean };
}
const pick = (obj, keys) =>
  obj && typeof obj === 'object'
    ? Object.fromEntries(keys.filter(k => obj[k] !== undefined).map(k => [k, obj[k]]))
    : null;
const sizeText = bytes => {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1).replace('.', ',')} ГБ`;
  return `${Math.ceil(n / 1024 ** 2)} МБ`;
};

// ── какое задание видно ──
const idOf = sql => db.prepare(sql).pluck().get();
const recentFailedExport = () =>
  idOf(
    "SELECT id FROM migration_jobs WHERE status='failed_export' AND updated_at > datetime('now','-24 hours') ORDER BY id DESC LIMIT 1",
  );
const lastFinished = () =>
  idOf(
    `SELECT id FROM migration_jobs WHERE status IN (${FINISHED.map(s => `'${s}'`).join(',')}) ORDER BY id DESC LIMIT 1`,
  );
// живое, иначе остановленная выгрузка за 24 часа, иначе последнее законченное
function shownJob() {
  const live = activeJob(db);
  if (live) return live;
  const id = recentFailedExport() ?? lastFinished();
  return id ? getJob(db, id) : null;
}
// задание, которое мешает новому подключению: живое или остановленная выгрузка
const blockingJob = () => activeJob(db) ?? (recentFailedExport() ? getJob(db, recentFailedExport()) : null);

// ── короткий ответ для опроса: без progress_json и report_json, склейки — числом ──
const STEP_KEYS = [
  'state',
  'step',
  'done',
  'total',
  'files',
  'crmName',
  'pipelineId',
  'dealsReused',
  'filesFailedCount',
];
const SUMMARY_KEYS = ['leads', 'contacts', 'companies', 'tasks', 'events', 'files', 'files_failed', 'files_retry'];
function slimEntry(entry) {
  if (!entry || typeof entry !== 'object') return { state: 'wait' };
  const out = pick(entry, STEP_KEYS);
  if (entry.counts && typeof entry.counts === 'object') out.counts = entry.counts;
  if (entry.summary) out.exported = pick(entry.summary, SUMMARY_KEYS);
  if (entry.error) out.error = short(entry.error);
  if (entry.verify) out.verifyOk = (entry.verify.rows ?? []).every(row => row.ok);
  return out;
}
function slimPlan(plan) {
  if (!plan || typeof plan !== 'object') return null;
  return {
    counts: plan.counts ?? {},
    mergeCount: Array.isArray(plan.merges) ? plan.merges.length : 0,
    nameConflicts: plan.nameConflicts ?? [],
    unmappedUsers: plan.unmappedUsers ?? [],
    diskNeeded: plan.diskNeeded ?? 0,
    diskFree: plan.diskFree ?? 0,
  };
}
// источник задания для экрана: ОМА по токену — без поля source
const sourceOf = job =>
  isBitrix(job.account_url) ? { source: 'bitrix24' } : isAmoCsv(job.account_url) ? { source: 'amo_csv' } : {};
export function slimJob(job) {
  if (!job) return null;
  const settings = parse(job.settings_json);
  const progress = parse(job.progress_json);
  const report = parse(job.report_json);
  const pipelines = (Array.isArray(settings.pipelines) ? settings.pipelines : []).map(p => ({
    id: p.id,
    name: p.name ?? '',
    archive: p.archive === true,
    targetName: p.targetName ?? null,
    ...slimEntry(progress.pipelines?.[String(p.id)]),
  }));
  return {
    id: job.id,
    status: job.status,
    ...sourceOf(job),
    accountUrl: job.account_url,
    accountName: job.account_name,
    error: short(job.error),
    phase: progress.phase ?? null,
    // обзор (сотрудники и воронки ОМА) нужен экрану только до переноса: опрос во время работы его не таскает
    overview: SETTINGS_STATUSES.includes(job.status) ? (progress.overview ?? null) : null,
    settings: {
      pipelines: (settings.pipelines ?? []).map(p => pick(p, ['id', 'name', 'archive', 'targetName'])),
      loose: settings.loose === true,
      files: FILES.includes(settings.files) ? settings.files : 'open',
      users: settings.users ?? {},
    },
    pipelines,
    loose: settings.loose ? slimEntry(progress.loose) : null,
    plan: slimPlan(progress.plan),
    totals: report.totals ?? null,
    hasReport: Object.keys(report).length > 0,
    createdAt: job.created_at,
    exportedAt: job.exported_at,
    finishedAt: job.finished_at,
    seenAt: job.seen_at,
    updatedAt: job.updated_at,
  };
}

// ── журнал действий ──
// пока поток записи держит базу, строка ждёт конца его транзакции: основной поток в базу не пишет. Очередь держит
// порядок: строка отмены, отложенная до конца транзакции, ложится раньше строки итога этой отмены
const pending = [];
let flushTimer = null;
function flush() {
  flushTimer = null;
  if (isWriting()) {
    flushTimer = setTimeout(flush, 250);
    return;
  }
  while (pending.length) {
    try {
      pending.shift()();
    } catch (error) {
      console.error(`переезд: строка журнала не записана: ${error.message}`);
    }
  }
}
function whenIdle(write) {
  pending.push(write);
  if (!flushTimer) flush();
}
function journal(job, text) {
  whenIdle(() => {
    const owner = job.owner_id ? db.prepare('SELECT id,name FROM users WHERE id=?').get(job.owner_id) : null;
    let line = `${owner?.name ?? 'Владелец'}: переезд из ${sourceName(job.account_url)} (${job.account_url}): ${text}`;
    const token = jobToken(db, job.id);
    if (token) line = line.split(token).join('***');
    accessEvent('user', owner?.id ?? 0, owner?.name ?? '', owner?.id ?? null, line.slice(0, 2000), null);
  });
}
const settingsOf = job => parse(getJob(db, job.id)?.settings_json ?? job.settings_json);
const pipelinesText = job => {
  const list = settingsOf(job).pipelines ?? [];
  const names = list.map(p => (p.targetName ? `${p.name} → «${p.targetName}»` : p.name || `#${p.id}`));
  return names.length ? `Воронки: ${names.join(', ')}` : 'Воронок нет';
};
const planText = plan =>
  plan
    ? `сделок ${plan.counts?.deals ?? 0}, контактов ${plan.counts?.contacts ?? 0}, компаний ${plan.counts?.companies ?? 0}, файлов ${plan.counts?.files ?? 0}, склеится дублей ${Array.isArray(plan.merges) ? plan.merges.length : 0}`
    : 'плана нет';
const totalsText = totals =>
  totals
    ? `перенесено сделок ${totals.deals ?? 0}, контактов ${totals.contacts ?? 0}, компаний ${totals.companies ?? 0}, склеено дублей ${totals.merged ?? 0}, воронок с ошибкой ${totals.failed ?? 0}, не скачалось файлов ${totals.filesFailed ?? 0}`
    : 'итога нет';
function resultText(job) {
  const progress = parse(job.progress_json);
  const report = parse(job.report_json);
  switch (job.status) {
    case 'planned':
      return `план готов: ${planText(progress.plan)}. ${pipelinesText(job)}`;
    case 'done':
      return `перенос закончен: ${totalsText(report.totals)}. ${pipelinesText(job)}`;
    case 'cancelled':
      return `переезд отменён${report.totals ? `: ${totalsText(report.totals)}` : ''}. ${pipelinesText(job)}`;
    case 'paused_auth':
      return `выгрузка на паузе: ${isBitrix(job.account_url) ? 'Битрикс24 не принял вебхук' : 'ОМА не приняла токен'}. ${pipelinesText(job)}`;
    default:
      return `переезд остановлен (${job.status}): ${short(job.error)}. ${pipelinesText(job)}`;
  }
}

// ── ошибки ОМА ──
const isAuth = error => error instanceof AmoAuthError || error?.name === 'AmoAuthError';
const isAmo = error => error instanceof AmoError || error?.name === 'AmoError';
const isBadUrl = error => error instanceof BadAccountUrl || error?.name === 'BadAccountUrl';
function amoFail(res, error, what, bitrix = false) {
  if (error instanceof ProxyError) return fail(res, 502, error.message);
  if (bitrix) {
    if (isBadUrl(error)) return fail(res, 400, WEBHOOK_HINT);
    if (isAuth(error)) return fail(res, 401, 'Битрикс24 не принимает вебхук. Проверьте адрес и права доступа');
    return fail(res, 502, 'Битрикс24 не ответил или отклонил запрос. Проверьте права вебхука и повторите');
  }
  if (isBadUrl(error)) return fail(res, 400, new BadAccountUrl().message);
  if (isAuth(error)) return fail(res, 401, AUTH_DENIED);
  if (error?.name === 'AmoDeadline' || (isAmo(error) && error.transient)) return fail(res, 502, AMO_SILENT);
  if (isAmo(error)) return fail(res, 502, error.status ? `${AMO_DOWN} (ответ ${error.status})` : AMO_DOWN);
  // прочее — без подробностей: текст ошибки мог бы нести что угодно
  console.error(`переезд: ${what}: ${error?.name ?? 'ошибка'}`);
  return fail(res, 500, SERVER_ERROR);
}

// ── свой срок у вызовов ОМА из маршрутов (подключение, проверка токена, число сделок) ──
// запрос — не дольше MIGRATION_ROUTE_REQUEST_MS (15 с), весь вызов маршрута — не дольше MIGRATION_ROUTE_TOTAL_MS (45 с),
// затем 502 AMO_SILENT. Долгая выгрузка исполнителя живёт со своими сроками (runner.js)
const envMs = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};
const requestMs = () => envMs('MIGRATION_ROUTE_REQUEST_MS', 15_000);
const totalMs = () => envMs('MIGRATION_ROUTE_TOTAL_MS', 45_000);
class AmoDeadline extends Error {
  constructor() {
    super('срок вызова ОМА вышел');
    this.name = 'AmoDeadline';
  }
}
// fetch и паузы клиента с сигналом: signalOf() — сигнал идущего вызова (или null)
const deadlineFetch =
  signalOf =>
  (url, init = {}) => {
    const signals = [init.signal, signalOf()].filter(Boolean);
    return migrationFetch(url, { ...init, signal: signals.length ? AbortSignal.any(signals) : undefined });
  };
const deadlineSleep = signalOf => ms =>
  new Promise((resolve, reject) => {
    const signal = signalOf();
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
// вызов ОМА со сроком: run(signal); срок вышел — сигнал обрывает запросы, вызов отклоняется AmoDeadline сразу
async function withDeadline(run) {
  const ctrl = new AbortController();
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new AmoDeadline();
      ctrl.abort(error);
      reject(error);
    }, totalMs());
  });
  try {
    return await Promise.race([run(ctrl.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
// разовый клиент вызова маршрута (подключение, проверка токена)
const clientFor = (accountUrl, token, signal) =>
  amoClient({
    baseUrl: accountUrl,
    token,
    timeoutMs: requestMs(),
    fetchImpl: deadlineFetch(() => signal),
    sleep: deadlineSleep(() => signal),
    signal,
  });

// ── число сделок воронки: один клиент на задание (общий предел 7 запросов в секунду), один счёт за раз, итог в памяти
// на 10 минут; второй запрос той же воронки ждёт идущий счёт и получает его итог ──
let counting = null; // { jobId, token, client, signal, chain, cache: Map, inflight: Map }
function countState(job, token) {
  if (counting?.jobId === job.id && counting.token === token) return counting;
  const state = { jobId: job.id, token, signal: null, chain: Promise.resolve(), cache: new Map(), inflight: new Map() };
  state.client = amoClient({
    baseUrl: job.account_url,
    token,
    timeoutMs: requestMs(),
    fetchImpl: deadlineFetch(() => state.signal),
    sleep: deadlineSleep(() => state.signal),
  });
  counting = state;
  return state;
}
const forgetCounts = jobId => {
  if (counting?.jobId === jobId) counting = null;
};
// чей токен держит кэш счёта сделок (номер задания или null): только для тестов
export const countCacheJob = () => counting?.jobId ?? null;
function countPipeline(job, token, pipelineId) {
  const state = countState(job, token);
  const hit = state.cache.get(pipelineId);
  if (hit && Date.now() - hit.at < COUNT_TTL_MS) return Promise.resolve(hit.count);
  if (state.inflight.has(pipelineId)) return state.inflight.get(pipelineId);
  const promise = state.chain
    .then(() =>
      withDeadline(async signal => {
        state.signal = signal;
        try {
          return isBitrix(job.account_url)
            ? await bitrixCount(state.client, pipelineId)
            : await countLeads(state.client, pipelineId);
        } finally {
          if (state.signal === signal) state.signal = null;
        }
      }),
    )
    .then(count => {
      state.cache.set(pipelineId, { count, at: Date.now() });
      return count;
    })
    .finally(() => state.inflight.delete(pipelineId));
  state.chain = promise.catch(() => {});
  state.inflight.set(pipelineId, promise);
  return promise;
}

// ── проверка настроек ──
const isId = v => Number.isSafeInteger(v) && v > 0;
// сотрудник ОМА → кем он станет в CRM. Те же проверки при сохранении настроек, перед планом и перед переносом:
// сотрудники и роли могли измениться. → { choice } или { error }
function checkUser(req, srcId, choice, amo, source) {
  if (!amo) return { error: `Сотрудника ${source} #${String(srcId).slice(0, 20)} нет в аккаунте` };
  const mode = choice?.mode;
  if (mode === 'me') return { choice: { mode: 'me' } };
  if (mode === 'user') {
    const userId = Number(choice.userId);
    const user = isId(userId) ? db.prepare('SELECT name FROM users WHERE id=?').get(userId) : null;
    if (!user) return { error: `Сотрудника CRM #${String(choice.userId).slice(0, 20)} нет` };
    // ответственным сделок ставится только включённый сотрудник, не гость (как везде в CRM)
    if (!mayAssignOwner(req, userId))
      return { error: `Сотрудник CRM «${user.name}» отключён или гость: выберите другого` };
    return { choice: { mode: 'user', userId } };
  }
  if (mode === 'create') {
    const email = String(amo.email ?? '')
      .trim()
      .toLowerCase();
    if (!email.includes('@'))
      return { error: `У сотрудника ${source} «${amo.name}» нет почты: учётку не завести, выберите сотрудника CRM` };
    const found = db.prepare('SELECT name FROM users WHERE lower(email)=?').get(email);
    if (found)
      return {
        error: `Почта сотрудника ${source} «${amo.name}» уже есть в CRM у «${found.name}»: выберите этого человека в «Сотрудник CRM»`,
      };
    const out = { mode: 'create' };
    if (choice.roleId !== undefined && choice.roleId !== null) {
      const roleId = Number(choice.roleId);
      const role = isId(roleId) ? db.prepare('SELECT * FROM roles WHERE id=?').get(roleId) : null;
      if (!role) return { error: `Роли #${String(choice.roleId).slice(0, 20)} нет` };
      if (role.kind === 'owner') return { error: 'Владельца заводите в «Пользователях»' };
      const roleError = roleAssignError(role);
      if (roleError) return { error: `Роль «${role.name}»: ${roleError}` };
      out.roleId = roleId;
    }
    return { choice: out };
  }
  return { error: `Выберите, кем станет сотрудник ${source} «${amo.name}»` };
}
const amoUsersOf = overview => new Map((overview?.users ?? []).map(u => [String(u.id), u]));
// сохранённые настройки задания: первая ошибка по сотрудникам или null
function usersProblem(req, job) {
  const source = sourceName(job.account_url);
  const amoUsers = amoUsersOf(parse(job.progress_json).overview);
  for (const [srcId, choice] of Object.entries(parse(job.settings_json).users ?? {})) {
    const checked = checkUser(req, srcId, choice, amoUsers.get(srcId), source);
    if (checked.error) return checked.error;
  }
  return null;
}

function checkSettings(req, body, overview) {
  const source = overview?.source === 'bitrix24' ? 'Битрикс24' : 'ОМА';
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Пришлите настройки переезда' };
  const loose = body.loose === true;
  const files = body.files === undefined ? 'open' : body.files;
  if (!FILES.includes(files)) return { error: 'Файлы: open, all или none' };
  if (!Array.isArray(body.pipelines)) return { error: 'Воронки — списком' };
  if (!body.pipelines.length && (!loose || overview?.source === 'amo_csv'))
    return { error: 'Выберите хотя бы одну воронку' };
  if (body.pipelines.length > 1000) return { error: 'Слишком много воронок' };
  const known = new Map((overview?.pipelines ?? []).map(p => [Number(p.id), p]));
  const seen = new Set();
  const names = new Set();
  const pipelines = [];
  for (const p of body.pipelines) {
    const id = Number(p?.id);
    if (!isId(id) || !known.has(id)) return { error: `Воронки #${String(p?.id).slice(0, 20)} нет в ${source}` };
    if (seen.has(id)) return { error: `Воронка «${known.get(id).name}» выбрана дважды` };
    seen.add(id);
    const out = { id, name: String(known.get(id).name ?? ''), archive: p.archive === true };
    if (p.targetName !== undefined && p.targetName !== null) {
      const name = typeof p.targetName === 'string' ? p.targetName.trim() : '';
      if (!name || name.length > TARGET_NAME_MAX)
        return { error: `Имя воронки в CRM — от 1 до ${TARGET_NAME_MAX} символов` };
      if (hasControl(name))
        return { error: `Имя воронки «${known.get(id).name}» в CRM: без переводов строк и служебных символов` };
      if (names.has(name.toLowerCase())) return { error: `Имя «${name}» дано двум воронкам` };
      names.add(name.toLowerCase());
      out.targetName = name;
    }
    pipelines.push(out);
  }
  const users = {};
  const rawUsers = body.users ?? {};
  if (!rawUsers || typeof rawUsers !== 'object' || Array.isArray(rawUsers)) return { error: 'Сотрудники — объектом' };
  const amoUsers = amoUsersOf(overview);
  for (const [srcId, choice] of Object.entries(rawUsers)) {
    const checked = checkUser(req, srcId, choice, amoUsers.get(srcId), source);
    if (checked.error) return checked;
    users[srcId] = checked.choice;
  }
  // у файла выгрузки нет ни контактов без сделок, ни файлов: выбор экрана здесь ничего не значит
  if (overview?.source === 'amo_csv') return { settings: { pipelines, loose: false, files: 'none', users } };
  return { settings: { pipelines, loose, files, users } };
}

// свободное место там, куда пишет перенос; не прочиталось — то, что посчитал план
function freeNow(dataDir, fallback) {
  try {
    const st = fs.statfsSync(dataDir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return fallback;
  }
}

// ── файл выгрузки ОМА ──
// имя файла из X-File-Name (encodeURIComponent): последняя часть пути, без служебных символов, до 200 знаков; иначе null
function csvName(raw) {
  let name;
  try {
    name = decodeURIComponent(String(raw || ''));
  } catch {
    return null;
  }
  name = [...(name.split(/[\\/]/).pop() ?? '')]
    .filter(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127)
    .join('')
    .trim();
  return name && name.length <= 200 ? name : null;
}
class TooBig extends Error {}
const DISK_CODES = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EIO']);
const NO_DISK = 'Не хватает места на диске сервера или нет доступа к папке данных: файл не сохранён';
// тело запроса потоком в файл (права 600), не больше limit байт: в памяти — только текущий кусок. Больше — TooBig, в файл
// дальше не пишется (остаток тела вызывающий дочитывает вхолостую: req.resume()). → число байт
async function receiveFile(req, file, limit) {
  const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
  let failure = null;
  out.on('error', error => {
    failure ??= error;
  });
  const drained = () =>
    new Promise(resolve => {
      const done = () => {
        out.off('drain', done);
        out.off('error', done);
        resolve();
      };
      out.on('drain', done);
      out.on('error', done);
    });
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) throw new TooBig();
      if (failure) throw failure;
      if (!out.write(chunk)) await drained();
    }
  } finally {
    out.end();
    await finished(out).catch(error => {
      failure ??= error;
    });
  }
  if (failure) throw failure;
  return size;
}

/** Ворота записи пропускают отмену, пока исполнитель работает над живым заданием: runner.cancel тогда не пишет. */
export function cancelSkipsGate(req, runner) {
  if (req.method !== 'POST' || req.path !== '/api/migration/cancel') return false;
  const job = activeJob(db);
  return !!job && runner.isRunning(job.id);
}

export default function registerMigrationRoutes(app, { runner, dataDir, writers = runner }) {
  const owner = (req, res, next) => (mayMigrate(req) ? next() : fail(res, 403, MIGRATE_DENIED));
  const guard = [need('settings.maintenance'), owner];
  // запись после ожидания ОМА: ворота запрос уже пропустили, а поток записи мог занять базу — 503 «повторите», как
  // у общего обработчика SQLITE_BUSY (server/index.js), без ожидания блокировки в основном потоке
  const busy = res => {
    if (!isWriting()) return false;
    const after = writers.retryAfter?.() ?? 5;
    res.set('Retry-After', String(after));
    fail(res, 503, `База занята переносом или загрузкой таблицы, повторите запрос через ${after} с`);
    return true;
  };

  runner.onFinish((id, status) => {
    const job = getJob(db, id);
    if (job && status) journal(job, resultText(job));
    if (job && !SETTINGS_STATUSES.includes(job.status)) forgetCounts(id);
  });
  // уборка по сроку отменила задание: токен из кэша счёта сделок тоже забывается
  runner.onPurge?.(id => forgetCounts(id));

  app.get('/api/migration', ...guard, (_req, res) => res.json(slimJob(shownJob())));

  app.get('/api/migration/report', ...guard, (_req, res) => {
    const id = lastFinished();
    const job = id ? getJob(db, id) : null;
    if (!job) return fail(res, 404, 'Отчёта нет');
    res.json({
      id: job.id,
      status: job.status,
      ...sourceOf(job),
      accountUrl: job.account_url,
      accountName: job.account_name,
      error: short(job.error),
      finishedAt: job.finished_at,
      report: parse(job.report_json),
    });
  });

  app.get('/api/migration/plan', ...guard, (_req, res) => {
    const job = shownJob();
    const plan = job ? parse(job.progress_json).plan : null;
    if (!plan) return fail(res, 404, 'Плана нет');
    res.json(plan);
  });

  app.get('/api/migration/pipelines/:id/count', ...guard, async (req, res) => {
    // только до выгрузки и переноса: тогда к ОМА ходит один этот клиент
    const job = blockingJob();
    // файл выгрузки: число сделок уже посчитано при разборе, в ОМА ходить не нужно
    if (job && isAmoCsv(job.account_url) && SETTINGS_STATUSES.includes(job.status)) {
      const id = Number(req.params.id);
      const found = (parse(job.progress_json).overview?.pipelines ?? []).find(p => Number(p.id) === id);
      if (!isId(id) || !found) return fail(res, 404, 'Воронки нет в файле');
      return res.json({ id, count: Number(found.deals) || 0 });
    }
    const token = job && SETTINGS_STATUSES.includes(job.status) ? jobToken(db, job.id) : null;
    if (!token) return fail(res, 409, 'Число сделок считается после подключения и до выгрузки');
    const id = Number(req.params.id);
    const known = (parse(job.progress_json).overview?.pipelines ?? []).some(p => Number(p.id) === id);
    if (!isId(id) || !known) return fail(res, 404, 'Воронки нет в ' + sourceName(job.account_url));
    try {
      res.json({ id, count: await countPipeline(job, token, id) });
    } catch (error) {
      amoFail(res, error, 'число сделок', isBitrix(job.account_url));
    }
  });

  app.post('/api/migration/connect', ...guard, async (req, res) => {
    const { url, token, source = 'amo', webhook } = req.body ?? {};
    if (!['amo', 'bitrix24'].includes(source)) return fail(res, 400, 'Неизвестный источник переезда');
    const bitrix = source === 'bitrix24';
    const secret = bitrix ? (webhook ?? token ?? url) : token;
    let accountUrl;
    try {
      accountUrl = bitrix ? webhookOrigin(typeof secret === 'string' ? secret.trim() : '') : normalizeAccountUrl(url);
    } catch {
      return fail(res, 400, bitrix ? WEBHOOK_HINT : new BadAccountUrl().message);
    }
    const checked = tokenOf(secret);
    if (checked.error) return fail(res, 400, checked.error);
    const blocking = blockingJob();
    if (blocking) return fail(res, 409, blocking.status === 'failed_export' ? STOPPED_TEXT : BUSY_TEXT);
    const clean = checked.token;
    let overview;
    try {
      overview = await withDeadline(signal =>
        (bitrix ? bitrixOverview : fetchOverview)(clientFor(accountUrl, clean, signal)),
      );
    } catch (error) {
      return amoFail(res, error, 'подключение', bitrix);
    }
    if (busy(res)) return;
    let id;
    try {
      if (recentFailedExport()) return fail(res, 409, STOPPED_TEXT);
      id = createJob(db, { ownerId: req.user.id, accountUrl, accountName: overview.account.name, token: clean });
      updateJob(db, id, { progress_json: { overview } });
    } catch (error) {
      if (error instanceof MigrationBusyError) return fail(res, 409, BUSY_TEXT);
      return amoFail(res, error, 'задание');
    }
    const job = getJob(db, id);
    journal(
      job,
      `подключён аккаунт «${overview.account.name}»: воронок ${overview.pipelines.length}, сотрудников ${overview.users.length}`,
    );
    res.status(201).json(slimJob(job));
  });

  app.post('/api/migration/csv', ...guard, async (req, res) => {
    // ответ до конца тела: непрочитанный остаток Node дочитывает вхолостую сам (не на диск и не в память), соединение
    // не рвётся — браузер получает текст ошибки, а не обрыв связи посреди отправки
    const tooBig = () => fail(res, 413, CSV_TOO_BIG);
    const name = csvName(req.get('x-file-name'));
    if (!name) return fail(res, 400, 'Выберите файл выгрузки сделок ОМА (CSV)');
    if (Number(req.get('content-length')) > CSV_MAX_BYTES) return tooBig();
    const blocking = blockingJob();
    if (blocking) return fail(res, 409, blocking.status === 'failed_export' ? STOPPED_TEXT : BUSY_TEXT);
    // файл до задания — во временном файле рядом с папками заданий; после задания — в его папке, стирается с ней
    const root = path.join(path.resolve(dataDir), 'migrations');
    const tmp = path.join(root, `upload-${randomBytes(12).toString('hex')}.csv`);
    let job;
    try {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      let size;
      try {
        size = await receiveFile(req, tmp, CSV_MAX_BYTES);
      } catch (error) {
        // начатое тело Node сам не дочитывает: остаток — вхолостую, иначе соединение повиснет
        req.resume();
        if (error instanceof TooBig) return tooBig();
        if (DISK_CODES.has(error?.code)) return fail(res, 507, NO_DISK);
        return fail(res, 400, 'Файл не загрузился: связь оборвалась. Загрузите его ещё раз');
      }
      if (!size) return fail(res, 400, 'Файл пустой');
      const read = await runner.readCsv(tmp, name);
      if (!read.overview) {
        if (read.human) return fail(res, 400, short(read.error));
        console.error(`переезд: разбор файла ОМА: ${short(read.error)}`);
        return fail(res, 500, SERVER_ERROR);
      }
      if (busy(res)) return;
      let id;
      try {
        if (recentFailedExport()) return fail(res, 409, STOPPED_TEXT);
        id = createJob(db, {
          ownerId: req.user.id,
          accountUrl: CSV_ACCOUNT_PREFIX + name,
          accountName: name,
          token: null,
        });
      } catch (error) {
        if (error instanceof MigrationBusyError) return fail(res, 409, BUSY_TEXT);
        throw error;
      }
      try {
        const target = csvFile(jobDir(dataDir, id));
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.renameSync(tmp, target);
        updateJob(db, id, { progress_json: { overview: read.overview } });
      } catch (error) {
        // задание без файла никому не нужно: отменяется сразу
        setStatus(db, id, ['connected'], 'cancelled');
        removeJobDir(dataDir, id);
        throw error;
      }
      job = getJob(db, id);
    } catch (error) {
      console.error(`переезд: загрузка файла ОМА: ${error?.code ?? error?.name ?? 'ошибка'}`);
      if (!res.headersSent)
        fail(res, DISK_CODES.has(error?.code) ? 507 : 500, DISK_CODES.has(error?.code) ? NO_DISK : SERVER_ERROR);
      return;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    const { overview } = parse(job.progress_json);
    const skipped = overview.skipped ?? {};
    journal(
      job,
      `загружен файл выгрузки «${job.account_name}»: сделок ${overview.deals ?? 0}, воронок ${overview.pipelines.length}, сотрудников ${overview.users.length}; строк без номера сделки ${skipped.noId ?? 0}, повторов номера ${skipped.duplicateId ?? 0}`,
    );
    res.status(201).json(slimJob(job));
  });

  app.put('/api/migration/settings', ...guard, (req, res) => {
    const job = blockingJob();
    if (!job || !SETTINGS_STATUSES.includes(job.status))
      return fail(res, 409, 'Настройки можно менять до переноса, пока выгрузка не идёт');
    const checked = checkSettings(req, req.body, parse(job.progress_json).overview);
    if (checked.error) return fail(res, 400, checked.error);
    const before = JSON.stringify(parse(job.settings_json));
    updateJob(db, job.id, { settings_json: checked.settings });
    // план по прежним настройкам устарел: строится заново
    if (job.status === 'planned' && before !== JSON.stringify(checked.settings)) {
      const progress = parse(job.progress_json);
      delete progress.plan;
      progress.phase = null;
      updateJob(db, job.id, { progress_json: progress });
      setStatus(db, job.id, ['planned'], 'connected');
    }
    res.json(slimJob(getJob(db, job.id)));
  });

  app.post('/api/migration/plan', ...guard, (req, res) => {
    const job = activeJob(db);
    if (!job || !['connected', 'planned'].includes(job.status))
      return fail(res, 409, 'План строится после подключения и до переноса');
    const settings = parse(job.settings_json);
    if (!(settings.pipelines ?? []).length && !settings.loose) return fail(res, 400, 'Сначала выберите воронки');
    const problem = usersProblem(req, job);
    if (problem) return fail(res, 409, problem);
    runner.startExport(job.id);
    const now = getJob(db, job.id);
    if (now.status !== 'exporting') return fail(res, 409, 'Выгрузка не началась');
    journal(
      now,
      `построение плана. ${pipelinesText(now)}; контакты без сделок: ${settings.loose ? 'да' : 'нет'}; файлы: ${FILES_TEXT[settings.files] ?? FILES_TEXT.open}`,
    );
    res.status(202).json(slimJob(now));
  });

  app.post('/api/migration/start', ...guard, (req, res) => {
    const job = activeJob(db);
    if (!job || job.status !== 'planned') return fail(res, 409, 'Перенос начинается только после готового плана');
    const plan = parse(job.progress_json).plan;
    if (!plan) return fail(res, 409, 'Плана нет: постройте его заново');
    const problem = usersProblem(req, job);
    if (problem) return fail(res, 409, problem);
    // имя, заданное вручную, занято в CRM или другой воронкой переезда: перенос этой воронки упал бы
    const taken = (plan.nameConflicts ?? []).find(c => c.explicit);
    if (taken) {
      const name = (parse(job.settings_json).pipelines ?? []).find(p => Number(p.id) === Number(taken.id))?.targetName;
      return fail(
        res,
        409,
        `Имя «${name ?? taken.name}» для воронки «${taken.name}» уже занято: дайте другое имя и пересчитайте план`,
      );
    }
    const needed = Number(plan.diskNeeded) || 0;
    const free = freeNow(dataDir, Number(plan.diskFree) || 0);
    if (needed > free)
      return fail(res, 409, `Не хватает места на диске: нужно ${sizeText(needed)}, свободно ${sizeText(free)}`);
    // воронка с занятым названием без targetName получает подсказку плана — это делает runner (runLoad)
    runner.startLoad(job.id);
    // перенос в ОМА не ходит: токен стёрт (runner.startLoad), кэш счёта сделок с ним — тоже
    forgetCounts(job.id);
    const now = getJob(db, job.id);
    if (now.status !== 'loading') return fail(res, 409, 'Перенос не начался');
    journal(now, `запуск переноса. ${pipelinesText(now)}. План: ${planText(plan)}`);
    res.status(202).json(slimJob(now));
  });

  app.post('/api/migration/token', ...guard, async (req, res) => {
    const job = activeJob(db);
    if (!job || job.status !== 'paused_auth') return fail(res, 409, 'Новый токен нужен только на паузе выгрузки');
    const bitrix = isBitrix(job.account_url);
    const checked = tokenOf(req.body?.token);
    if (bitrix) {
      try {
        if (webhookOrigin(checked.token) !== job.account_url)
          return fail(res, 400, 'Нужен вебхук того же портала Битрикс24');
      } catch {
        return fail(res, 400, WEBHOOK_HINT);
      }
    }
    if (checked.error) return fail(res, 400, checked.error);
    const clean = checked.token;
    try {
      await withDeadline(signal => {
        const client = clientFor(job.account_url, clean, signal);
        return bitrix ? client.call('crm.category.list', { entityTypeId: 2 }) : client.get('/api/v4/account');
      });
    } catch (error) {
      return amoFail(res, error, 'проверка токена', bitrix);
    }
    if (busy(res)) return;
    // пока ждали ОМА, другой запрос мог уже продолжить выгрузку или задание отменили: нужен сам переход
    const paused = getJob(db, job.id);
    if (paused?.status !== 'paused_auth' || runner.isRunning(job.id))
      return fail(res, 409, 'Выгрузка уже продолжается или остановлена: обновите страницу');
    runner.setToken(job.id, clean);
    const now = getJob(db, job.id);
    if (now.status !== 'exporting' || !runner.isRunning(job.id))
      return fail(res, 409, 'Выгрузка не продолжилась: обновите страницу');
    journal(
      now,
      `${bitrix ? 'новый вебхук Битрикс24' : 'новый токен ОМА'}, выгрузка продолжается. ${pipelinesText(now)}`,
    );
    res.json(slimJob(now));
  });

  app.post('/api/migration/cancel', ...guard, (_req, res) => {
    const job = blockingJob();
    if (!job) return fail(res, 409, 'Отменять нечего');
    const running = runner.isRunning(job.id);
    if (!runner.cancel(job.id)) return fail(res, 409, 'Отменять нечего');
    forgetCounts(job.id);
    journal(job, `отмена (статус «${job.status}»). ${pipelinesText(job)}`);
    res.json({ ok: true, cancelling: running, job: slimJob(getJob(db, job.id)) });
  });

  app.post('/api/migration/retry', ...guard, (req, res) => {
    if (activeJob(db)) return fail(res, 409, BUSY_TEXT);
    const id = recentFailedExport();
    if (!id) return fail(res, 409, 'Повторять нечего: остановленной выгрузки нет');
    const problem = usersProblem(req, getJob(db, id));
    if (problem) return fail(res, 409, problem);
    runner.startExport(id);
    const now = getJob(db, id);
    if (now.status !== 'exporting') return fail(res, 409, 'Выгрузка не началась');
    journal(now, `повтор выгрузки. ${pipelinesText(now)}`);
    res.status(202).json(slimJob(now));
  });

  app.post('/api/migration/seen', ...guard, (_req, res) => {
    db.prepare(
      `UPDATE migration_jobs SET seen_at=datetime('now') WHERE seen_at IS NULL AND status IN (${FINISHED.map(s => `'${s}'`).join(',')})`,
    ).run();
    res.json({ ok: true });
  });
}
