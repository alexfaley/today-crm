// Поток записи копирования (server/copy-pool.js): своё подключение к базе, одна транзакция и выход. Права не считает:
// допуск (grant) и видимость исходных (scope) приходят данными из основного потока (copyGrant в policy.js).
// Ошибка — ROLLBACK и текст; смерть потока оставляет транзакцию незавершённой, SQLite откатывает её при закрытии.
// crm_quiet = 1: триггеры истории полей молчат — у копии история начинается с одной строки «создана как копия»
// (без «тихого» режима значение своего поля, записанное на секунду позже создания копии, попадало в историю поля).
// Вебхуков копия не шлёт: muteWebhooks глушит события на этом подключении.
import { parentPort, workerData } from 'node:worker_threads';
import { getHeapStatistics } from 'node:v8';
import Database from 'better-sqlite3';
import { mmapBytes } from './db.js';
import { registerImportFunctions } from './import/db-functions.js';
import { CopyDataError, copyDeals, copyPipeline, muteWebhooks } from './deal-copy.js';

const { path, test, job } = workerData;
const started = performance.now();
const db = new Database(path);
db.pragma('busy_timeout = 30000');
db.pragma('foreign_keys = ON');
db.pragma(`mmap_size = ${mmapBytes()}`);
registerImportFunctions(db, { actor: job.grant.actor ?? null, quiet: true });

try {
  muteWebhooks(db);
  db.exec('BEGIN IMMEDIATE');
  let result;
  if (job.kind === 'pipeline') result = copyPipeline(db, job);
  else {
    if (!db.prepare('SELECT 1 FROM stages WHERE id=?').get(job.stageId)) throw new CopyDataError('Этап не найден');
    // «Копировать в»: копия входит в этап как новая сделка — триггеры этапа срабатывают
    result = copyDeals(db, job.ids, job.stageId, job.grant, { triggers: true });
  }
  // только для тестов пула: подержать транзакцию или упасть посреди неё
  if (test && job.test?.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, job.test.sleepMs);
  if (test && job.test?.crash) process.exit(1);
  if (test && job.test?.throw) throw new Error('тестовая ошибка копирования');
  db.exec('COMMIT');
  result.stats = {
    ms: Math.round(performance.now() - started),
    heapMb: Math.round(getHeapStatistics().total_heap_size / 1048576),
  };
  parentPort.postMessage({ result });
} catch (error) {
  if (db.inTransaction) db.exec('ROLLBACK');
  // ошибка данных (CopyDataError) — текст для человека как есть, прочее маршрут заменит общим текстом
  parentPort.postMessage({ error: error.message, known: error instanceof CopyDataError });
} finally {
  db.close();
}
