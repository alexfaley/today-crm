// Публичное демо показывает чек-листы в задачах: scripts/public-demo.mjs строит базу
// из seed-reports-demo.mjs и demo-life.mjs, пункты ставит demo-life.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

test(
  'публичное демо: минимум три открытые задачи с пунктами, часть отмечена с именем и датой',
  { timeout: 120000 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'today-crm-demo-checklists-'));
    try {
      const dbPath = join(dir, 'demo.db');
      for (const script of ['scripts/seed-reports-demo.mjs', 'scripts/demo-life.mjs']) {
        const r = spawnSync(process.execPath, [script, dbPath], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
      }
      const db = new Database(dbPath, { readonly: true });
      const tasks = db
        .prepare(
          `SELECT t.id, COUNT(*) total, SUM(ci.done_at IS NOT NULL) done,
                SUM(ci.done_at IS NOT NULL AND ci.done_by IS NOT NULL) signed
         FROM task_checklist_items ci
         JOIN tasks t ON t.id=ci.task_id
         JOIN deals d ON d.id=t.deal_id
         JOIN stages s ON s.id=d.stage_id
         WHERE t.completed_at IS NULL AND t.deleted_at IS NULL AND d.deleted_at IS NULL AND s.kind='active'
         GROUP BY t.id`,
        )
        .all();
      db.close();
      assert.ok(tasks.length >= 3, `открытых задач с пунктами: ${tasks.length}`);
      assert.ok(
        tasks.some(task => task.done > 0 && task.done < task.total),
        'есть задача, где отмечена только часть пунктов',
      );
      for (const task of tasks) assert.equal(task.signed, task.done, `задача ${task.id}: у отметки есть кто и когда`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
