// Поток записи загрузки: откат плана, применение, сбои, очередь, цикл событий.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { usePolicyDb, importGrant } from '../server/access/policy.js';
import { ImportBusyError, createImportPool } from '../server/import-pool.js';
import { addRows, createPlan, getPlan } from '../server/import/plans.js';
import { isWriting } from '../server/write-state.js';

process.env.NODE_ENV = 'test';
const dir = mkdtempSync(join(tmpdir(), 'today-import-pool-'));
const db = createDb(join(dir, 'crm.db'));
usePolicyDb(db);
after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const adminRole = db.prepare("SELECT id FROM roles WHERE kind='owner'").pluck().get();
const admin = Number(
  db.prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('А','a@example.test','x',?)").run(adminRole)
    .lastInsertRowid,
);
const pid = Number(db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Пул',0)").run().lastInsertRowid);
db.prepare("INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,'База','#aaa',0,'active')").run(pid);
const SETTINGS = {
  pipeline: 'Пул',
  deal_name: '{Название}',
  stage: { column: 'Этап', map: { плохо: 'Нет такого' }, default: 'База' },
};
let userNo = 0;
// у каждого плана свой сотрудник-администратор: больше трёх живых планов у одного не бывает
const newAdmin = () => {
  const id = Number(
    db
      .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,'x',?)")
      .run(`А${++userNo}`, `a${userNo}@example.test`, adminRole).lastInsertRowid,
  );
  return { id, grant: importGrant({ user: { id }, via: 'mcp' }) };
};

// план с n строками, готов к расчёту; последняя строка может быть с плохим этапом
function makePlan(n, { badLast = false, prefix = 'С' } = {}) {
  const { id: admin, grant } = newAdmin();
  const id = createPlan(db, admin, 'new_deals', SETTINGS);
  for (let from = 0; from < n; from += 500) {
    const rows = Array.from({ length: Math.min(500, n - from) }, (_, i) => ({
      Название: `${prefix}${from + i}`,
      Этап: badLast && from + i === n - 1 ? 'плохо' : '',
    }));
    addRows(db, id, admin, rows);
  }
  const plan = getPlan(db, id, admin);
  return {
    kind: 'new_deals',
    planId: id,
    settings: SETTINGS,
    grant,
    columns: JSON.parse(plan.columns_json),
    rowsCount: n,
    apply: false,
  };
}
const deals = () => db.prepare('SELECT COUNT(*) FROM deals').pluck().get();
const status = id => db.prepare('SELECT status FROM import_plans WHERE id=?').pluck().get(id);
const pool = (extra = {}) => createImportPool({ db, pauseMs: 0, ...extra });

test('план 2000 строк: откат, в базе ничего, сводка есть', async () => {
  const p = pool();
  const job = makePlan(2000);
  const before = deals();
  const result = await p.run(job);
  assert.equal(result.summary.сделок, 2000);
  assert.equal(result.committed, false);
  assert.equal(deals(), before, 'план ничего не пишет');
  assert.equal(status(job.planId), 'ready');
  const stored = JSON.parse(db.prepare('SELECT summary_json FROM import_plans WHERE id=?').pluck().get(job.planId));
  assert.equal(stored.summary.сделок, 2000);
  assert.equal(isWriting(), false);
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM import_plan_rows WHERE plan_id=?').pluck().get(job.planId),
    2000,
    'строки живут до применения',
  );
});

test('применение: коммит, повтор вызова отдаёт тот же результат, второй расчёт не стартует', async () => {
  const p = pool();
  const job = makePlan(300, { prefix: 'П' });
  const plan = await p.run(job);
  const apply = { ...job, apply: true, expect: plan.summary };
  const a = p.run(apply),
    b = p.run(apply);
  assert.equal(a, b, 'тот же расчёт, второй поток не запускается');
  const [ra] = await Promise.all([a, b]);
  assert.equal(ra.committed, true);
  assert.equal(deals(), 300);
  assert.equal(status(job.planId), 'applied');
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM import_plan_rows WHERE plan_id=?').pluck().get(job.planId),
    0,
    'строки удалены после применения',
  );
  const stored = JSON.parse(db.prepare('SELECT result_json FROM import_plans WHERE id=?').pluck().get(job.planId));
  assert.equal(stored.summary.сделок, 300);
  assert.equal(p.stats().restarts, 0);
});

test('расхождение плана и применения: откат и «постройте план заново»', async () => {
  const p = pool();
  const job = makePlan(5, { prefix: 'Р' });
  const plan = await p.run(job);
  db.prepare(
    "INSERT INTO deals (name,stage_id,owner_id) VALUES ('Р0',(SELECT id FROM stages WHERE pipeline_id=? LIMIT 1),?)",
  ).run(pid, admin);
  const before = deals();
  const r = await p.run({ ...job, apply: true, expect: plan.summary });
  assert.match(r.mismatch, /База изменилась после плана/);
  assert.equal(deals(), before);
  assert.equal(status(job.planId), 'blocked');
  assert.match(
    JSON.parse(db.prepare('SELECT summary_json FROM import_plans WHERE id=?').pluck().get(job.planId)).problems[0].text,
    /постройте план заново/,
  );
});

test('ошибка на последней строке: откат целиком, поток освобождён', async () => {
  const p = pool();
  const job = makePlan(400, { badLast: true, prefix: 'Л' });
  const before = deals();
  const r = await p.run({ ...job, apply: true });
  assert.equal(r.blocked, true);
  assert.equal(r.problems[0].row, 400);
  assert.equal(deals(), before);
  assert.equal(status(job.planId), 'blocked');
  assert.equal(p.writing(), false);
  assert.equal(isWriting(), false);
  assert.equal(p.stats().active, 0);
  // непредвиденная ошибка потока
  const j2 = makePlan(3, { prefix: 'Т' });
  await assert.rejects(p.run({ ...j2, test: { throw: true } }), /Расчёт не удался/);
  assert.equal(status(j2.planId), 'failed');
  assert.equal(p.writing(), false);
});

