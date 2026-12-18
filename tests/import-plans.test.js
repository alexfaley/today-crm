// Планы загрузки: куски, лимиты, чужой план, уборка, запросы по индексу.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb } from '../server/db.js';
import {
  LIMITS,
  PlanError,
  addRows,
  createPlan,
  deletePlan,
  getPlan,
  markApplied,
  purgeExpired,
  readRows,
} from '../server/import/plans.js';

function fresh() {
  const db = createDb(':memory:');
  const user = name =>
    Number(
      db.prepare('INSERT INTO users (name,email,password_hash) VALUES (?,?,?)').run(name, `${name}@example.test`, 'x')
        .lastInsertRowid,
    );
  return { db, a: user('a'), b: user('b') };
}
const rows = (n, from = 0) =>
  Array.from({ length: n }, (_, i) => ({ Название: `Сделка ${from + i}`, Телефон: '9001112233' }));
const refuses = (fn, re) => assert.throws(fn, e => e instanceof PlanError && re.test(e.message));

test('план: куски 500 + 500 собираются в 1000 строк с сквозными номерами', () => {
  const { db, a } = fresh();
  const id = createPlan(db, a, 'new_deals', { pipeline: 'П' });
  assert.deepEqual(addRows(db, id, a, rows(500)), { received: 500, total: 500 });
  assert.deepEqual(addRows(db, id, a, rows(500, 500)), { received: 500, total: 1000 });
  const got = readRows(db, id, 495, 10);
  assert.deepEqual(
    got.map(r => r.seq),
    [496, 497, 498, 499, 500, 501, 502, 503, 504, 505],
  );
  assert.equal(got[5].row['Название'], 'Сделка 500');
  assert.equal(getPlan(db, id, a).rows_count, 1000);
});

test('строки списками значений с columns', () => {
  const { db, a } = fresh();
  const id = createPlan(db, a, 'new_deals', {});
  addRows(db, id, a, [['Имя', 5, null]], { columns: ['Название', 'Число', 'Пусто'] });
  assert.deepEqual(readRows(db, id, 0, 5)[0].row, { Название: 'Имя', Число: '5', Пусто: '' });
});

test('предел: 10 001-я строка, 501 строка за вызов, 41 колонка — отказ с понятным текстом', () => {
  const { db, a } = fresh();
  const id = createPlan(db, a, 'new_deals', {});
  refuses(() => addRows(db, id, a, rows(501)), /не больше 500.*пришлите меньше/);
  const wide = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`к${i}`, 'x']));
  refuses(() => addRows(db, id, a, [wide]), /колонок больше 40/);
  for (let i = 0; i < 20; i++) addRows(db, id, a, rows(500));
  refuses(() => addRows(db, id, a, rows(1)), /не больше 10000 строк/);
  assert.equal(getPlan(db, id, a).rows_count, 10000);
  // ячейка обрезается до 2000 знаков
  const id2 = createPlan(db, a, 'new_deals', {});
  addRows(db, id2, a, [{ x: 'я'.repeat(3000) }]);
  assert.equal(readRows(db, id2, 0, 1)[0].row.x.length, 2000);
});

test('чужой план по номеру — null; четвёртый живой план сотрудника — отказ', () => {
  const { db, a, b } = fresh();
  const id = createPlan(db, a, 'new_deals', {});
  assert.equal(getPlan(db, id, b), null);
  assert.equal(getPlan(db, 9999, a), null);
  refuses(() => addRows(db, id, b, rows(1)), /План не найден/);
  assert.equal(deletePlan(db, id, b), false);
  createPlan(db, a, 'new_deals', {});
  createPlan(db, a, 'update_deals', {});
  refuses(() => createPlan(db, a, 'new_deals', {}), /уже 3 незавершённых/);
  createPlan(db, b, 'new_deals', {}); // у другого сотрудника счёт свой
  assert.equal(deletePlan(db, id, a), true);
  createPlan(db, a, 'new_deals', {});
});

test('уборка по сроку: просроченный план и его строки исчезли, свежий остался', () => {
  const { db, a } = fresh();
  const t0 = 1_000_000;
  const old = createPlan(db, a, 'new_deals', {}, { now: t0 });
  addRows(db, old, a, rows(3), { now: t0 });
  const fresh2 = createPlan(db, a, 'new_deals', {}, { now: t0 + LIMITS.ttlMs - 10 });
  addRows(db, fresh2, a, rows(2), { now: t0 + LIMITS.ttlMs - 10 });
  assert.equal(purgeExpired(db, t0 + LIMITS.ttlMs + 1), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_plan_rows WHERE plan_id=?').pluck().get(old), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_plan_rows WHERE plan_id=?').pluck().get(fresh2), 2);
  assert.equal(getPlan(db, old, a, { now: t0 + LIMITS.ttlMs + 1 }), null);
});

test('после применения строки удалены, сводка осталась', () => {
  const { db, a } = fresh();
  const id = createPlan(db, a, 'new_deals', {});
  addRows(db, id, a, rows(5));
  markApplied(db, id, { сделок: 5 }, { now: 5000 });
  assert.equal(db.prepare('SELECT COUNT(*) FROM import_plan_rows').pluck().get(), 0);
  const plan = db.prepare('SELECT * FROM import_plans WHERE id=?').get(id);
  assert.equal(plan.status, 'applied');
  assert.deepEqual(JSON.parse(plan.result_json), { сделок: 5 });
  assert.equal(plan.expires_at, 5000 + LIMITS.summaryTtlMs);
  refuses(() => addRows(db, id, a, rows(1), { now: 6000 }), /уже считается или применён/);
});

test('запросы плана идут по индексу (SEARCH)', () => {
  const { db } = fresh();
  const plans = [
    ['SELECT seq,row_json FROM import_plan_rows WHERE plan_id=? AND seq>? ORDER BY seq LIMIT ?', [1, 0, 500]],
    ['SELECT COUNT(*) FROM import_plans WHERE user_id=? AND status IN (?,?) AND expires_at>?', [1, 'a', 'b', 0]],
    ['SELECT id FROM import_plans WHERE expires_at<=?', [0]],
    ['SELECT id FROM contacts WHERE phone=?', ['x']],
    ['SELECT id FROM contacts WHERE work_phone=?', ['x']],
    ['SELECT id FROM contacts WHERE lower(email)=?', ['x']],
    ['SELECT entity_id FROM custom_field_values WHERE field_id=? AND value=?', [1, 'x']],
  ];
  for (const [sql, params] of plans) {
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map(r => r.detail)
      .join(' | ');
    assert.match(plan, /SEARCH/, sql);
    assert.doesNotMatch(plan, /SCAN/, sql);
  }
});

test('итог расчёта не затирает «применён»; упавший план не держит слот из трёх (правки 9 и 12)', async () => {
  const { setStatusIf } = await import('../server/import/plans.js');
  const { db, a } = fresh();
  const id = createPlan(db, a, 'new_deals', {});
  markApplied(db, id, { сделок: 1 });
  assert.equal(setStatusIf(db, id, 'failed', ['computing', 'applying']), 0);
  assert.equal(db.prepare('SELECT status FROM import_plans WHERE id=?').pluck().get(id), 'applied');
  const ids = [1, 2, 3].map(() => createPlan(db, a, 'new_deals', {}));
  db.prepare("UPDATE import_plans SET status='failed' WHERE id=?").run(ids[0]);
  createPlan(db, a, 'new_deals', {}); // слот освободился: упавший план не считается живым
  refuses(() => createPlan(db, a, 'new_deals', {}), /уже 3 незавершённых/);
});
