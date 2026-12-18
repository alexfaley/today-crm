// Скорость загрузки таблиц: план 3000 строк и применение на базе с тысячами сделок — время и
// память потока ниже порога, чтение во время применения отвечает быстро. Пороги на машине разработчика (она быстрее боевого ядра примерно
// в 13 раз): применение 10 000 строк на ней ≤ 5 с, значит 3000 строк ≤ 1,5 с; в тесте запас вдвое. Полный замер на
// 200 000 сделок — scripts/load/import-times.mjs. Идёт в выпуск через npm run test:speed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('загрузка 3000 строк: план и применение в потоке быстрее порога, чтение не ждёт', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-import-speed-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '3000', '--pipelines', '2', '--users', '8'],
    {
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: 'pipe',
    },
  );
  Object.assign(process.env, { DATABASE_PATH: path, UPLOAD_DIR: join(dir, 'uploads'), NODE_ENV: 'test' });
  const { app, db } = await import('../server/index.js');
  const { importPool } = await import('../server/import-runtime.js');
  const { createPlan, addRows, getPlan } = await import('../server/import/plans.js');
  const { importGrant } = await import('../server/access/policy.js');
  const { parseSettings } = await import('../server/import/settings.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const memoryMb = Number(process.env.IMPORT_POOL_MEMORY_MB) || 128;
    const admin = db.prepare("SELECT id FROM users WHERE email='load01@load.test'").pluck().get();
    const login = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'load01@load.test', password: 'load-test-only' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const pipeline = db.prepare("SELECT id,name FROM pipelines WHERE name LIKE 'Демо%' ORDER BY id").get();
    const companies = db.prepare('SELECT name FROM companies ORDER BY id LIMIT 500').pluck().all();
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      Название: `Скорость ${i}`,
      Компания: i % 4 === 0 ? companies[i % companies.length] : `Компания скорости ${i}`,
      Имя: `Имя ${i}`,
      Телефон: `8903${String(1000000 + i)}`,
    }));
    const { settings } = parseSettings('new_deals', {
      pipeline: pipeline.name,
      deal_name: '{Название}',
      stage: 'Новые',
      company: { name: 'Компания' },
      contact: { name: 'Имя', phone: 'Телефон' },
    });
    const id = createPlan(db, admin, 'new_deals', settings);
    for (let i = 0; i < rows.length; i += 500) addRows(db, id, admin, rows.slice(i, i + 500));
    const job = {
      kind: 'new_deals',
      planId: id,
      settings,
      grant: importGrant({ user: { id: admin }, via: 'mcp' }),
      columns: JSON.parse(getPlan(db, id, admin).columns_json),
      rowsCount: rows.length,
      apply: false,
    };
    const t0 = performance.now();
    const plan = await importPool.run(job);
    const planMs = performance.now() - t0;
    assert.equal(plan.problemTotal, 0, JSON.stringify(plan.problems));
    assert.equal(plan.summary.сделок, 3000);
    assert.ok(planMs < 3000, `план: ${Math.round(planMs)} мс`);
    assert.ok(plan.stats.heapMb <= memoryMb, `куча потока ${plan.stats.heapMb} МБ при пределе ${memoryMb}`);

    const t1 = performance.now();
    const running = importPool.run({ ...job, apply: true, expect: plan.summary });
    const reads = [];
    let done = false;
    running.finally(() => (done = true));
    while (!done) {
      const t = performance.now();
      const r = await fetch(`${base}/api/deals?pipeline_id=${pipeline.id}&limit=100`, { headers: { Cookie: cookie } });
      await r.arrayBuffer();
      assert.equal(r.status, 200);
      reads.push(performance.now() - t);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const applied = await running;
    const applyMs = performance.now() - t1;
    assert.equal(applied.committed, true);
    assert.ok(applyMs < 3000, `применение: ${Math.round(applyMs)} мс`);
    assert.ok(applied.stats.heapMb <= memoryMb, `куча потока ${applied.stats.heapMb} МБ при пределе ${memoryMb}`);
    assert.ok(Math.max(...reads, 0) < 1000, `чтение во время применения: ${Math.round(Math.max(...reads))} мс`);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