test('поток упал (process.exit) во время применения: план failed, ворота открыты, следующий расчёт работает', async () => {
  const p = pool();
  const job = makePlan(50, { prefix: 'К' });
  const before = deals();
  await assert.rejects(p.run({ ...job, apply: true, test: { crash: true } }), /Расчёт не удался/);
  assert.equal(status(job.planId), 'failed');
  assert.equal(deals(), before, 'транзакция не завершена: данных нет');
  assert.equal(isWriting(), false);
  assert.equal(p.stats().restarts, 1);
  const ok = await p.run(makePlan(10, { prefix: 'После' }));
  assert.equal(ok.summary.сделок, 10);
  // другие записи в основной поток после падения идут без ожидания блокировки
  db.prepare("UPDATE pipelines SET name='Пул' WHERE id=?").run(pid);
});

test('очередь: четвёртый план при двух ждущих — отказ ImportBusyError', async () => {
  const p = pool({ waiting: 2 });
  const slow = { test: { sleepMs: 300 } };
  const runs = [1, 2, 3].map(i => p.run({ ...makePlan(3, { prefix: `О${i}` }), ...slow }));
  assert.equal(p.stats().waiting, 2);
  await assert.rejects(p.run({ ...makePlan(3, { prefix: 'О4' }) }), e => e instanceof ImportBusyError);
  const done = await Promise.all(runs);
  assert.ok(done.every(r => r.summary.сделок === 3));
});

test('цикл событий не блокируется: таймер раз в 50 мс не опаздывает больше 200 мс на плане в 5000 строк', async () => {
  const p = pool();
  const job = makePlan(5000, { prefix: 'Ц' });
  let last = performance.now(),
    worst = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - 50);
    last = now;
  }, 50);
  const result = await p.run({ ...job, apply: true });
  clearInterval(timer);
  assert.equal(result.committed, true);
  assert.ok(worst < 200, `таймер опоздал на ${Math.round(worst)} мс`);
});

test('план не пишет в базу ни строки и не держит блокировку записи (правка 1)', async () => {
  const p = pool();
  const job = makePlan(1500, { prefix: 'Бз' });
  const tables = [
    'deals',
    'contacts',
    'companies',
    'activity',
    'entity_activity',
    'notes',
    'custom_field_values',
    'stages',
    'pipelines',
    'deal_stage_history',
    'webhook_events',
  ];
  const counts = () => tables.map(t => db.prepare(`SELECT COUNT(*) FROM ${t}`).pluck().get());
  const before = counts();
  const version = db.pragma('data_version', { simple: true });
  const running = p.run({ ...job, test: { sleepMs: 400 } });
  await new Promise(r => setTimeout(r, 150));
  assert.equal(p.writing(), false, 'план: ворот записи нет');
  assert.equal(isWriting(), false);
  const t0 = performance.now();
  db.prepare('UPDATE pipelines SET name=name WHERE id=?').run(pid); // запись основного потока идёт сразу, без ожидания
  assert.ok(performance.now() - t0 < 100, 'запись не ждёт плана');
  const result = await running;
  assert.equal(result.summary.сделок, 1500);
  assert.deepEqual(counts(), before, 'ни одной строки в базе');
  // data_version меняют только коммиты других подключений: наша запись выше своя и не считается
  assert.equal(db.pragma('data_version', { simple: true }), version, 'поток плана ничего не зафиксировал');
});

test('предел времени: расчёт останавливается, откат, план failed с понятным текстом (правка 2)', async () => {
  const p = pool({ planLimitMs: 250, applyLimitMs: 300 });
  const planJob = makePlan(20, { prefix: 'Лим' });
  await assert.rejects(p.run({ ...planJob, test: { sleepMs: 2500 } }), /слишком много времени/);
  assert.equal(status(planJob.planId), 'failed');
  const applyJob = makePlan(20, { prefix: 'Лим2' });
  const before = deals();
  await assert.rejects(p.run({ ...applyJob, apply: true, test: { sleepMs: 2500 } }), /ничего не записано/);
  assert.equal(status(applyJob.planId), 'failed');
  assert.equal(deals(), before, 'применение по сроку откатилось');
  assert.equal(isWriting(), false);
  const ok = await p.run(makePlan(5, { prefix: 'Лим3' }));
  assert.equal(ok.summary.сделок, 5, 'следующий расчёт работает');
});

test('у сотрудника не больше одного расчёта; между задачами пауза с открытыми воротами (правка 5)', async () => {
  const p = pool({ pauseMs: 400 });
  const first = makePlan(3, { prefix: 'Од1' });
  const running = p.run({ ...first, test: { sleepMs: 200 } });
  await assert.rejects(p.run({ ...first, apply: true }), /уже идёт расчёт или применение/);
  assert.equal((await running).summary.сделок, 3);
  // две задачи двух сотрудников подряд: между ними окно, где запись открыта
  const a = makePlan(2, { prefix: 'Па1' }),
    b = makePlan(2, { prefix: 'Па2' });
  const ra = p.run({ ...a, apply: true }),
    rb = p.run({ ...b, apply: true });
  await ra;
  assert.equal(p.writing(), false, 'после первой задачи ворота открыты');
  await new Promise(r => setTimeout(r, 100));
  assert.equal(p.writing(), false, 'пауза: следующая задача ещё не началась');
  await rb;
});
