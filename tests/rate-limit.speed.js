// Предел частоты и очередь тяжёлых запросов (server/rate-limit.js): лавина тяжёлых не держит лёгкие, сверх предела —
// 429 с Retry-After, у одного клиента один тяжёлый (отчёт, выгрузка, импорт) и не больше трёх поисков разом,
// долгое ожидание — 503. Поиск — свой счётчик: отчёт не отключает поиск.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createRateLimit } from '../server/rate-limit.js';

const busy = ms => {
  const end = Date.now() + ms;
  while (Date.now() < end);
};

async function start(options) {
  const app = express();
  app.set('trust proxy', true);
  app.use(createRateLimit({ enabled: true, noLagTimer: true, ...options }));
  app.get('/api/me', (_req, res) => res.json({ ok: true }));
  app.get('/api/reports', (_req, res) => {
    busy(100); // тяжёлый синхронный запрос, как отчёт по большой базе
    res.json({ ok: true });
  });
  // поиск в отдельном потоке (server/search-thread.js): ответ приходит позже, основной поток свободен
  app.get('/api/search', async (_req, res) => {
    await new Promise(resolve => setTimeout(resolve, 150));
    res.json({ ok: true });
  });
  // поиск на доске: считается в основном потоке
  app.get('/api/deals', (_req, res) => {
    busy(20);
    res.json({ ok: true });
  });
  // долгий асинхронный тяжёлый запрос, как выгрузка CSV потоком
  app.get('/api/export/x.csv', async (_req, res) => {
    await new Promise(resolve => setTimeout(resolve, 200));
    res.json({ ok: true });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const get = async (path, who = 'a', ip = '10.0.0.1') => {
    const t = performance.now();
    const r = await fetch(base + path, { headers: { Cookie: `today_session=${who}`, 'X-Forwarded-For': ip } });
    await r.arrayBuffer();
    return { status: r.status, retry: r.headers.get('Retry-After'), ms: performance.now() - t };
  };
  return { server, get };
}

test('лёгкие запросы: 30 разом проходят, дальше 429 с Retry-After', async () => {
  const { server, get } = await start({});
  try {
    const all = await Promise.all(Array.from({ length: 40 }, () => get('/me')));
    const ok = all.filter(r => r.status === 200).length;
    assert.ok(ok >= 30 && ok <= 31, `прошло ${ok}`);
    const limited = all.filter(r => r.status === 429);
    assert.ok(limited.length >= 9);
    assert.ok(Number(limited[0].retry) >= 1);
    // другой пользователь со своего адреса — своё ведро
    assert.equal((await get('/me', 'b', '10.0.0.2')).status, 200);
  } finally {
    server.close();
  }
});

test('лавина тяжёлых: лёгкий запрос проходит между ними, а не после всех', async () => {
  const { server, get } = await start({ burst: 100, rps: 100 });
  try {
    const t0 = performance.now();
    // 10 тяжёлых от разных пользователей с разных адресов, по 100 мс каждый — вместе около секунды
    const heavy = Array.from({ length: 10 }, (_, i) => get('/reports?pipeline_ids=1', `u${i}`, `10.1.0.${i}`));
    await new Promise(resolve => setTimeout(resolve, 150));
    const light = await get('/me', 'light', '10.2.0.1');
    const done = await Promise.all(heavy);
    const total = performance.now() - t0;
    assert.ok(
      done.every(r => r.status === 200),
      'все тяжёлые выполнены',
    );
    assert.ok(total > 900, `тяжёлые шли по очереди: ${Math.round(total)} мс`);
    assert.ok(light.ms < 350, `лёгкий ждал ${Math.round(light.ms)} мс при ${Math.round(total)} мс тяжёлых`);
  } finally {
    server.close();
  }
});

test('один клиент: один тяжёлый разом, сверх — 429; долгое ожидание в очереди — 503', async () => {
  const { server, get } = await start({ burst: 100, rps: 100, heavyWaitMs: 250, heavyConcurrency: 1 });
  try {
    const mine = await Promise.all(Array.from({ length: 4 }, () => get('/export/x.csv', 'greedy')));
    const statuses = mine.map(r => r.status).sort();
    assert.deepEqual(statuses, [200, 429, 429, 429], `сверх одного — 429: ${statuses}`);
    // очередь общая: чужие выгрузки ждут, ждавшие дольше 250 мс — 503
    const others = await Promise.all(Array.from({ length: 4 }, (_, i) => get('/export/x.csv', `o${i}`, `10.3.0.${i}`)));
    assert.ok(
      others.some(r => r.status === 503),
      `ждавшие дольше 250 мс — 503: ${others.map(r => r.status)}`,
    );
    assert.ok(others.some(r => r.status === 200));
  } finally {
    server.close();
  }
});

test('поиск: свой счётчик — не больше трёх разом на сессию, чужой поиск в это время проходит', async () => {
  const { server, get } = await start({ burst: 100, rps: 100 });
  try {
    const mine = Array.from({ length: 10 }, () => get('/search?q=кедр', 'typist'));
    await new Promise(resolve => setTimeout(resolve, 30));
    const other = await get('/search?q=маяк', 'neighbour', '10.4.0.1');
    const statuses = (await Promise.all(mine)).map(r => r.status);
    assert.equal(statuses.filter(s => s === 200).length, 3, `в работе не больше трёх: ${statuses}`);
    assert.ok(
      statuses.filter(s => s !== 200).every(s => s === 429),
      `остальные — 429: ${statuses}`,
    );
    assert.equal(other.status, 200, 'чужой поиск не получил отказ');
  } finally {
    server.close();
  }
});

test('отчёт и поиск одной сессией разом: оба проходят — поиск на доске и /api/search не тяжёлые', async () => {
  const { server, get } = await start({ burst: 100, rps: 100 });
  try {
    const [report, search, board] = await Promise.all([
      get('/export/x.csv', 'same'),
      get('/search?q=кедр', 'same'),
      get('/deals?q=кедр&pipeline_id=1', 'same'),
    ]);
    assert.deepEqual([report.status, search.status, board.status], [200, 200, 200]);
  } finally {
    server.close();
  }
});
