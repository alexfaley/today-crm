// Исполнитель задания «Переезда из другой CRM». Один на процесс (server/index.js).
//   startMigrationRunner({ db, dataDir, uploadDir, clientFactory = createSourceClient, importPool?, statfs? })
//   → { startExport, startLoad, cancel, setToken, isRunning, onFinish, offFinish, onPurge, offPurge, purge, writing,
//       onIdle, offIdle, retryAfter, idle, stop }
// startExport, startLoad и setToken возвращают Promise, который разрешается статусом задания в конце работы (не
// отклоняется); второй запуск того же задания, пока идёт первый, получает тот же Promise.
//
// Выгрузка (основной поток, асинхронно): exporting → exportPipeline по воронкам в порядке настроек → exportLoose при
// settings.loose → computePlan в потоке → planned. Каждая выгрузка воронки — со сроком (MIGRATION_EXPORT_LIMIT_MS);
// отмена и срок обрывают её между запросами: fetch и паузы клиента ОМА получают сигнал отмены, каждый вызов клиента и
// каждая запись прогресса его проверяют. 401/403 от ОМА → paused_auth; setToken продолжает с места (готовые шаги
// и скачанные файлы лежат на диске). Другой сбой (ОМА не отвечает, срок, поток чтения номеров или плана упал) →
// failed_export: выгрузка и токен остаются, startExport продолжает с места и не качает файлы второй раз; отмена или
// уборка через 24 часа стирают папку и токен.
// Перенос: loading (токен стирается при входе: перенос в ОМА не ходит) → воронки по порядку, затем «без сделок»; каждая — поток записи (server/migration-worker.js), одна
// транзакция вместе с отметкой «готово» в progress_json. Готовые воронки после перезапуска пропускаются, воронка,
// чья транзакция откатилась, переносится заново (карта откатилась с ней: ни дублей, ни пустой лишней воронки).
// Упавшая воронка (ошибка, память, срок) получает «ошибку» и текст, остальные переносятся. Затем report_json → done,
// токен стёрт, папка задания удалена. Выгрузка перенесённой воронки стирается сразу после неё.
// Ворота записи: на время потока флаг «пишет» поднят (его ведёт замок писателя), основное подключение ждёт блокировку не дольше busyMs; между
// воронками пауза с открытыми воротами (MIGRATION_PAUSE_MS). Писатель в процессе один: поток воронки и применение
// загрузки таблиц берут общий замок (server/writer-lock.js), второй ждёт первого. Воронка, упавшая на занятой базе
// (SQLITE_BUSY, «database is locked»), переносится ещё раз, один раз.
// Перенос в воронку, уже перенесённую прежним заданием, доливает в неё (load-deals.js); итог считает только новые
// сделки, взятые по карте — отдельно (dealsReused).
//   MIGRATION_MEMORY_MB          предел кучи потока (по умолчанию 256; замер — docs/dev/performance.md)
//   MIGRATION_PIPELINE_LIMIT_MS  предел времени одной воронки (по умолчанию 600 000)
//   MIGRATION_EXPORT_LIMIT_MS    общий срок выгрузки одной воронки (по умолчанию 4 часа)
//   MIGRATION_PAUSE_MS           пауза между воронками с открытыми воротами (по умолчанию 3000)
// Токен читается только jobToken и уходит только в клиент источника; в журнал, ошибки, progress_json и report_json он не
// попадает (тексты ошибок дополнительно чистятся от него).
// Выгрузка ОМА файлом (amo-csv.js, адрес задания «amo-csv:…»): токена нет, в ОМА выгрузка не ходит. Вместо запросов —
// один поток 'csv': он разбирает файл задания (source.csv) и раскладывает выбранные воронки по папкам; «без сделок»
// у файла не бывает. Дальше план, перенос и отчёт — общие. readCsv(file, name) — обзор файла для маршрута загрузки.
import { createSourceClient, isBitrix, sourceName } from './bitrix-client.js';
import { exportBitrix } from './bitrix-export.js';
import { migrationFetch } from './egress.js';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { isWriting } from '../write-state.js';
import { acquireWriter } from '../writer-lock.js';
import { AmoAuthError, isTokenText } from './amo-client.js';
import { ExportDiskError, FILES_VERSION, exportLoose, exportPipeline, isDiskError } from './amo-export.js';
import { csvFile, isAmoCsv } from './amo-csv.js';

// выгрузка готова: файлы скачаны по нынешним правилам и не ждут повтора (временный сбой ОМА — files_retry, отказ
// не про сам файл — files_soft)
const filesDone = summary =>
  summary?.files_version === FILES_VERSION && !(summary.files_retry > 0) && !(summary.files_soft > 0);
