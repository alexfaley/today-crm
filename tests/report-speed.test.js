// Отчёты на большой базе (скорость): номера сделок воронки не вставляются в текст SQL (разбор запроса
// с 8 000 номеров стоил ~0,2 с на каждую таблицу), история, переписка, задачи и примечания сделок читаются по индексу
// сделки, без перебора таблиц. Цифры отчётов проверяют tests/reports.test.js и tests/report-*.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { computeReport, createReportTables } from '../server/reports.js';
import { computeCompare } from '../server/report-compare.js';
import { computeDay, computeTeam } from '../server/report-day.js';
import { INTEGRATION_VISIBILITY as FULL } from '../server/access/policy.js';

test('отчёты: SQL без списков номеров и без перебора таблиц сделок', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-report-speed-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '1500', '--pipelines', '2', '--users', '8'],
    { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
  );
  const db = createDb(path);
  try {
    createReportTables(db);
    const ran = [];
    const prepare = db.prepare.bind(db);
    db.prepare = sql => {
      const statement = prepare(sql);
      for (const method of ['all', 'get', 'iterate']) {
        const call = statement[method].bind(statement);
        statement[method] = (...args) => {
          ran.push([sql, args]);
          return call(...args);
        };
      }
      return statement;
    };
    const pipelineIds = prepare('SELECT id FROM pipelines WHERE name LIKE ? ORDER BY id').pluck().all('Демо%');
    const owner = prepare("SELECT id FROM users WHERE email='load08@load.test'").pluck().get();
    const now = Date.now(),
      day = ms => new Date(ms).toISOString().slice(0, 10);
    const period = { from: day(now - 365 * 86400000), to: day(now) };
    computeReport(db, { pipelineIds, ...period });
    computeReport(db, { pipelineIds, ...period, ownerIds: [owner] });
    computeCompare(db, { pipelineIds, ...period });
    computeReport(db, { pipelineIds, ...period, tab: 'control' });
    computeTeam(db, { pipelineIds, userIds: [owner], vis: FULL });
    computeDay(db, { ownerId: owner, pipelineIds, vis: FULL });
    assert.ok(ran.length > 10, 'отчёты должны были выполнить запросы');
    const heavy = /\b(deals|deal_stage_history|deal_communications|tasks|notes)\b/;
    for (const [sql, args] of ran) {
      assert.doesNotMatch(sql, /\d+(\s*,\s*\d+){50,}/, `номера сделок в тексте SQL: ${sql.slice(0, 200)}`);
      if (!heavy.test(sql) || sql.startsWith('EXPLAIN ')) continue;
      const plan = prepare('EXPLAIN QUERY PLAN ' + sql)
        .all(...args)
        .map(row => row.detail)
        .join(' | ');
      if (sql.includes('FROM deal_stage_history WHERE deal_id IN'))
        assert.doesNotMatch(plan, /TEMP B-TREE/, `история сделок сортируется целиком: ${plan}`);
      assert.doesNotMatch(
        plan,
        /SCAN (d|deals|deal_stage_history|deal_communications|tasks|notes)\b/,
        `перебор таблицы: ${sql.slice(0, 200)}\n${plan}`,
      );
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
