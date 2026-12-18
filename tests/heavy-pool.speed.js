// Пул потоков для отчётов (скорость): отчёт считается в отдельном потоке со своим подключением к базе
// и пределом памяти. Результат тот же, что у расчёта в основном потоке; правка видна следующему отчёту; пока поток
// занят, сервер отвечает остальным; поток упал — 503 и новый поток; очередь полна — 503 с Retry-After.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('пул отчётов: тот же результат, свежие данные, сервер не ждёт, падение и очередь', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-heavy-pool-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '800', '--pipelines', '2', '--users', '8'],
    { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
  );
  Object.assign(process.env, {
    DATABASE_PATH: path,
    UPLOAD_DIR: join(dir, 'uploads'),
    NODE_ENV: 'test',
    HEAVY_POOL_SIZE: '1',
    HEAVY_POOL_WAITING: '3',
  });
  const { app, db } = await import('../server/index.js');
  const { runHeavy, heavyPoolStats, HeavyBusyError, HeavyFailedError } = await import('../server/heavy-pool.js');
  const { computeReport } = await import('../server/reports.js');
  const { computeCompare } = await import('../server/report-compare.js');
  const { computeDay } = await import('../server/report-day.js');
  const { INTEGRATION_VISIBILITY: FULL } = await import('../server/access/policy.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const pipelineIds = db.prepare("SELECT id FROM pipelines WHERE name LIKE 'Демо%' ORDER BY id").pluck().all();
    const manager = db.prepare("SELECT id FROM users WHERE email='load08@load.test'").pluck().get();
    const now = Date.now(),
      day = ms => new Date(ms).toISOString().slice(0, 10);
    const args = { pipelineIds, from: day(now - 180 * 86400000), to: day(now), now };

    // тот же результат у администратора и у менеджера «только свои» (права приходят готовыми — ownerIds)
    assert.deepEqual(await runHeavy('report', args), computeReport(db, args));
    const own = { ...args, ownerIds: [manager] };
    const mine = await runHeavy('report', own);
    assert.deepEqual(mine, computeReport(db, own));
    assert.ok(mine.managers.length > 0);
    for (const m of mine.managers) assert.equal(m.id, manager, 'в отчёте менеджера — чужой менеджер');
    assert.deepEqual(
      await runHeavy('compare', { ...args, managerIds: [manager] }),
      computeCompare(db, { ...args, managerIds: [manager] }),
    );
    assert.deepEqual(
      await runHeavy('day', { ownerId: manager, pipelineIds, now, vis: FULL }),
      computeDay(db, { ownerId: manager, pipelineIds, now, vis: FULL }),
    );

    // для маршрута поток отдаёт готовые байты JSON (без копии объекта и без JSON.stringify в основном потоке):
    // весь отчёт или только сделки за цифрой; неизвестная цифра — null
    const bytes = await runHeavy('report', args, { json: 'all' });
    assert.ok(Buffer.isBuffer(bytes));
    assert.deepEqual(JSON.parse(bytes.toString('utf8')), JSON.parse(JSON.stringify(computeReport(db, args))));
    const drill = await runHeavy('report', { ...args, drill: 'm.all.leads' }, { json: 'drill' });
    assert.deepEqual(
      JSON.parse(drill.toString('utf8')),
      JSON.parse(JSON.stringify(computeReport(db, { ...args, drill: 'm.all.leads' }).drill)),
    );
    assert.equal(await runHeavy('report', { ...args, drill: 'нет.такой' }, { json: 'drill' }), null);

    // правка через основное подключение видна следующему отчёту потока
    const before = await runHeavy('report', args);
    const deal = db
      .prepare("SELECT d.id,s.pipeline_id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.kind='active' LIMIT 1")
      .get();
    const won = db
      .prepare("SELECT id FROM stages WHERE pipeline_id=? AND kind='won' LIMIT 1")
      .pluck()
      .get(deal.pipeline_id);
    db.prepare('UPDATE deals SET stage_id=? WHERE id=?').run(won, deal.id);
    const after = await runHeavy('report', args);
    assert.notDeepEqual(after, before);
    assert.deepEqual(after, computeReport(db, args));

    // пока поток занят, карточка сделки отвечает быстро
    const login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'load01@load.test', password: 'load-test-only' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    await fetch(`${base}/deals/${deal.id}`, { headers: { Cookie: cookie } });
    const busy = runHeavy('sleep', { ms: 300 });
    const t0 = performance.now();
    assert.equal((await fetch(`${base}/deals/${deal.id}`, { headers: { Cookie: cookie } })).status, 200);
    assert.ok(performance.now() - t0 < 50, `карточка ждала отчёт: ${Math.round(performance.now() - t0)} мс`);
    await busy;

    // поток упал — ошибка запросу, следующий расчёт в новом потоке
    await assert.rejects(runHeavy('crash', {}), HeavyFailedError);
    assert.deepEqual(await runHeavy('report', args), computeReport(db, args));
    assert.equal(heavyPoolStats().restarts, 1);
    // поток отчёта живёт один расчёт: память отчёта возвращается сразу, а не держится до предела потока
    for (let i = 0; i < 50 && heavyPoolStats().threads > 0; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(heavyPoolStats().threads, 0, 'поток остался жить после расчёта');

    // очередь полна: 1 считается + 3 ждут, пятый — отказ; маршрут отвечает 503 с Retry-After
    const jobs = [1, 2, 3, 4].map(() => runHeavy('sleep', { ms: 200 }));
    await assert.rejects(runHeavy('sleep', { ms: 1 }), HeavyBusyError);
    const reply = await fetch(`${base}/reports?pipeline_ids=${pipelineIds.join(',')}&from=${args.from}&to=${args.to}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(reply.status, 503);
    assert.equal(reply.headers.get('retry-after'), '2');
    await Promise.all(jobs);
    const ok = await fetch(`${base}/reports?pipeline_ids=${pipelineIds.join(',')}&from=${args.from}&to=${args.to}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(ok.status, 200);
    assert.ok((await ok.json()).managers);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
