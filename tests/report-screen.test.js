// Отчёт для экрана частями (все фильтры на сервере, автоподгрузка с запасом): в ответе экрану —
// первые строки брошенных, «Контроля» и сделок каждой причины отказа, общее число и счётчики фильтров «Контроля»;
// остальное — страницами с сервера по номеру ответа. Любая страница с любым фильтром — ровно то, что экран раньше
// вырезал сам из полного списка.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { computeReport, createReportTables } from '../server/reports.js';
import { SCREEN_PAGE, screenReport, rowsStore } from '../server/report-screen.js';

const page = bytes => JSON.parse(Buffer.from(bytes).toString('utf8'));

test('отчёт экрану: первая порция, счётчики фильтров, страницы с фильтрами как из полного списка', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-report-screen-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '6000', '--pipelines', '2', '--users', '6'],
    { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
  );
  const db = createDb(path);
  try {
    createReportTables(db);
    const pipelineIds = db.prepare("SELECT id FROM pipelines WHERE name LIKE 'Демо%'").pluck().all();
    const full = computeReport(db, { pipelineIds, from: '2000-01-01', to: '2026-12-31', abandonDays: 3 });
    assert.ok(full.abandoned.length > SCREEN_PAGE, `брошенных должно быть больше порции: ${full.abandoned.length}`);
    assert.ok(full.control.length > SCREEN_PAGE, `на контроле должно быть больше порции: ${full.control.length}`);
    const big = full.lost_reasons.items.find(x => x.deals.length > SCREEN_PAGE);
    assert.ok(big, 'у одной из причин отказа сделок больше порции');

    const { payload, lists } = screenReport(full, 'tok1');
    const screen = page(payload);
    assert.equal(screen.rows_token, 'tok1');
    assert.deepEqual(screen.abandoned, full.abandoned.slice(0, SCREEN_PAGE));
    assert.equal(screen.abandoned_total, full.abandoned.length);
    for (const [i, x] of full.lost_reasons.items.entries()) {
      assert.deepEqual(screen.lost_reasons.items[i].deals, x.deals.slice(0, SCREEN_PAGE));
      assert.equal(screen.lost_reasons.items[i].deals_total, x.deals.length);
    }
    // остальное в ответе — как было
    const { abandoned, control, lost_reasons, ...rest } = full;
    for (const [key, value] of Object.entries(rest)) assert.deepEqual(screen[key], value, key);
    void abandoned;
    void control;
    void lost_reasons;

    // «Контроль»: фильтры и этапы — как считал экран по полному списку (Reports.jsx ControlTab раньше)
    const modes = {
      no_task: c => c.no_task,
      overdue: c => c.overdue_count > 0,
      both: c => c.no_task || c.overdue_count > 0,
    };
    for (const [mode, keep] of Object.entries(modes)) {
      const list = full.control.filter(keep);
      const stages = [
        ...new Map(
          list.map(c => [c.stage_id, { id: c.stage_id, name: c.stage, order: c.stage_order, count: 0 }]),
        ).values(),
      ].sort((a, b) => a.order - b.order);
      for (const st of stages) st.count = list.filter(c => c.stage_id === st.id).length;
      assert.equal(screen.control_facets[mode].total, list.length, mode);
      assert.deepEqual(screen.control_facets[mode].stages, stages, mode);
    }
    assert.deepEqual(screen.control, full.control.slice(0, SCREEN_PAGE));

    // страницы с сервера: брошенные, причина отказа, «Контроль» с фильтром и этапом
    const store = rowsStore();
    store.remember('tok1', 7, lists);
    const get = query => page(store.page('tok1', 7, query));
    assert.deepEqual(get({ list: 'abandoned', offset: SCREEN_PAGE, limit: SCREEN_PAGE }), {
      items: full.abandoned.slice(SCREEN_PAGE, SCREEN_PAGE * 2),
      total: full.abandoned.length,
    });
    assert.deepEqual(get({ list: 'reason', reason: big.reason, offset: 50, limit: 120 }), {
      items: big.deals.slice(50, 170),
      total: big.deals.length,
    });
    for (const [mode, keep] of Object.entries(modes)) {
      const list = full.control.filter(keep);
      assert.deepEqual(get({ list: 'control', mode, offset: 10, limit: 300 }), {
        items: list.slice(10, 310),
        total: list.length,
      });
      const stage = list[0].stage_id;
      const inStage = list.filter(c => c.stage_id === stage);
      assert.deepEqual(get({ list: 'control', mode, stage, offset: 0, limit: 50 }), {
        items: inStage.slice(0, 50),
        total: inStage.length,
      });
    }
    // чужой номер ответа и чужой сотрудник — нет страницы
    assert.equal(store.page('нет', 7, { list: 'abandoned', offset: 0, limit: 10 }), null);
    assert.equal(store.page('tok1', 8, { list: 'abandoned', offset: 0, limit: 10 }), null);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('маршруты: /api/reports?parts=1 частями, страницы /api/report-rows, чужой номер ответа — 410', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-report-screen-api-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '3000', '--pipelines', '1', '--users', '6'],
    { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
  );
  Object.assign(process.env, { DATABASE_PATH: path, UPLOAD_DIR: join(dir, 'uploads'), NODE_ENV: 'test' });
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
    const admin = await enter('load01@load.test'),
      other = await enter('load02@load.test');
    const get = async (path, cookie = admin) => {
      const r = await fetch(base + path, { headers: { Cookie: cookie } });
      return { status: r.status, data: await r.json() };
    };
    const pipeline = db.prepare("SELECT id FROM pipelines WHERE name LIKE 'Демо%'").pluck().get();
    const query = `/reports?pipeline_ids=${pipeline}&from=2000-01-01&to=2026-12-31&abandon_days=3`;
    const full = (await get(query)).data;
    const parts = (await get(query + '&parts=1')).data;
    assert.ok(parts.rows_token);
    assert.equal(parts.abandoned_total, full.abandoned.length);
    assert.deepEqual(parts.abandoned, full.abandoned.slice(0, SCREEN_PAGE));
    assert.equal(parts.managers.length, full.managers.length);
    const rows = (await get(`/report-rows?token=${parts.rows_token}&list=abandoned&offset=${SCREEN_PAGE}`)).data;
    assert.deepEqual(rows.items, full.abandoned.slice(SCREEN_PAGE, SCREEN_PAGE * 2));
    const overdue = full.control.filter(c => c.overdue_count > 0);
    const page = (await get(`/report-rows?token=${parts.rows_token}&list=control&mode=overdue&offset=0&limit=30`)).data;
    assert.deepEqual(page, { items: overdue.slice(0, 30), total: overdue.length });
    assert.equal((await get(`/report-rows?token=${parts.rows_token}&list=abandoned`, other)).status, 410);
    assert.equal((await get('/report-rows?token=нет&list=abandoned')).status, 410);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