import {
  LIVE_STATUSES,
  getJob,
  jobDir,
  jobToken,
  purgeStale,
  removeJobDir,
  resumeAfterRestart,
  retryExport,
  saveToken,
  setStatus,
  updateJob,
  wipeToken,
} from './jobs.js';

const num = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};
const minutes = ms => Math.max(1, Math.round(ms / 60000));

export const AUTH_TEXT = 'ОМА не принимает токен. Введите новый токен, выгрузка продолжится с того же места';
const NO_TOKEN_TEXT = 'Токена ОМА нет. Подключитесь заново';
const planLostText = (timedOut, limitMs) =>
  timedOut
    ? `расчёт не уложился в ${minutes(limitMs)} мин`
    : 'на сервере не хватило памяти или расчёт прервался. Повторите выгрузку с меньшим числом воронок';
const csvLostText = (timedOut, limitMs) =>
  timedOut
    ? `разбор файла не уложился в ${minutes(limitMs)} мин`
    : 'на сервере не хватило памяти на разбор файла. Выгрузите сделки из ОМА частями, например по воронкам';
const isLockError = outcome => /SQLITE_BUSY|database is locked/i.test(String(outcome?.error ?? ''));
const lostText = (timedOut, limitMs) =>
  timedOut
    ? `Перенос воронки не уложился в ${minutes(limitMs)} мин и остановлен. Ничего из этой воронки не записано`
    : 'Перенос воронки остановился: на сервере не хватило памяти или перенос прервался. Из этой воронки ничего не записано';
const exportTimeoutText = (name, limitMs) =>
  `Выгрузка воронки «${name}» не уложилась в срок (${minutes(limitMs)} мин) и остановлена`;

const HALT = Symbol('halt');
const plural = (n, one, few, many) =>
  n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many;
const parse = text => {
  try {
    return JSON.parse(text || '{}') ?? {};
  } catch {
    return {};
  }
};

/** Папка выгрузки: key — номер воронки ОМА или 'loose' (контакты и компании без сделок). */
export function exportDir(dataDir, jobId, key) {
  const base = jobDir(dataDir, jobId);
  if (key === 'loose') return path.join(base, 'loose');
  const id = typeof key === 'string' && /^\d+$/.test(key) ? Number(key) : key;
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Неверный номер воронки ОМА');
  return path.join(base, `p${id}`);
}

// воронки из настроек: целые номера без повторов, в порядке настроек
function pipelinesOf(settings) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(settings?.pipelines) ? settings.pipelines : []) {
    const id = Number(p?.id);
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    const targetName = typeof p.targetName === 'string' && p.targetName.trim() ? p.targetName.trim() : undefined;
    out.push({ id, key: String(id), name: String(p.name ?? ''), archive: p.archive === true, targetName });
  }
  return out;
}
const filesOf = settings => (['all', 'open', 'none'].includes(settings?.files) ? settings.files : 'open');

/** Ворота записи над несколькими писателями (загрузка таблиц и переезд): пишет хоть один — запись ждёт. */
export function joinWriters(...pools) {
  return {
    writing: () => pools.some(p => p.writing()),
    // кто из писателей держит базу: текст ворот записи (server/write-gate.js)
    kind: () => pools.find(p => p.writing())?.kind?.() ?? null,
    onIdle: cb => pools.forEach(p => p.onIdle(cb)),
    offIdle: cb => pools.forEach(p => p.offIdle(cb)),
    retryAfter: () => Math.min(60, Math.max(5, ...pools.filter(p => p.writing()).map(p => p.retryAfter?.() ?? 5))),
  };
}

// fetch и паузы клиента ОМА с сигналом отмены: отмена рвёт идущий запрос и паузу перед повтором
const abortableFetch =
  signal =>
  (url, init = {}) =>
    migrationFetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal });
const abortableSleep = signal => ms =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

// каждый вызов клиента проверяет сигнал: выгрузка встаёт между запросами, даже если клиент свой (тесты)
function guarded(client, signal) {
  return {
    ...client,
    get: (...args) => {
      signal.throwIfAborted();
      return client.get(...args);
    },
    download: (...args) => {
      signal.throwIfAborted();
      return client.download(...args);
    },
    async *walk(...args) {
      signal.throwIfAborted();
      for await (const item of client.walk(...args)) {
        signal.throwIfAborted();
        yield item;
      }
    },
  };
}

const isAuthError = error => error instanceof AmoAuthError || error?.name === 'AmoAuthError';

