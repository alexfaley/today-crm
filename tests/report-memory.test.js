// Память отчёта (скорость): отчёт по всем воронкам за всю историю считается в потоке с пределом памяти
// (server/heavy-pool.js). На 20 000 сделок в 25 воронках прежний расчёт (объект на каждую запись истории, строки
// дат, массивы событий у каждой сделки) не помещался в 64 МБ; компактный — помещается в 32. Сторож — предел 48 МБ.
// Цифры отчёта проверяют tests/reports.test.js и tests/report-*.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createDb } from '../server/db.js';
import { createReportTables } from '../server/reports.js';

test('отчёт по всем воронкам на 20 000 сделок помещается в поток на 48 МБ', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-report-memory-'));
  const path = join(dir, 'crm.db');
  try {
    execFileSync(
      process.execPath,
      ['scripts/seed-scale.mjs', path, '--deals', '20000', '--pipelines', '25', '--users', '10'],
      { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
    );
    const db = createDb(path);
    createReportTables(db);
    // «Сравнение» раньше не помещалось в те же 48 МБ даже без переписки.
    const ids = db.prepare("SELECT id FROM pipelines WHERE name LIKE 'Демо%'").pluck().all();
    db.close();
    const compared = await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('../server/heavy-worker.js', import.meta.url), {
        workerData: {
          path,
          job: { kind: 'compare', args: { pipelineIds: ids, from: '2000-01-01', to: '2026-12-15' } },
        },
        resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 16 },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    assert.equal(compared.error, undefined);
    assert.equal(compared.result.managers.length, 10);
    const script = join(dir, 'report-worker.mjs');
    writeFileSync(
      script,
      `import { workerData, parentPort } from 'node:worker_threads';
const { default: Database } = await import(workerData.sqlite);
const { computeReport } = await import(workerData.module);
const db = new Database(workerData.path, { readonly: true });
const pipelineIds = db.prepare("SELECT id FROM pipelines WHERE name LIKE 'Демо%'").pluck().all();
const report = computeReport(db, { pipelineIds, from: '2000-01-01', to: '2026-12-01' });
parentPort.postMessage({ bytes: new TextEncoder().encode(JSON.stringify(report)).length, deals: report.funnel.length });`,
    );
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(script, {
        workerData: {
          path,
          module: new URL('../server/reports.js', import.meta.url).href,
          sqlite: import.meta.resolve('better-sqlite3'),
        },
        resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 16 },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    assert.ok(result.bytes > 100000, 'отчёт должен быть непустым');
    assert.ok(result.deals > 25, 'в воронке отчёта — этапы всех 25 воронок');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
