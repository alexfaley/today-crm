// Поиск и тяжёлые запросы на сервере с включённым пределом частоты: 10 поисков разом одной
// сессией — в работе не больше трёх, остальные 429 или заменены новым (409); чужая сессия в это время ищет без 503;
// отчёт и поиск на доске одной сессией разом проходят оба (поиск — свой счётчик, у отчёта — один тяжёлый на клиента).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('предел частоты: поиски одной сессии, чужой поиск, отчёт вместе с поиском на доске', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-search-limits-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '600', '--pipelines', '1', '--users', '3'],
    { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
  );
  Object.assign(process.env, {
    DATABASE_PATH: path,
    UPLOAD_DIR: join(dir, 'uploads'),
    NODE_ENV: 'test',
    RATE_LIMIT: 'on',
  });
  const { app, db } = await import('../server/index.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const enter = async email =>
      (
        await fetch(base + '/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: 'load-test-only' }),
        })
      ).headers
        .get('set-cookie')
        .split(';')[0];
    const mine = await enter('load01@load.test'),
      neighbour = await enter('load02@load.test');
    const get = async (path, cookie) => {
      const r = await fetch(base + path, { headers: { Cookie: cookie } });
      await r.arrayBuffer();
      return r.status;
    };
    const word = db
      .prepare('SELECT name FROM companies LIMIT 1')
      .pluck()
      .get()
      .match(/«([^-]+)-/)[1];

    const burst = Array.from({ length: 10 }, (_, i) => get(`/search?q=${encodeURIComponent(`${word} ${i}`)}`, mine));
    const other = await get(`/search?q=${encodeURIComponent(word)}`, neighbour);
    const statuses = await Promise.all(burst);
    // выполнено не больше трёх: прежние поиски заменены новым (409) или не допущены (429)
    const done = statuses.filter(s => s === 200);
    assert.ok(done.length >= 1 && done.length <= 3, `выполнено от одного до трёх: ${statuses}`);
    assert.ok(
      statuses.every(s => [200, 409, 429].includes(s)),
      `только ответ, замена или 429: ${statuses}`,
    );
    assert.equal(other, 200, 'чужая сессия ищет без отказа');

    const pipeline = db.prepare('SELECT id FROM pipelines ORDER BY id DESC LIMIT 1').pluck().get();
    const day = ms => new Date(ms).toISOString().slice(0, 10);
    const [report, board] = await Promise.all([
      get(`/reports?pipeline_ids=${pipeline}&from=${day(Date.now() - 30 * 86400000)}&to=${day(Date.now())}`, mine),
      get(`/deals/board?pipeline_id=${pipeline}&per=50&q=${encodeURIComponent(word)}`, mine),
    ]);
    assert.deepEqual([report, board], [200, 200], 'отчёт и поиск на доске одной сессией');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
