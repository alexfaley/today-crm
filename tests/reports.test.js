import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { createReportTables, computeReport, guessRoles, setReportRoles } from '../server/reports.js';

test('today CRM: отчёты — реакция в рабочее и нерабочее время, воронка, брошенные, контроль, успешные', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-reports-'));
  const db = createDb(join(dir, 'crm.db'));
  try {
    createReportTables(db);
    db.exec('DROP TRIGGER IF EXISTS trg_deal_stage_insert; DROP TRIGGER IF EXISTS trg_deal_stage_update;');
    const u = db
      .prepare("INSERT INTO users (name,email,password_hash) VALUES ('Маша','m@example.test','x')")
      .run().lastInsertRowid;
    const pid = db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Тест',9)").run().lastInsertRowid;
    const st = (name, order, kind = 'active') =>
      db.prepare('INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,?,?,?)').run(pid, name, order, kind)
        .lastInsertRowid;
    const s = {
      new: st('Новая заявка', 0),
      touch: st('Взяли в работу', 1),
      replied: st('Интерес', 2),
      won: st('Успешно', 10005, 'won'),
      lost: st('Закрыто и не реализовано', 11005, 'lost'),
    };
    setReportRoles(db, pid, { [s.touch]: 'first_touch', [s.replied]: 'replied' });
    assert.equal(
      guessRoles([
        { id: 1, name: 'не интересно', kind: 'active' },
        { id: 2, name: 'пинганули 1 раз', kind: 'active' },
      ])[2],
      'ping',
    );
    assert.equal(guessRoles([{ id: 1, name: 'не интересно', kind: 'active' }])[1], undefined);
    const deal = (created, stage, amount = 0) =>
      db
        .prepare('INSERT INTO deals (name,stage_id,owner_id,price,created_at,updated_at) VALUES (?,?,?,?,?,?)')
        .run('Сделка', stage, u, amount, created, created).lastInsertRowid;
    const move = (id, to, at) =>
      db
        .prepare(
          'INSERT INTO deal_stage_history (deal_id,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at) VALUES (?,?,?,?,?,?)',
        )
        .run(id, pid, to, 'x', u, at);
    // понедельник 16.11.2026 11:00 МСК = 08:00Z — рабочее время; касание через 20 минут
    const a = deal('2026-11-16 08:00:00', s.won, 300000);
    move(a, s.new, '2026-11-16 08:00:00');
    move(a, s.touch, '2026-11-16 08:20:00');
    move(a, s.won, '2026-11-18 10:00:00');
    // суббота 21.11 03:00 МСК — нерабочее; касание в понедельник 23.11 10:30 МСК
    const b = deal('2026-11-21 00:00:00', s.touch);
    move(b, s.new, '2026-11-21 00:00:00');
    move(b, s.touch, '2026-11-23 07:30:00');
    // заявка без касания
    const c = deal('2026-11-17 09:00:00', s.new);
    move(c, s.new, '2026-11-17 09:00:00');
    // касание было, задача есть, но просрочена на 3 дня — «просрочено»
    const e = deal('2026-11-16 08:00:00', s.touch);
    move(e, s.new, '2026-11-16 08:00:00');
    move(e, s.touch, '2026-11-16 09:00:00');
    db.prepare(
      "INSERT INTO tasks (title,task_type,deal_id,owner_id,due_at) VALUES ('t','пинг',?,?,'2026-12-02T10:00:00.000Z')",
    ).run(e, u);
    const now = Date.parse('2026-12-05T12:00:00Z');
    const r = computeReport(db, { pipelineIds: [pid], from: '2026-11-01', to: '2026-11-30', now });
    assert.equal(r.total.leads, 4);
    assert.equal(r.total.reaction_working.median_min, 40, 'медиана 20 и 60 минут');
    assert.equal(r.total.reaction_working.not_touched, 1);
    assert.equal(
      r.total.reaction_off.median_min,
      Math.round((Date.parse('2026-11-23T07:30:00Z') - Date.parse('2026-11-21T00:00:00Z')) / 60000),
    );
    assert.equal(r.total.won_period, 1);
    assert.equal(r.total.avg_check, 300000);
    assert.equal(r.funnel.find(f => f.stage_id === s.touch).reached, 3);
    assert.equal(r.total.abandoned, 2, 'b и c без движения больше 7 дней и без задачи');
    assert.deepEqual(
      r.control.map(x => x.id),
      [b, e],
      'контроль: b без задачи (12 дн без движения), e с просрочкой 3 дн',
    );
    const ce = r.control.find(x => x.id === e),
      cb = r.control.find(x => x.id === b);
    assert.equal(cb.no_task, true);
    assert.equal(cb.overdue_count, 0);
    // причины отказа: по дате перехода в «Закрыто» внутри периода; без причины — «Без причины»; прошлый период отдельно
    const lostDeal = (reason, at, amount = 0) => {
      const id = deal('2026-10-01 08:00:00', s.lost, amount);
      db.prepare('UPDATE deals SET loss_reason=? WHERE id=?').run(reason, id);
      move(id, s.lost, at);
      return id;
    };
    lostDeal('Дорого', '2026-11-10 10:00:00', 50000);
    lostDeal('Дорого', '2026-11-12 10:00:00');
    lostDeal('', '2026-11-20 10:00:00');
    lostDeal('Дорого', '2026-10-15 10:00:00');
    const lr = computeReport(db, { pipelineIds: [pid], from: '2026-11-01', to: '2026-11-30', now }).lost_reasons;
    assert.equal(lr.total, 3);
    assert.deepEqual(
      lr.items.map(x => [x.reason, x.count, x.prev]),
      [
        ['Дорого', 2, 1],
        ['Без причины', 1, 0],
      ],
    );
    assert.equal(lr.items[0].amount, 50000);
    assert.equal(lr.items[0].share, 66.7);
    assert.equal(ce.no_task, false);
    assert.equal(ce.overdue_count, 1);
    assert.equal(ce.overdue_days, 3);
    assert.equal(ce.overdue_type, 'пинг');
    assert.equal(r.outbound, false);
    assert.ok(r.ceo.cards.length === 6 && r.ceo.questions.length > 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
