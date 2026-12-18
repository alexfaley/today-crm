// Поток поиска (скорость): пока считается поиск, основной поток отвечает остальным; поток упал — 503
// и следующий поиск в новом потоке; ждущих слишком много — 503 с Retry-After; новый поиск вытесняет ждущий только
// из той же вкладки (X-Tab), у сотрудника не больше шести ждущих. Ответ поиска сверяет
// tests/search-speed.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('поток поиска: сервер не ждёт, падение, очередь', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-search-thread-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '300', '--pipelines', '1', '--users', '3'],
    {
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: 'pipe',
    },
  );
  Object.assign(process.env, {
    DATABASE_PATH: path,
    UPLOAD_DIR: join(dir, 'uploads'),
    NODE_ENV: 'test',
    SEARCH_WAITING: '7',
  });
  const { app, db } = await import('../server/index.js');
  const { searchThreadStats } = await import('../server/search-thread.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'load01@load.test', password: 'load-test-only' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const get = (path, as = cookie, tab) =>
      fetch(base + path, { headers: { Cookie: as, ...(tab ? { 'X-Tab': tab } : {}) } });
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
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
    const second = await enter('load02@load.test'),
      third = await enter('load03@load.test');
    const deal = db.prepare('SELECT id FROM deals LIMIT 1').pluck().get();
    const word = db
      .prepare('SELECT name FROM companies LIMIT 1')
      .pluck()
      .get()
      .match(/«([^-]+)-/)[1];
    assert.ok((await (await get(`/search?q=${encodeURIComponent(word)}`)).json()).totals.companies > 0);
    await get(`/deals/${deal}`);

    // новая сделка находится сразу: правка основного потока видна потоку поиска
    const stage = db.prepare('SELECT id FROM stages LIMIT 1').pluck().get();
    for (let i = 0; i < 20; i++) {
      const name = `Свежесделка ${i} ${Date.now()}`;
      const created = await fetch(base + '/deals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name, stage_id: stage }),
      });
      assert.ok(created.ok, await created.clone().text());
      const found = await (await get(`/search?q=${encodeURIComponent(name)}`)).json();
      assert.equal(found.totals.deals, 1, `${i}: новая сделка не нашлась`);
    }

    // поток занят поиском на 400 мс — карточка сделки отвечает сразу
    const slow = get('/search?q=__sleep__400');
    await new Promise(resolve => setTimeout(resolve, 50));
    const t0 = performance.now();
    assert.equal((await get(`/deals/${deal}`)).status, 200);
    assert.ok(performance.now() - t0 < 100, `карточка ждала поиск: ${Math.round(performance.now() - t0)} мс`);
    assert.equal((await slow).status, 200);

    // новый поиск того же сотрудника заменяет его прежний, ещё не начатый: прежние — 409, последний — ответ
    const running = get('/search?q=__sleep__300');
    await new Promise(resolve => setTimeout(resolve, 30));
    const typed = [];
    for (const text of ['Ке', 'Кед', word]) {
      typed.push(get(`/search?q=${encodeURIComponent(text)}`));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(
      (await Promise.all(typed)).map(r => r.status),
      [409, 409, 200],
    );
    assert.equal((await running).status, 200);

    // другая вкладка того же сотрудника и агент MCP (без X-Tab) не вытесняют друг друга; та же вкладка — вытесняет
    // (подсказки браузера и поиск агента под одним сотрудником получали 409)
    const held = get('/search?q=__sleep__300');
    await pause(30);
    const q = `/search?q=${encodeURIComponent(word)}`;
    const sideBySide = [get(q, cookie, 'tab1'), get(q, cookie, 'tab2'), get(q)];
    await pause(10);
    const sameTab = get(q, cookie, 'tab1');
    assert.deepEqual(
      (await Promise.all([...sideBySide, sameTab])).map(r => r.status),
      [409, 200, 200, 200],
    );
    assert.equal((await held).status, 200);

    // ждущих одного сотрудника не больше шести: седьмая вкладка вытесняет самый старый поиск
    const holding = get('/search?q=__sleep__300');
    await pause(30);
    const tabs = [];
    for (const tab of ['t1', 't2', 't3', 't4', 't5', 't6', 't7']) {
      tabs.push(get(q, cookie, tab));
      await pause(10);
    }
    assert.deepEqual(
      (await Promise.all(tabs)).map(r => r.status),
      [409, 200, 200, 200, 200, 200, 200],
    );
    assert.equal((await holding).status, 200);

    // ждущих больше семи — 503 с Retry-After (поиски разных сотрудников и вкладок не заменяют друг друга)
    const busyNow = get('/search?q=__sleep__300');
    await pause(30);
    const queued = [
      get('/search?q=__sleep__20', second),
      get('/search?q=__sleep__20', third),
      ...['w1', 'w2', 'w3', 'w4', 'w5'].map(tab => get('/search?q=__sleep__20', cookie, tab)),
    ];
    await pause(30);
    const busy = await get(q, cookie, 'w6');
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get('retry-after'), '2');
    for (const r of await Promise.all([busyNow, ...queued])) assert.equal(r.status, 200);

    // поток упал — 503, следующий поиск в новом потоке
    const before = searchThreadStats().restarts;
    assert.equal((await get('/search?q=__crash__')).status, 503);
    assert.equal(searchThreadStats().restarts, before + 1);
    assert.ok((await (await get(`/search?q=${encodeURIComponent(word)}`)).json()).totals.companies > 0);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
