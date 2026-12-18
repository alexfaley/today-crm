// Публичное демо показывает группы воронок и избранное: scripts/demo-groups.mjs на демо-базе
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

test('демо: группа «НАПРАВЛЕНИЯ» из трёх воронок после двух демо-воронок, избранное гостя', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-demo-groups-'));
  try {
    const dbPath = join(dir, 'demo.db');
    const run = (script, ...args) => {
      const r = spawnSync(process.execPath, [script, dbPath, ...args], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    run('scripts/seed-reports-demo.mjs');
    run('scripts/demo-groups.mjs');
    const db = new Database(dbPath, { readonly: true });
    const groups = db.prepare('SELECT * FROM pipeline_groups').all();
    assert.equal(groups.length, 1);
    assert.equal(groups[0].name, 'НАПРАВЛЕНИЯ');
    const order = db.prepare('SELECT name,group_id,sort_order FROM pipelines ORDER BY sort_order').all();
    assert.deepEqual(
      order.map(p => p.name).slice(0, 2),
      ['ДЕМО: ВХОДЯЩИЕ ЗАЯВКИ', 'ДЕМО: ИСХОДЯЩИЙ АУТРИЧ'],
      'первые две — прежние демо-воронки',
    );
    assert.equal(order.filter(p => p.group_id === groups[0].id).length, 3);
    assert.equal(groups[0].sort_order, 2, 'группа сразу после демо-воронок');
    assert.ok(
      db
        .prepare('SELECT COUNT(*) n FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE p.group_id IS NOT NULL')
        .get().n >= 9,
      'у воронок группы есть этапы',
    );
    db.close();
    // избранное гостя ставит public-demo.mjs функцией из того же модуля
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('демо: favoriteDemo отмечает гостю входящие заявки и выставку', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-demo-fav-'));
  try {
    const dbPath = join(dir, 'demo.db');
    for (const script of ['scripts/seed-reports-demo.mjs', 'scripts/demo-groups.mjs'])
      assert.equal(spawnSync(process.execPath, [script, dbPath]).status, 0);
    const { createDb } = await import('../server/db.js');
    const { favoriteDemo } = await import('../scripts/demo-groups.mjs');
    const db = createDb(dbPath);
    const guest = db
      .prepare("INSERT INTO users (name,email,password_hash) VALUES ('Гость','g@demo.example','x')")
      .run().lastInsertRowid;
    favoriteDemo(db, guest);
    const names = db
      .prepare(
        'SELECT p.name FROM pipeline_favorites f JOIN pipelines p ON p.id=f.pipeline_id WHERE f.user_id=? ORDER BY f.sort_order',
      )
      .all(guest)
      .map(r => r.name);
    assert.deepEqual(names, ['ДЕМО: ВХОДЯЩИЕ ЗАЯВКИ', 'ВЫСТАВКИ']);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