/** Уведомление владельцу о законченном переезде, пока он его не отметил (seen_at). */
export function migrationNotice(db, userId) {
  if (userId === null || userId === undefined) return null;
  const row = db
    .prepare(
      "SELECT account_url,report_json FROM migration_jobs WHERE owner_id=? AND status='done' AND seen_at IS NULL ORDER BY id DESC LIMIT 1",
    )
    .get(userId);
  if (!row) return null;
  return {
    id: 'migration',
    title: `Переезд из ${sourceName(row.account_url)} закончен`,
    text: parse(row.report_json).notice || 'Итоги — в отчёте раздела «Переезд из другой CRM»',
    count: 1,
  };
}

function noticeText({ deals, contacts, merged, failed, filesFailed = 0 }) {
  const head = `Перенесено ${deals} ${plural(deals, 'сделка', 'сделки', 'сделок')} и ${contacts} ${plural(contacts, 'контакт', 'контакта', 'контактов')}, склеено ${merged} ${plural(merged, 'дубль', 'дубля', 'дублей')}`;
  const parts = [head];
  if (failed) parts.push(`Не перенесено воронок: ${failed}, причина в отчёте`);
  if (filesFailed) parts.push(`Не скачались файлы: ${filesFailed}, список с причинами в отчёте`);
  return parts.join('. ');
}

