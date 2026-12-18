// Поток «Переезда из ОМА»: своё подключение к базе, одна работа и выход.
// Права не считает: перенос идёт от имени владельца задания (ownerId приходит данными из основного потока).
//   mode 'load'  — воронка (pipeline) или «без сделок» (loose): BEGIN IMMEDIATE → loadPipeline/loadLoose → сверка →
//                  отметка «готово» с итогом в progress_json задания → COMMIT. Ошибка — ROLLBACK и текст ошибки;
//                  смерть потока оставляет транзакцию незавершённой, SQLite откатывает её при закрытии подключения;
//   mode 'plan'  — computePlan на подключении только для чтения;
//   mode 'ids'   — номера контактов и компаний из выгрузок воронок (что выгрузка «без сделок» пропускает);
//   mode 'csv'   — выгрузка ОМА файлом (migration/amo-csv.js): разбор файла в обзор, с pipelines — ещё и папки воронок.
//                  Ошибка разбора, понятная человеку, приходит с human: true (её текст можно показать как есть).
// Токена ОМА поток не получает и не видит.
import { parentPort, workerData } from 'node:worker_threads';
import { getHeapStatistics } from 'node:v8';
import Database from 'better-sqlite3';
import { mmapBytes } from './db.js';
import { registerImportFunctions } from './import/db-functions.js';
import { loadLoose, loadPipeline } from './migration/load.js';
import { readExport } from './migration/load-deals.js';
import { loadKeyIndex } from './migration/match.js';
import { computePlan } from './migration/plan.js';
import { verifyPipeline } from './migration/verify.js';
import { amoCsvJob } from './migration/amo-csv.js';

const { path, test, job } = workerData;
const started = performance.now();
const db = new Database(path, { readonly: job.mode !== 'load' });
db.pragma('busy_timeout = 30000');
db.pragma('foreign_keys = ON');
db.pragma(`mmap_size = ${mmapBytes()}`);
registerImportFunctions(db, { actor: job.ownerId ?? null, quiet: true });

const mb = bytes => Math.round(bytes / 1048576);
let peakUsed = 0;
const sample = () => {
  peakUsed = Math.max(peakUsed, getHeapStatistics().used_heap_size);
};

// только для тестов исполнителя: подержать транзакцию, упасть или бросить ошибку посреди неё
function testHook(key) {
  if (!test) return;
  const on = name => test[name] !== undefined && String(test[name]) === key;
  if (test.sleepMs && (test.sleepOn === undefined || on('sleepOn')))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, test.sleepMs);
  if (on('exitOn')) process.exit(1);
  if (on('throwOn')) throw new Error('тестовая ошибка переноса');
  if (on('lockedOnce') && job.attempt === 1) throw new Error('database is locked');
}

// «готово» и итог воронки — в progress_json той же транзакцией, что и данные: откат уносит и отметку
function markDone(key, entry) {
  const raw = db.prepare('SELECT progress_json FROM migration_jobs WHERE id=?').pluck().get(job.jobId);
  if (raw === undefined) throw new Error('Задание переезда не найдено');
  const progress = JSON.parse(raw || '{}');
  if (key === 'loose') progress.loose = { ...progress.loose, ...entry };
  else progress.pipelines = { ...progress.pipelines, [key]: { ...progress.pipelines?.[key], ...entry } };
  db.prepare("UPDATE migration_jobs SET progress_json=?, updated_at=datetime('now') WHERE id=?").run(
    JSON.stringify(progress),
    job.jobId,
  );
}

function load() {
  const { jobId, ownerId = null, key, exportDir, uploadDir, settings, pipeline, loose } = job;
  db.exec('BEGIN IMMEDIATE');
  const ctx = { jobId, ownerId, exportDir, settings, index: loadKeyIndex(db), uploadDir, pipeline };
  const r = loose ? loadLoose(db, ctx) : loadPipeline(db, ctx);
  sample();
  const loadMs = Math.round(performance.now() - started);
  testHook(key);
  const verify = verifyPipeline(db, exportDir, r.pipelineId, { skippedCount: r.skippedCount });
  sample();
  // в отчёт — и окончательные сбои файлов, и временные, которые так и не докачались
  // весь список, без предела: имена короткие, а files_*.json удаляются вместе с папкой; временные помечены retry
  const filesFailed = [
    ...readExport(exportDir, 'files_failed', []),
    ...readExport(exportDir, 'files_retry', []).map(f => ({ ...f, retry: true })),
  ];
  markDone(key, {
    state: 'done',
    error: undefined,
    pipelineId: r.pipelineId,
    counts: r.counts,
    merges: r.merges,
    opened: r.opened,
    skipped: r.skipped,
    skippedCount: r.skippedCount,
    dealsReused: r.stats?.dealsReused ?? 0,
    pipelineReused: r.stats?.pipelineReused === true,
    // имя, под которым воронка правда лежит в CRM (своё, из настроек, подсказка плана или прежней воронки)
    crmName:
      r.pipelineId === null
        ? null
        : (db.prepare('SELECT name FROM pipelines WHERE id=?').pluck().get(r.pipelineId) ?? null),
    verify,
    filesFailed,
    filesFailedCount: filesFailed.length,
  });
  db.exec('COMMIT');
  return { pipelineId: r.pipelineId, counts: r.counts, loadMs };
}

function ids() {
  const contacts = new Set();
  const companies = new Set();
  for (const dir of job.dirs) {
    for (const c of readExport(dir, 'contacts', [])) contacts.add(c.id);
    for (const c of readExport(dir, 'companies', [])) companies.add(c.id);
  }
  return { contacts: [...contacts], companies: [...companies] };
}

try {
  let result;
  if (job.mode === 'load') result = load();
  else if (job.mode === 'plan') {
    if (test?.planSleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, test.planSleepMs);
    if (test?.planOom) {
      // крючок теста: расчёт плана упирается в предел памяти потока
      const heap = [];
      for (;;) heap.push(new Array(1e6).fill(heap.length));
    }
    result = computePlan(db, {
      pipelines: job.pipelines,
      looseDir: job.looseDir,
      settings: job.settings,
      uploadDir: job.uploadDir,
      dataDir: job.dataDir,
    });
  } else if (job.mode === 'ids') result = ids();
  else if (job.mode === 'csv') result = amoCsvJob(job);
  else throw new Error(`Неизвестная работа потока переезда: ${job.mode}`);
  sample();
  // замер: время и куча (пик по точкам замера и итог); значений выгрузки тут нет
  const heap = getHeapStatistics();
  const stats = {
    ms: Math.round(performance.now() - started),
    heapMb: mb(heap.total_heap_size),
    peakUsedMb: mb(peakUsed),
  };
  parentPort.postMessage({ result, stats });
} catch (error) {
  if (db.inTransaction) db.exec('ROLLBACK');
  parentPort.postMessage({ error: String(error?.message ?? error), human: error?.name === 'AmoCsvError' });
} finally {
  db.close();
}
