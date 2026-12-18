// Поток записи загрузки (server/import-pool.js): своё подключение к базе на запись, один расчёт и
// выход. Права не считает: допуск (grant) приходит данными из основного потока. Плану — транзакция и откат, применению —
// транзакция и фиксация; ошибка или падение потока оставляют транзакцию незавершённой, SQLite откатывает её при закрытии.
import { parentPort, workerData } from 'node:worker_threads';
import { getHeapStatistics } from 'node:v8';
import Database from 'better-sqlite3';
import { mmapBytes } from './db.js';
import { registerImportFunctions } from './import/db-functions.js';
import { computePlan } from './import/run.js';
import { markApplied, readRows } from './import/plans.js';

const { path, test, job } = workerData;
const { kind, planId, settings, grant, columns, rowsCount, apply, expect: expected } = job;

const started = performance.now();
// план — подключение только на чтение: записать оно ничего не может, блокировки записи у него нет
const db = new Database(path, { readonly: !apply });
db.pragma('busy_timeout = 30000');
db.pragma('foreign_keys = ON');
db.pragma(`mmap_size = ${mmapBytes()}`);
registerImportFunctions(db, { actor: grant.userId, quiet: kind === 'new_deals' });

try {
  // строки плана пачками по номерам: строка i плана — rows[i-1]
  const rows = [];
  while (rows.length < rowsCount) {
    const chunk = readRows(db, planId, rows.length, 1000);
    if (!chunk.length) break;
    for (const { row } of chunk) rows.push(row);
  }
  const hooks = {};
  // только для тестов пула: подержать транзакцию или упасть, не завершив её
  if (test && job.test)
    hooks.afterEngine = () => {
      if (job.test.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, job.test.sleepMs);
      if (job.test.crash) process.exit(1);
      if (job.test.throw) throw new Error('тестовая ошибка расчёта');
    };
  const result = computePlan({
    db,
    kind,
    planId,
    settings,
    grant,
    rows,
    columns,
    apply,
    ...hooks,
    // применение: числа те же, что в плане; расхождение — откат (кто-то менял базу между планом и применением)
    verify:
      apply && expected
        ? r =>
            JSON.stringify(r.summary) === JSON.stringify(expected)
              ? null
              : 'База изменилась после плана, постройте план заново'
        : undefined,
    beforeCommit: apply
      ? (_db, r) => markApplied(db, planId, { summary: r.summary, warnings: r.warnings, samples: r.samples })
      : undefined,
  });
  // замер потока: время расчёта и куча к концу (она растёт до предела, поэтому близка к пику); значений таблицы тут нет
  result.stats = {
    ms: Math.round(performance.now() - started),
    heapMb: Math.round(getHeapStatistics().total_heap_size / 1048576),
  };
  parentPort.postMessage({ result });
} catch (error) {
  if (db.inTransaction) db.exec('ROLLBACK');
  parentPort.postMessage({ error: error.message });
} finally {
  db.close();
}