export function startMigrationRunner({
  db,
  dataDir,
  uploadDir = null,
  clientFactory = createSourceClient,
  importPool = null,
  // место на диске перед каждым файлом выгрузки (amo-export.js); подмена — в тестах
  statfs = fs.statfsSync,
  memoryMb = num('MIGRATION_MEMORY_MB', 256),
  pipelineLimitMs = num('MIGRATION_PIPELINE_LIMIT_MS', 600_000),
  exportLimitMs = num('MIGRATION_EXPORT_LIMIT_MS', 4 * 3600_000),
  pauseMs = num('MIGRATION_PAUSE_MS', 3000),
  busyMs = 200,
  purgeEveryMs = 3600_000,
  now = Date.now,
  testMode = process.env.NODE_ENV === 'test',
  // только тесты: hooks.worker — крючки потока (server/migration-worker.js), hooks.afterWorker(key, outcome) → 'halt'
  // останавливает исполнителя, как падение всего процесса
  hooks = {},
} = {}) {
  const dbPath = db.name;
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const runs = new Map(); // номер задания → { promise, ctrl, cancelled, test }
  const workers = new Set();
  let writer = null; // { startedAt } — поток записи держит базу
  let stopped = false;
  const initialTimeout = db.pragma('busy_timeout', { simple: true });

  // записи основного потока в задание (прогресс, статус) — не посреди применения загрузки таблиц
  const otherIdle = () =>
    !importPool?.writing()
      ? Promise.resolve()
      : new Promise(resolve => {
          const check = () => {
            if (importPool.writing()) return;
            importPool.offIdle(check);
            resolve();
          };
          importPool.onIdle(check);
        });

  // ── поток ──
  // run — задание, если поток можно оборвать отменой (план и номера; перенос воронки отмена не обрывает)
  function work(job, limitMs, test = null, run = null) {
    return new Promise(resolve => {
      const worker = new Worker(new URL('../migration-worker.js', import.meta.url), {
        workerData: { path: dbPath, test: testMode ? test : null, job },
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: 32 },
      });
      workers.add(worker);
      if (run) run.worker = worker;
      let answer = null,
        timedOut = false,
        reason = '';
      const timer = setTimeout(() => {
        timedOut = true;
        worker.terminate();
      }, limitMs);
      timer.unref?.();
      worker.once('message', message => {
        answer = message;
      });
      worker.once('error', error => {
        reason = String(error?.code || error?.name || 'ошибка');
      });
      worker.once('exit', () => {
        clearTimeout(timer);
        workers.delete(worker);
        if (run?.worker === worker) run.worker = null;
        resolve(answer ?? { lost: true, timedOut, reason });
      });
    });
  }

  async function writeWork(job, test, run) {
    // писатель один: ждём, пока применение загрузки таблиц (или кто угодно с замком) отпустит базу. Флаг ворот
    // поднимает и опускает сам замок (server/writer-lock.js)
    const release = await acquireWriter('migration');
    // пока ждали замок, задание отменили или исполнитель остановлен: воронку не начинаем
    if (stopped || run?.cancelled) {
      release();
      return { lost: true, skipped: true };
    }
    try {
      writer = { startedAt: Date.now() };
      db.pragma(`busy_timeout = ${busyMs}`);
      return await work(job, pipelineLimitMs, test);
    } finally {
      try {
        writer = null;
        db.pragma(`busy_timeout = ${initialTimeout}`);
        try {
          events.emit('idle');
        } catch (error) {
          console.error(`переезд: слушатель конца воронки: ${error.message}`);
        }
      } finally {
        release();
      }
    }
  }

  // ── состояние задания ──
  const progressOf = id => parse(getJob(db, id)?.progress_json);
  const entryOf = (progress, key) => (key === 'loose' ? progress.loose : progress.pipelines?.[key]);
  function setEntry(progress, key, entry) {
    if (key === 'loose') progress.loose = entry;
    else progress.pipelines = { ...progress.pipelines, [key]: entry };
  }
  // прогресс читается из базы и пишется целиком: во время переноса его пишет и поток (отметка «готово»)
  function patchProgress(id, edit) {
    const progress = progressOf(id);
    edit(progress);
    updateJob(db, id, { progress_json: progress });
    return progress;
  }
  const scrub = (text, token) => {
    let out = String(text ?? '');
    if (token) out = out.split(token).join('***');
    return out.slice(0, 500);
  };

  async function finishFailed(id, text) {
    await otherIdle();
    updateJob(db, id, { error: text });
    setStatus(db, id, LIVE_STATUSES, 'failed');
    wipeToken(db, id);
    removeJobDir(dataDir, id);
    console.error(`переезд ${id}: ${text}`);
  }

  // выгрузка встала не из-за токена: папка и токен остаются для повтора (startExport), прерванная воронка — «пауза»
  async function finishExportFailed(id, text, key = null) {
    await otherIdle();
    if (key) patchProgress(id, p => setEntry(p, key, { ...entryOf(p, key), state: 'paused' }));
    updateJob(db, id, { error: text });
    setStatus(db, id, ['exporting'], 'failed_export');
    console.error(`переезд ${id}: ${text}`);
  }

  async function finishCancelled(id, { report = false } = {}) {
    await otherIdle();
    setStatus(db, id, LIVE_STATUSES, 'cancelled');
    wipeToken(db, id);
    if (report) updateJob(db, id, { report_json: buildReport(id, { cancelled: true }) });
    removeJobDir(dataDir, id);
  }

  // ── выгрузка ──
  async function exportStep(run, id, job, token, key, name, fn) {
    const signal = AbortSignal.any([run.ctrl.signal, AbortSignal.timeout(exportLimitMs)]);
    const client = guarded(
      clientFactory({
        baseUrl: job.account_url,
        token,
        fetchImpl: abortableFetch(signal),
        sleep: abortableSleep(signal),
        signal,
      }),
      signal,
    );
    let last = 0;
    const onProgress = info => {
      signal.throwIfAborted();
      const t = Date.now();
      // ход файлов — не чаще раза в секунду; пока база у другого писателя, ход не пишется
      if (info.step === 'files' && t - last < 1000 && info.done !== info.total) return;
      if (isWriting()) return;
      last = t;
      try {
        patchProgress(id, p =>
          setEntry(p, key, {
            ...entryOf(p, key),
            state: 'exporting',
            step: info.step,
            done: info.done ?? null,
            total: info.total ?? null,
          }),
        );
      } catch (error) {
        console.error(`переезд ${id}: ход выгрузки не записан: ${error.message}`);
      }
    };
    try {
      const summary = await fn(client, onProgress);
      // сбои скачивания файлов выгрузка складывает в files_failed: отмену после них ловим здесь
      signal.throwIfAborted();
      return summary;
    } catch (error) {
      if (run.ctrl.signal.aborted) throw run.ctrl.signal.reason;
      if (signal.aborted) throw Object.assign(new Error(exportTimeoutText(name, exportLimitMs)), { deadline: true });
      throw error;
    }
  }

  async function runExport(run, id) {
    const job = getJob(db, id);
    if (!job || job.status !== 'exporting') return;
    const csv = isAmoCsv(job.account_url);
    const token = csv ? null : jobToken(db, id);
    if (!csv && !token)
      return finishFailed(id, isBitrix(job.account_url) ? 'Вебхука Битрикс24 нет. Подключитесь заново' : NO_TOKEN_TEXT);
    const bitrix = isBitrix(job.account_url);
    const overview = parse(job.progress_json).overview;
    const settings = parse(job.settings_json);
    const files = filesOf(settings);
    const pipelines = pipelinesOf(settings);
    const keys = pipelines.map(p => p.key);
    const looseBasis = JSON.stringify({ keys: [...keys].sort(), files });
    // у файла выгрузки контактов без сделок нет: каждая строка файла — сделка
    const loose = settings.loose === true && !csv;
    let currentKey = null;
    // прогресс только по выбранным воронкам; готовая выгрузка пропускается, если выбор файлов тот же
    const progress = patchProgress(id, p => {
      const pipes = {};
      for (const k of keys) pipes[k] = p.pipelines?.[k] ?? { state: 'wait' };
      p.pipelines = pipes;
      p.phase = 'export';
      if (loose) p.loose = p.loose?.basis === looseBasis ? p.loose : { state: 'wait', basis: looseBasis };
      else delete p.loose;
      delete p.plan;
    });
    updateJob(db, id, { error: '' });
    try {
      // файл выгрузки: разбор и раскладка всех выбранных воронок одним потоком, заново на каждый план (это секунды)
      if (csv) {
        await otherIdle();
        patchProgress(id, p => {
          for (const k of keys) p.pipelines[k] = { state: 'exporting', step: 'csv' };
        });
        const split = await work(
          {
            mode: 'csv',
            file: csvFile(jobDir(dataDir, id)),
            name: job.account_name,
            pipelines: pipelines.map(p => ({ id: p.id, key: p.key, dir: exportDir(dataDir, id, p.key) })),
          },
          pipelineLimitMs,
          run.test,
          run,
        );
        if (stopped) return;
        if (run.cancelled) return finishCancelled(id);
        if (!split.result)
          return finishExportFailed(
            id,
            `Файл выгрузки ОМА не разобрался: ${split.error ?? csvLostText(split.timedOut, pipelineLimitMs)}`,
          );
        await otherIdle();
        patchProgress(id, pr => {
          for (const k of keys) pr.pipelines[k] = { state: 'exported', files, summary: split.result.summaries[k] };
        });
      }
      for (const p of csv ? [] : pipelines) {
        const entry = progress.pipelines[p.key];
        // выгруженная воронка с файлами, не скачанными из-за сбоя ОМА (files_retry), докачивает их; выгруженная по
        // прежним правилам скачивания (FILES_VERSION) — выгружается заново: готовое не запрашивается
        if (entry.state === 'exported' && entry.files === files && filesDone(entry.summary)) continue;
        currentKey = p.key;
        const dir = exportDir(dataDir, id, p.key);
        const summary = await exportStep(run, id, job, token, p.key, p.name || `#${p.id}`, (client, onProgress) =>
          bitrix
            ? exportBitrix(client, p.id, dir, { files, onProgress, statfs, overview })
            : exportPipeline(client, p.id, dir, { files, onProgress, statfs }),
        );
        await otherIdle();
        patchProgress(id, pr => setEntry(pr, p.key, { state: 'exported', files, summary }));
      }
      if (loose && (progress.loose?.state !== 'exported' || !filesDone(progress.loose.summary))) {
        currentKey = 'loose';
        const dir = exportDir(dataDir, id, 'loose');
        // новая выгрузка «без сделок» (или выбор воронок поменялся и прежняя считала другие пропуски) — с чистой папки;
        // прерванная с тем же выбором продолжается с места
        if (progress.loose?.state === 'wait') fs.rmSync(dir, { recursive: true, force: true });
        const seen = await work(
          { mode: 'ids', dirs: keys.map(k => exportDir(dataDir, id, k)) },
          pipelineLimitMs,
          run.test,
          run,
        );
        if (stopped) return;
        if (run.cancelled) return finishCancelled(id);
        if (!seen.result)
          throw Object.assign(
            new Error(
              `Выгрузка остановилась: сервер не смог прочитать список выгруженных воронок (${scrub(seen.error ?? planLostText(seen.timedOut, pipelineLimitMs), token)})`,
            ),
            { ready: true },
          );
        const summary = await exportStep(
          run,
          id,
          job,
          token,
          'loose',
          'Контакты и компании без сделок',
          (client, onProgress) => {
            const options = {
              overview,
              skipContacts: new Set(seen.result.contacts),
              skipCompanies: new Set(seen.result.companies),
              files,
              onProgress,
              statfs,
            };
            return bitrix ? exportBitrix(client, null, dir, options) : exportLoose(client, dir, options);
          },
        );
        await otherIdle();
        patchProgress(id, pr => setEntry(pr, 'loose', { state: 'exported', basis: looseBasis, summary }));
      }
      currentKey = null;
      if (run.cancelled) return finishCancelled(id);
      await otherIdle();
      patchProgress(id, p => {
        p.phase = 'plan';
      });
      // воронки массивом в порядке настроек: план склеивает в том же порядке, что и перенос
      const planned = await work(
        {
          mode: 'plan',
          pipelines: keys.map(k => ({ id: k, dir: exportDir(dataDir, id, k) })),
          looseDir: loose ? exportDir(dataDir, id, 'loose') : null,
          settings,
          uploadDir,
          dataDir,
        },
        pipelineLimitMs,
        run.test,
        run,
      );
      if (stopped) return;
      if (run.cancelled) return finishCancelled(id);
      if (!planned.result)
        return finishExportFailed(
          id,
          `План переезда не построился: ${scrub(planned.error ?? planLostText(planned.timedOut, pipelineLimitMs), token)}`,
        );
      await otherIdle();
      patchProgress(id, p => {
        p.phase = 'planned';
        p.plan = planned.result;
      });
      updateJob(db, id, { exported_at: new Date(now()).toISOString().replace('T', ' ').slice(0, 19) });
      setStatus(db, id, ['exporting'], 'planned');
    } catch (error) {
      if (stopped) return;
      if (run.cancelled) return finishCancelled(id);
      if (isAuthError(error)) {
        await otherIdle();
        if (currentKey) patchProgress(id, p => setEntry(p, currentKey, { ...entryOf(p, currentKey), state: 'paused' }));
        updateJob(db, id, {
          error: bitrix ? 'Битрикс24 не принимает вебхук. Укажите новый вебхук того же портала' : AUTH_TEXT,
        });
        setStatus(db, id, ['exporting'], 'paused_auth');
        return;
      }
      if (error?.deadline || error?.ready) return finishExportFailed(id, error.message, currentKey);
      // диск CRM: свой текст, без пути
      if (isDiskError(error))
        return finishExportFailed(
          id,
          error instanceof ExportDiskError ? error.message : new ExportDiskError(error.code).message,
          currentKey,
        );
      return finishExportFailed(
        id,
        `Выгрузка из ${sourceName(job.account_url)} остановилась: ${scrub(error?.message ?? error, token)}. Повторите выгрузку: она продолжится с того же места`,
        currentKey,
      );
    }
  }

  // ── перенос ──
  async function runLoad(run, id) {
    const job = getJob(db, id);
    if (!job || job.status !== 'loading') return;
    const settings = parse(job.settings_json);
    const plan = progressOf(id).plan ?? {};
    const suggest = key => plan.nameConflicts?.find(c => String(c.id) === key)?.suggest;
    const targets = [
      ...pipelinesOf(settings).map(p => ({
        key: p.key,
        pipeline: { id: p.id, archive: p.archive, targetName: p.targetName ?? suggest(p.key) },
      })),
      ...(settings.loose ? [{ key: 'loose', loose: true }] : []),
    ];
    await otherIdle();
    // и после перезапуска: задание, начатое до стирания при входе в loading, тоже остаётся без токена
    wipeToken(db, id);
    patchProgress(id, p => {
      p.phase = 'load';
    });
    let ran = false;
    for (const t of targets) {
      if (stopped) return;
      if (run.cancelled) break;
      const entry = entryOf(progressOf(id), t.key) ?? {};
      if (entry.state === 'done' || entry.state === 'error') continue;
      // между воронками ворота открыты: ждущие записи проходят
      if (ran && pauseMs) await new Promise(resolve => setTimeout(resolve, pauseMs).unref?.());
      if (stopped) return;
      if (run.cancelled) break;
      await otherIdle();
      const dir = exportDir(dataDir, id, t.key);
      if (!fs.existsSync(dir)) {
        patchProgress(id, p =>
          setEntry(p, t.key, { ...entryOf(p, t.key), state: 'error', error: 'Выгрузки этой воронки нет на диске' }),
        );
        continue;
      }
      patchProgress(id, p => setEntry(p, t.key, { ...entryOf(p, t.key), state: 'loading', error: undefined }));
      ran = true;
      const job1 = {
        mode: 'load',
        jobId: id,
        ownerId: job.owner_id,
        key: t.key,
        exportDir: dir,
        uploadDir,
        settings,
        pipeline: t.pipeline,
        loose: t.loose === true,
        attempt: 1,
      };
      let outcome = await writeWork(job1, run.test, run);
      // база была занята (запись мимо замка): транзакция откатилась целиком, один повтор
      if (!stopped && isLockError(outcome)) {
        console.error(`переезд ${id}, воронка ${t.key}: база занята, повтор`);
        outcome = await writeWork({ ...job1, attempt: 2 }, run.test, run);
      }
      if (stopped) return;
      // отмена пришла, пока ждали замок: воронка не начиналась, её отметка — как до попытки
      if (outcome.skipped) {
        patchProgress(id, p => setEntry(p, t.key, { ...entryOf(p, t.key), state: entry.state ?? 'wait' }));
        break;
      }
      if (testMode && hooks.afterWorker?.(t.key, outcome) === 'halt') throw HALT;
      if (outcome.result) {
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const text = outcome.lost ? lostText(outcome.timedOut, pipelineLimitMs) : String(outcome.error ?? 'ошибка');
      console.error(`переезд ${id}, воронка ${t.key}: ${text}${outcome.reason ? ` (${outcome.reason})` : ''}`);
      await otherIdle();
      patchProgress(id, p => setEntry(p, t.key, { ...entryOf(p, t.key), state: 'error', error: text.slice(0, 500) }));
    }
    if (run.cancelled) return finishCancelled(id, { report: true });
    await otherIdle();
    updateJob(db, id, { report_json: buildReport(id) });
    setStatus(db, id, ['loading'], 'done');
    wipeToken(db, id);
    removeJobDir(dataDir, id);
  }

  // ── отчёт ──
  function buildReport(id, { cancelled = false } = {}) {
    const job = getJob(db, id);
    const settings = parse(job.settings_json);
    const progress = parse(job.progress_json);
    const pipelines = pipelinesOf(settings).map(p => ({
      id: p.id,
      name: p.name,
      archive: p.archive,
      ...(progress.pipelines?.[p.key] ?? { state: 'wait' }),
      // имя, под которым воронка легла (crmName из потока); до переноса — из настроек или подсказка плана
      targetName:
        progress.pipelines?.[p.key]?.crmName ??
        p.targetName ??
        progress.plan?.nameConflicts?.find(c => String(c.id) === p.key)?.suggest ??
        null,
    }));
    const loose = settings.loose ? { ...(progress.loose ?? { state: 'wait' }) } : null;
    const all = [...pipelines, ...(loose ? [loose] : [])];
    const done = all.filter(e => e.state === 'done');
    const mapped = kind =>
      db.prepare('SELECT COUNT(*) FROM migration_map WHERE kind=? AND job_id=?').pluck().get(kind, id);
    // перенесено — только новые сделки; взятые по карте прежнего переноса — отдельно
    const totals = {
      deals: done.reduce((sum, e) => sum + (e.counts?.deals ?? 0) - (e.dealsReused ?? 0), 0),
      dealsReused: done.reduce((sum, e) => sum + (e.dealsReused ?? 0), 0),
      contacts: mapped('contact'),
      companies: mapped('company'),
      merged: db.prepare('SELECT COUNT(*) FROM migration_merges WHERE job_id=?').pluck().get(id),
      failed: all.filter(e => e.state === 'error').length,
      // файлы, которые не скачались: окончательные сбои и временные, так и не докачанные
      filesFailed: all.reduce((sum, e) => sum + (e.filesFailedCount ?? 0), 0),
    };
    return {
      finishedAt: new Date(now()).toISOString(),
      cancelled,
      plan: progress.plan ?? null,
      pipelines,
      loose,
      unmappedUsers: progress.plan?.unmappedUsers ?? [],
      totals,
      ok:
        !cancelled &&
        totals.failed === 0 &&
        done.length === all.length &&
        done.every(e => (e.verify?.rows ?? []).every(row => row.ok)),
      notice: noticeText(totals),
    };
  }

  // ── запуск ──
  function launch(id, body, test = null) {
    const existing = runs.get(id);
    if (existing) return existing.promise;
    const run = { ctrl: new AbortController(), cancelled: false, test };
    runs.set(id, run);
    run.promise = (async () => {
      await null;
      try {
        await body(run, id);
      } catch (error) {
        if (error === HALT || stopped) return getJob(db, id)?.status ?? null;
        console.error(`переезд ${id}: сбой исполнителя: ${error?.message ?? error}`);
        try {
          // выгрузку не стираем: её можно повторить
          if (getJob(db, id)?.status === 'exporting')
            await finishExportFailed(
              id,
              'Выгрузка остановилась из-за ошибки сервера. Повторите её: она продолжится с того же места',
            );
          else await finishFailed(id, 'Переезд остановился из-за ошибки сервера. Готовые воронки остались в CRM');
        } catch (e) {
          console.error(`переезд ${id}: статус не записан: ${e.message}`);
        }
      } finally {
        runs.delete(id);
      }
      return getJob(db, id)?.status ?? null;
    })();
    // конец работы (выгрузка, план, перенос, отмена, сбой) — слушателям onFinish: строка итога в журнале действий
    // (server/routes/migration.js). Остановка исполнителя итогом не считается
    run.promise.then(status => {
      if (stopped) return;
      try {
        events.emit('finish', id, status);
      } catch (error) {
        console.error(`переезд ${id}: слушатель итога: ${error.message}`);
      }
    });
    return run.promise;
  }
  const statusOf = id => Promise.resolve(getJob(db, id)?.status ?? null);

  function startExport(id) {
    if (runs.has(id)) return runs.get(id).promise;
    // failed_export — повтор с диска, если другого живого задания нет
    if (!setStatus(db, id, ['connected', 'planned', 'exporting'], 'exporting') && !retryExport(db, id))
      return statusOf(id);
    return launch(id, runExport, testMode ? (hooks.worker ?? null) : null);
  }
  // options.test — крючки потока, только в тестах (NODE_ENV=test)
  function startLoad(id, { test } = {}) {
    if (runs.has(id)) return runs.get(id).promise;
    if (!setStatus(db, id, ['planned', 'loading'], 'loading')) return statusOf(id);
    // перенос в ОМА не ходит: токен больше не нужен, стирается сразу
    wipeToken(db, id);
    return launch(id, runLoad, testMode ? (test ?? hooks.worker ?? null) : null);
  }
  function setToken(id, token) {
    const clean = typeof token === 'string' ? token.trim() : '';
    if (!isTokenText(clean)) return Promise.resolve(false);
    if (runs.has(id) || !saveToken(db, id, clean, ['paused_auth'])) return Promise.resolve(false);
    if (!setStatus(db, id, ['paused_auth'], 'exporting')) return Promise.resolve(false);
    return launch(id, runExport, testMode ? (hooks.worker ?? null) : null);
  }
  // отмена: выгрузка обрывается между запросами; перенос дописывает текущую воронку (её транзакция) и встаёт, готовые
  // воронки остаются. Пока поток пишет, статус ставит исполнитель после него: основной поток в базу не пишет
  function cancel(id) {
    const run = runs.get(id);
    if (run) {
      run.cancelled = true;
      run.ctrl.abort(new Error('Переезд отменён'));
      // расчёт плана и чтение номеров обрываются сразу (они ничего не пишут); перенос воронки дописывается
      run.worker?.terminate();
      return true;
    }
    const job = getJob(db, id);
    const from = [...LIVE_STATUSES, 'failed_export'];
    if (!job || !from.includes(job.status)) return false;
    setStatus(db, id, from, 'cancelled');
    wipeToken(db, id);
    removeJobDir(dataDir, id);
    return true;
  }

  // при старте: прерванные задания — дальше, просроченные — убрать; уборка раз в час
  for (const job of resumeAfterRestart(db)) {
    if (job.status === 'exporting') launch(job.id, runExport, testMode ? (hooks.worker ?? null) : null);
    else launch(job.id, runLoad, testMode ? (hooks.worker ?? null) : null);
  }
  // убранные задания — слушателям onPurge (маршруты забывают закэшированный токен счёта сделок)
  const purge = () => {
    if (isWriting()) return;
    let purged = [];
    try {
      purged = purgeStale(db, now(), dataDir);
    } catch (error) {
      console.error('уборка заданий переезда:', error.message);
    }
    for (const id of purged) {
      try {
        events.emit('purge', id);
      } catch (error) {
        console.error(`переезд ${id}: слушатель уборки: ${error.message}`);
      }
    }
  };
  purge();
  const timer = purgeEveryMs ? setInterval(purge, purgeEveryMs) : null;
  timer?.unref?.();

  // обзор файла выгрузки ОМА в потоке (разбор 20 МБ не держит основной поток): → { overview } или { error, human }
  async function readCsv(file, name) {
    const out = await work({ mode: 'csv', file, name }, pipelineLimitMs);
    if (out.result) return { overview: out.result.overview };
    if (out.error) return { error: out.error, human: out.human === true };
    return { error: `Файл не разобрался: ${csvLostText(out.timedOut, pipelineLimitMs)}`, human: true };
  }

  return {
    startExport,
    startLoad,
    cancel,
    setToken,
    readCsv,
    isRunning: id => runs.has(id),
    // итог работы над заданием: cb(id, status) после каждой законченной работы исполнителя
    onFinish: cb => events.on('finish', cb),
    offFinish: cb => events.off('finish', cb),
    // задание убрано уборкой по сроку (purgeStale): cb(id)
    onPurge: cb => events.on('purge', cb),
    offPurge: cb => events.off('purge', cb),
    // уборка по сроку сейчас (тесты и маршруты не ждут часа)
    purge,
    // ворота записи (server/write-gate.js)
    writing: () => writer !== null,
    onIdle: cb => events.on('idle', cb),
    offIdle: cb => events.off('idle', cb),
    retryAfter() {
      if (!writer) return 5;
      const left = Math.ceil((pipelineLimitMs - (Date.now() - writer.startedAt)) / 1000);
      return Math.min(60, Math.max(5, left));
    },
    // все идущие работы закончились
    idle: () => Promise.all([...runs.values()].map(r => r.promise)).then(() => undefined),
    // остановка без смены статусов (как конец процесса): выгрузки обрываются, потоки останавливаются
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      for (const run of runs.values()) run.ctrl.abort(new Error('Исполнитель остановлен'));
      for (const worker of workers) worker.terminate();
    },
  };
}
