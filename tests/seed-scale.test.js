import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const seed = path =>
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '500', '--pipelines', '5', '--users', '10'],
    { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
  );

const withSeeded = fn => {
  const dir = mkdtempSync(join(tmpdir(), 'today-seed-scale-'));
  try {
    const path = join(dir, 'crm.db');
    seed(path);
    const db = new Database(path, { readonly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('большая база: сделки по воронкам с этапами успеха и отказа', () =>
  withSeeded(db => {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM deals').get().n, 500);
    const pipelines = db.prepare("SELECT id FROM pipelines WHERE name LIKE 'Демо: большая база%'").all();
    assert.equal(pipelines.length, 5);
    for (const { id } of pipelines) {
      const kinds = db.prepare('SELECT kind FROM stages WHERE pipeline_id=?').pluck().all(id);
      assert.ok(kinds.includes('won'), `воронка ${id} без этапа успеха`);
      assert.ok(kinds.includes('lost'), `воронка ${id} без этапа отказа`);
      assert.ok(
        db.prepare('SELECT COUNT(*) n FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=?').get(id).n >
          0,
      );
    }
    const lostWithoutReason = db
      .prepare(
        "SELECT COUNT(*) n FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.kind='lost' AND d.loss_reason=''",
      )
      .get().n;
    assert.equal(lostWithoutReason, 0);
  }));

test('большая база: сотрудники для нагрузки с ролями 2 / 3 / остальные «только свои»', () =>
  withSeeded(db => {
    const users = db
      .prepare(
        `SELECT u.email, r.kind, r.builtin, r.deal_scope, r.rights_json FROM users u JOIN roles r ON r.id=u.role_id
         WHERE u.email LIKE 'load%@load.test' ORDER BY u.email`,
      )
      .all();
    assert.equal(users.length, 10);
    assert.equal(users[0].email, 'load01@load.test');
    assert.equal(users.filter(u => u.kind === 'owner').length, 2);
    // «только свои» — роль по прежним полям: без раздела «База» и без сравнения менеджеров
    const own = users.filter(
      u =>
        u.kind === 'staff' &&
        !u.builtin &&
        u.deal_scope === 'own' &&
        !JSON.parse(u.rights_json).includes('section.base'),
    );
    assert.equal(own.length, 5);
    const ownersOfDeals = db.prepare('SELECT COUNT(DISTINCT owner_id) n FROM deals').get().n;
    assert.ok(ownersOfDeals >= 8, `сделки у ${ownersOfDeals} сотрудников`);
  }));

test('большая база: гость guest01 — гостевая роль, две первые воронки, без своих сделок', () =>
  withSeeded(db => {
    const guest = db
      .prepare("SELECT u.id,r.kind FROM users u JOIN roles r ON r.id=u.role_id WHERE u.email='guest01@load.test'")
      .get();
    assert.equal(guest?.kind, 'guest');
    const firstTwo = db.prepare("SELECT id FROM pipelines WHERE name LIKE 'Демо: большая база%' ORDER BY id LIMIT 2");
    assert.deepEqual(
      db.prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=? ORDER BY pipeline_id').pluck().all(guest.id),
      firstTwo.pluck().all(),
    );
    assert.equal(db.prepare('SELECT COUNT(*) n FROM deals WHERE owner_id=?').get(guest.id).n, 0);
  }));

test('большая база: история этапов, примечания и задачи всех видов', () =>
  withSeeded(db => {
    assert.ok(db.prepare('SELECT COUNT(*) n FROM deal_stage_history').get().n >= 500);
    const closedWithoutHistory = db
      .prepare(
        `SELECT COUNT(*) n FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.kind IN ('won','lost')
         AND NOT EXISTS (SELECT 1 FROM deal_stage_history h WHERE h.deal_id=d.id AND h.to_stage_id=d.stage_id)`,
      )
      .get().n;
    assert.equal(closedWithoutHistory, 0);
    assert.ok(db.prepare('SELECT COUNT(*) n FROM notes').get().n > 0);
    const one = sql => db.prepare(`SELECT COUNT(*) n FROM tasks WHERE ${sql}`).get().n;
    assert.ok(
      one("completed_at IS NULL AND due_at IS NOT NULL AND julianday(due_at) < julianday('now','start of day')") > 0,
      'нет просроченных',
    );
    assert.ok(one("completed_at IS NULL AND date(due_at) = date('now')") > 0, 'нет задач на сегодня');
    assert.ok(one("completed_at IS NULL AND julianday(due_at) > julianday('now','+1 day')") > 0, 'нет будущих');
    assert.ok(one('completed_at IS NOT NULL') > 0, 'нет выполненных');
    assert.ok(one('due_at IS NULL') > 0, 'нет задач без срока');
  }));

test('большая база: поисковый индекс собран', () =>
  withSeeded(db => {
    const name = db.prepare('SELECT name FROM contacts ORDER BY id LIMIT 1').get().name;
    const id = db.prepare('SELECT id FROM contacts ORDER BY id LIMIT 1').get().id;
    const row = db.prepare("SELECT text FROM search_index WHERE entity_type='contact' AND entity_id=?").get(id);
    assert.ok(row, `контакт «${name}» не в индексе`);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM search_dirty').get().n, 0);
  }));

test('большая база: одинаковая при каждом запуске', () => {
  const names = () =>
    withSeeded(db => db.prepare('SELECT group_concat(name) s FROM (SELECT name FROM deals ORDER BY id)').get().s);
  assert.equal(names(), names());
});
