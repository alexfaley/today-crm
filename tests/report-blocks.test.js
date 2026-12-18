// Новые блоки отчётов: источники лидов, время на этапе, недели первого касания, контроль по людям,
// «Мой день» и сделки за каждой цифрой — в «Директору», «Сравнении», «Контроле» и новых блоках.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { computeReport, createReportTables, setReportRoles } from '../server/reports.js';
import { computeCompare } from '../server/report-compare.js';
import { computeDay } from '../server/report-day.js';
import { INTEGRATION_VISIBILITY as FULL } from '../server/access/policy.js';

test('today CRM: новые блоки отчётов и сделки за цифрами', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-blocks-'));
  const db = createDb(join(dir, 'crm.db'));
  try {
    createReportTables(db);
    db.exec('DROP TRIGGER IF EXISTS trg_deal_stage_insert; DROP TRIGGER IF EXISTS trg_deal_stage_update;');
    const user = name =>
      db.prepare("INSERT INTO users (name,email,password_hash) VALUES (?,?,'x')").run(name, name + '@example.test')
        .lastInsertRowid;
    const masha = user('Маша'),
      petya = user('Петя');
    const pid = db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Заявки',9)").run().lastInsertRowid;
    const st = (name, order, kind = 'active') =>
      db.prepare('INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,?,?,?)').run(pid, name, order, kind)
        .lastInsertRowid;
    const s = {
      fresh: st('Новая', 0),
      touch: st('Написали', 1),
      kp: st('КП', 2),
      won: st('Успешно', 10002, 'won'),
    };
    setReportRoles(db, pid, { [s.touch]: 'first_touch', [s.kp]: 'proposal' });
    const deal = (name, owner, stage, created, source = '', price = 0) =>
      db
        .prepare('INSERT INTO deals (name,stage_id,owner_id,price,source,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
        .run(name, stage, owner, price, source, created, created).lastInsertRowid;
    const move = (id, from, to, at, who) =>
      db
        .prepare(
          'INSERT INTO deal_stage_history (deal_id,from_stage_id,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at) VALUES (?,?,?,?,?,?,?)',
        )
        .run(id, from, pid, to, 'x', who, at);
    const task = (id, owner, due, done = null) =>
      db
        .prepare(
          "INSERT INTO tasks (title,task_type,deal_id,owner_id,due_at,completed_at) VALUES ('t','Связаться',?,?,?,?)",
        )
        .run(id, owner, due, done);

    // Маша: сделка с сайта прошла «Новая» → «Написали» → «КП» → успех; вторая с сайта стоит на «Написали» без задачи
    const a = deal('Альфа', masha, s.won, '2026-11-02 07:00:00', 'Сайт', 300000);
    move(a, null, s.fresh, '2026-11-02 07:00:00', masha);
    move(a, s.fresh, s.touch, '2026-11-03 07:00:00', masha);
    move(a, s.touch, s.kp, '2026-11-05 07:00:00', masha);
    move(a, s.kp, s.won, '2026-11-10 07:00:00', masha);
    const b = deal('Бета', masha, s.touch, '2026-11-04 07:00:00', 'Сайт');
    move(b, null, s.fresh, '2026-11-04 07:00:00', masha);
    move(b, s.fresh, s.touch, '2026-11-06 07:00:00', masha);
    // Петя: сделка без источника с просроченной задачей
    const c = deal('Гамма', petya, s.fresh, '2026-11-05 07:00:00');
    move(c, null, s.fresh, '2026-11-05 07:00:00', petya);
    task(c, petya, '2026-11-20T10:00:00.000Z');

    const now = Date.parse('2026-11-25T12:00:00Z');
    const q = { pipelineIds: [pid], from: '2026-11-01', to: '2026-11-30', now };
    const r = computeReport(db, q);
    const drill = key => computeReport(db, { ...q, drill: key }).drill;
    const names = d => d.deals.map(x => x.name).sort();

    // источники: «Сайт» первым, без источника — последним
    assert.deepEqual(
      r.sources.map(x => [x.source, x.leads, x.won, x.revenue]),
      [
        ['Сайт', 2, 1, 300000],
        ['—', 1, 0, 0],
      ],
    );
    assert.deepEqual(names(drill('src.0.leads')), ['Альфа', 'Бета']);
    assert.deepEqual(names(drill('src.0.won')), ['Альфа']);

    // время на этапе: «Новая» Альфа простояла 1 день, Бета — 2; на «Новой» сейчас Гамма
    const fresh = r.stage_times.find(x => x.id === s.fresh);
    assert.equal(fresh.passed, 2);
    assert.equal(fresh.median_days, 1.5);
    assert.equal(fresh.now, 1);
    assert.equal(fresh.stuck[0].name, 'Гамма');
    assert.deepEqual(names(drill(`st.${s.fresh}.passed`)), ['Альфа', 'Бета']);
    assert.deepEqual(names(drill(`st.${s.touch}.now`)), ['Бета']);
    assert.equal(
      r.stage_times.some(x => x.id === s.won),
      false,
      'закрытые этапы не показываем',
    );

    // недели первого касания: неделя со 2.11 — Альфа (дошла до КП и успеха) и Бета
    const week = r.cohort_weeks.find(w => w.week === '2026-11-02');
    assert.deepEqual([week.touched, week.proposal, week.won], [2, 1, 1]);
    assert.deepEqual(names(drill('coh.2026-11-02.proposal')), ['Альфа']);

    // контроль по людям: у Маши Бета без задачи после касания, у Пети просрочка
    const people = Object.fromEntries(r.control_people.map(x => [x.name, x]));
    assert.equal(people['Маша'].no_task, 1);
    assert.equal(people['Петя'].overdue, 1);
    assert.deepEqual(names(drill(`ctl.${petya}.overdue`)), ['Гамма']);
    assert.deepEqual(names(drill('ctl.all.open')), ['Бета', 'Гамма']);

    // «Директору»: у каждой карточки есть список, средний чек — успешные с бюджетом
    assert.ok(r.ceo.cards.every(card => card.drill));
    assert.deepEqual(names(drill('ceo.check')), ['Альфа']);
    assert.equal(drill('src.9.leads'), null, 'неизвестная цифра — без списка');

    // «Сравнение»: ячейка открывает сделки этого менеджера
    const cmp = computeCompare(db, q);
    const mashaRow = cmp.managers.find(m => m.id === masha);
    const cell = key => computeCompare(db, { ...q, drill: `c.${masha}.${key}`, vis: FULL }).drill;
    assert.equal(cell('first_touches').deals.length, mashaRow.values.first_touches.v);
    assert.deepEqual(names(cell('won')), ['Альфа']);
    assert.deepEqual(names(cell('no_task')), ['Бета']);
    assert.equal(computeCompare(db, { ...q, drill: `c.${masha}.nope`, vis: FULL }).drill, null);

    // «Мой день» Пети: просроченная задача, сделок без задач нет, заявка во «Входящих», чужая запись за сутки
    db.prepare("INSERT INTO inbox_leads (pipeline_id,title) VALUES (?,'Заявка с сайта')").run(pid);
    db.prepare("INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,'Этап изменён',?)").run(
      c,
      masha,
      '2026-11-25 08:00:00',
    );
    db.prepare("INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,'Своё',?)").run(
      c,
      petya,
      '2026-11-25 08:00:00',
    );
    task(c, petya, '2026-11-25T18:00:00.000Z');
    const day = computeDay(db, { ownerId: petya, pipelineIds: [pid], now, vis: FULL });
    assert.equal(day.overdue.total, 1);
    assert.equal(day.today.total, 1);
    assert.equal(day.no_task.total, 0);
    assert.equal(day.requests.total, 1);
    assert.equal(day.changes.total, 1, 'свои действия в «изменилось» не попадают');
    const mashaDay = computeDay(db, { ownerId: masha, pipelineIds: [pid], now, vis: FULL });
    assert.deepEqual(
      mashaDay.no_task.items.map(x => x.name),
      ['Бета'],
    );
    assert.deepEqual(
      computeDay(db, {
        ownerId: petya,
        pipelineIds: [pid],
        now,
        drill: `day.${petya}.overdue`,
        vis: FULL,
      }).drill.deals.map(x => x.name),
      ['Гамма'],
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
