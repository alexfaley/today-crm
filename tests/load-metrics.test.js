import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerLoadMetrics } from '../server/load-metrics.js';

// вход подменён заголовком: здесь проверяется сам модуль замеров, настоящий вход — в tests/load-run.test.js
const fakeAuth = (req, res, next) => {
  const role = req.get('x-role');
  if (!role) return res.status(401).json({ error: 'Нужен вход' });
  req.user = { role };
  next();
};
const fakeAdmin = (req, res, next) =>
  req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Нужны права администратора' });

const start = async enabled => {
  const app = express();
  registerLoadMetrics(app, { enabled, guard: [fakeAuth, fakeAdmin], stats: () => ({ running: 0, queued: 0 }) });
  app.get('/api/deals', (req, res) => res.json([]));
  app.get('/api/deals/:id', (req, res) => res.json({ id: req.params.id }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, role) => fetch(base + path, { headers: role ? { 'x-role': role } : {} });
  return { server, base, get };
};

test('замеры: без LOAD_METRICS маршрута нет', async () => {
  const { server, get } = await start(false);
  try {
    assert.equal((await get('/api/_load/metrics', 'admin')).status, 404);
  } finally {
    server.close();
  }
});

test('замеры: администратору — время по шаблонам маршрутов, задержка, память, процессор, очередь', async () => {
  const { server, get, base } = await start(true);
  try {
    await get('/api/deals');
    await get('/api/deals');
    await get('/api/deals/17');
    await get('/api/deals/18');
    const r = await get('/api/_load/metrics', 'admin');
    assert.equal(r.status, 200);
    const m = await r.json();
    assert.equal(m.routes['GET /api/deals'].n, 2);
    assert.equal(m.routes['GET /api/deals/:id'].n, 2);
    for (const key of ['n', 'p50', 'p95', 'p99', 'max']) assert.equal(typeof m.routes['GET /api/deals'][key], 'number');
    for (const key of ['p50', 'p99', 'max']) assert.equal(typeof m.lag[key], 'number');
    for (const key of ['rss_mb', 'heap_mb', 'cpu_user_ms', 'cpu_system_ms']) assert.equal(typeof m[key], 'number');
    assert.deepEqual(m.heavy, { running: 0, queued: 0 });
    assert.equal(m.routes['GET /api/_load/metrics'], undefined);

    const reset = await fetch(base + '/api/_load/reset', { method: 'POST', headers: { 'x-role': 'admin' } });
    assert.equal(reset.status, 200);
    const after = await (await get('/api/_load/metrics', 'admin')).json();
    assert.deepEqual(after.routes, {});
  } finally {
    server.close();
  }
});

test('замеры: сотруднику нельзя', async () => {
  const { server, get } = await start(true);
  try {
    assert.equal((await get('/api/_load/metrics', 'member')).status, 403);
    assert.equal((await get('/api/_load/metrics')).status, 401);
  } finally {
    server.close();
  }
});
