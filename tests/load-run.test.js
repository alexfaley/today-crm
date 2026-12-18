import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('нагрузка: виртуальные менеджеры входят, работают и забирают замеры сервера', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-load-run-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '300', '--pipelines', '2', '--users', '6'],
    {
      stdio: 'pipe',
    },
  );
  process.env.DATABASE_PATH = path;
  process.env.UPLOAD_DIR = join(dir, 'uploads');
  process.env.NODE_ENV = 'test';
  process.env.LOAD_METRICS = '1';
  const { app } = await import('../server/index.js');
  const { runLoad } = await import('../scripts/load/run.mjs');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const result = await runLoad({
      base: `http://127.0.0.1:${server.address().port}`,
      users: 3,
      heavy: 1,
      minutes: 0.1,
      warmup: 0,
      think: [50, 150],
    });
    for (const action of ['board', 'search', 'deal', 'tasks']) {
      assert.ok(result.summary[action]?.ok > 0, `действие ${action} не выполнялось`);
    }
    assert.ok(result.summary.heavy_report?.ok > 0, 'тяжёлый отчёт не строился');
    for (const [action, s] of Object.entries(result.summary)) {
      assert.equal(s.s5xx, 0, `${action}: ошибки сервера`);
      assert.equal(s.s4xx, 0, `${action}: ошибки запроса`);
    }
    assert.ok(result.server.routes['GET /api/deals/board'].n > 0);
    assert.equal(typeof result.server.rss_mb, 'number');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
