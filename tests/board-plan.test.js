// Доска на большой базе (скорость): колонки считаются по этапам воронки через индекс, без перебора всех
// сделок базы; первые карточки колонки берутся из индекса порядка доски. Ответ тот же: per=3 — первые три карточки
// колонки при per=200, числа и суммы не зависят от per.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('доска: план запроса без перебора сделок и тот же ответ при любом per', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-board-plan-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '900', '--pipelines', '3', '--users', '12'],
    {
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: 'pipe',
    },
  );
  process.env.DATABASE_PATH = path;
  process.env.UPLOAD_DIR = join(dir, 'uploads');
  process.env.NODE_ENV = 'test';
  const { app, db } = await import('../server/index.js');
  const { dealQuery } = await import('../server/deal-query.js');
  const { boardSql } = await import('../server/deal-board.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const login = async email => {
      const r = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'load-test-only' }),
      });
      assert.equal(r.status, 200);
      return r.headers.get('set-cookie').split(';')[0];
    };
    const pipes = db
      .prepare(
        'SELECT s.pipeline_id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.deleted_at IS NULL GROUP BY 1 ORDER BY COUNT(*) DESC',
      )
      .pluck()
      .all();
    for (const email of ['load01@load.test', 'load10@load.test']) {
      const cookie = await login(email);
      const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      // «только свои» — по роли (прежних столбцов прав больше нет)
      const ownOnly = db.prepare('SELECT deal_scope FROM roles WHERE id=?').pluck().get(user.role_id) === 'own';
      for (const query of [
        `pipeline_id=${pipes[0]}`,
        'pipeline_id=all',
        `pipeline_id=${pipes[1]}&sort=name&dir=desc`,
      ]) {
        const get = async per =>
          await (await fetch(`${base}/deals/board?${query}&per=${per}`, { headers: { Cookie: cookie } })).json();
        const full = await get(200),
          short = await get(3);
        assert.ok(full.count > 0, `${email} ${query}: доска пустая, проверка ничего не значит`);
        assert.equal(short.count, full.count);
        assert.equal(short.amount, full.amount);
        assert.deepEqual(
          short.stages.map(s => [s.id, s.count, s.amount]),
          full.stages.map(s => [s.id, s.count, s.amount]),
        );
        for (const [i, column] of short.stages.entries())
          assert.deepEqual(
            column.items.map(d => d.id),
            full.stages[i].items.slice(0, 3).map(d => d.id),
            `${email} ${query}: колонка ${column.id}`,
          );
        if (ownOnly)
          for (const column of full.stages) for (const deal of column.items) assert.equal(deal.owner_id, user.id);
      }
      // план: этапы — снаружи, сделки — поиском по индексу этапа; в порядке доски — без временного дерева сортировки
      const req = { user, query: { pipeline_id: String(pipes[0]) } };
      const query = dealQuery(req, { board: true });
      const sql = boardSql(query);
      const plan = (text, params) =>
        db
          .prepare('EXPLAIN QUERY PLAN ' + text)
          .all(params)
          .map(r => r.detail)
          .join(' | ');
      const stage = db.prepare('SELECT id FROM stages WHERE pipeline_id=? LIMIT 1').pluck().get(pipes[0]);
      const groups = plan(sql.groups, query.params);
      const items = plan(sql.items, { ...query.params, boardStage: stage, per: 50 });
      assert.doesNotMatch(groups, /SCAN d\b/, `${email}: числа колонок перебирают все сделки: ${groups}`);
      assert.match(groups, /SEARCH d USING (COVERING )?INDEX/, groups);
      assert.doesNotMatch(items, /SCAN d\b/, `${email}: карточки перебирают все сделки: ${items}`);
      assert.doesNotMatch(items, /TEMP B-TREE/, `${email}: карточки сортируются во временном дереве: ${items}`);
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
