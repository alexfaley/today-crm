import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { createReportTables, setReportRoles } from '../server/reports.js';
import { computeCompare } from '../server/report-compare.js';

test('today CRM: сравнение менеджеров — активность, результат по этапам, дисциплина, прошлый период', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-compare-'));
  const db = createDb(join(dir, 'crm.db'));
  try {
    createReportTables(db);
    db.exec('DROP TRIGGER IF EXISTS trg_deal_stage_insert; DROP TRIGGER IF EXISTS trg_deal_stage_update;');
    const user = name =>
      db.prepare("INSERT INTO users (name,email,password_hash) VALUES (?,?,'x')").run(name, name + '@example.test')
        .lastInsertRowid;
    const masha = user('Маша'),
      petya = user('Петя'),
      idle = user('Без сделок');
    const pid = db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('База',9)").run().lastInsertRowid;
    const st = (name, order, kind = 'active') =>
      db.prepare('INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,?,?,?)').run(pid, name, order, kind)
        .lastInsertRowid;
    const s = {
      base: st('База', 0),
      touch: st('Написали', 1),
      ping: st('Пинг', 2),
      replied: st('Ответил', 3),
      kp: st('КП', 4),
      meet: st('Встреча', 5),
      won: st('Успешно', 10005, 'won'),
      lost: st('Закрыто', 11005, 'lost'),
    };
    setReportRoles(db, pid, {
      [s.touch]: 'first_touch',
      [s.ping]: 'ping',
      [s.replied]: 'replied',
      [s.kp]: 'proposal',
      [s.meet]: 'meeting',
    });
    const deal = (owner, stage, created, amount = 0) =>
      db
        .prepare('INSERT INTO deals (name,stage_id,owner_id,price,created_at,updated_at) VALUES (?,?,?,?,?,?)')
        .run('Сделка', stage, owner, amount, created, created).lastInsertRowid;
    const move = (id, from, to, at, who) =>
      db
        .prepare(
          'INSERT INTO deal_stage_history (deal_id,from_stage_id,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at) VALUES (?,?,?,?,?,?,?)',
        )
        .run(id, from, pid, to, 'x', who, at);
    const task = (id, owner, type, due, done) =>
      db
        .prepare('INSERT INTO tasks (title,task_type,deal_id,owner_id,due_at,completed_at) VALUES (?,?,?,?,?,?)')
        .run('t', type, id, owner, due, done);
    const say = (id, who, dir, at) =>
      db
        .prepare(
          "INSERT INTO deal_communications (deal_id,user_id,kind,direction,body,created_at) VALUES (?,?,'message',?,'x',?)",
        )
        .run(id, who, dir, at);

    // Маша: сделка дошла от базы до успеха в ноябре; пинг этапом и задачей в один день считается одним
    const a = deal(masha, s.won, '2026-11-02 07:00:00', 500000);
    move(a, null, s.base, '2026-11-02 07:00:00', masha);
    move(a, s.base, s.touch, '2026-11-02 08:00:00', masha);
    move(a, s.touch, s.ping, '2026-11-04 08:00:00', masha);
    task(a, masha, 'пинг', '2026-11-04T20:59:00.000Z', '2026-11-04 09:00:00');
    say(a, null, 'incoming', '2026-11-05 10:00:00');
    move(a, s.ping, s.replied, '2026-11-05 10:10:00', masha);
    task(a, masha, 'КП', '2026-11-06T10:00:00.000Z', '2026-11-07 10:00:00'); // закрыта после срока
    move(a, s.replied, s.meet, '2026-11-10 09:00:00', masha);
    move(a, s.meet, s.won, '2026-11-12 09:00:00', masha);
    // Маша: касание без задачи — «без задачи после касания», и просроченная задача по другой сделке
    const b = deal(masha, s.touch, '2026-11-03 07:00:00');
    move(b, null, s.base, '2026-11-03 07:00:00', masha);
    move(b, s.base, s.touch, '2026-11-03 09:00:00', masha);
    const c = deal(masha, s.base, '2026-11-03 07:00:00');
    task(c, masha, 'Связаться', '2026-11-20T10:00:00.000Z', null);
    // Петя: два исходящих сообщения (одно в октябре — прошлый период), лид не ответил; запись без автора (загрузка,
    // интеграция) не считается работой ни ответственного, ни кого-то ещё
    const d = deal(petya, s.touch, '2026-10-20 07:00:00');
    say(d, petya, 'outgoing', '2026-10-21 07:00:00');
    say(d, null, 'outgoing', '2026-11-11 07:00:00');
    task(d, petya, 'Связаться', '2026-12-30T10:00:00.000Z', null);

    const now = Date.parse('2026-11-25T12:00:00Z');
    const r = computeCompare(db, { pipelineIds: [pid], from: '2026-11-01', to: '2026-11-30', now });
    assert.deepEqual(
      r.managers.map(m => m.name).sort(),
      ['Маша', 'Петя'],
      'без данных менеджер не попадает в сравнение',
    );
    const m = Object.fromEntries(r.managers.map(x => [x.name, x.values]));
    assert.equal(m['Маша'].first_touches.v, 2);
    assert.equal(m['Маша'].pings.v, 1, 'этап-пинг и задача «пинг» в один день — один пинг');
    assert.equal(m['Маша'].moves.v, 6, 'запись о создании сделки не считается переводом');
    assert.equal(m['Маша'].replied.v, 1);
    assert.equal(m['Маша'].proposal.v, 1);
    assert.equal(m['Маша'].meeting.v, 1);
    assert.equal(m['Маша'].won.v, 1);
    assert.equal(m['Маша'].revenue.v, 500000);
    assert.equal(m['Маша'].replied_pct.v, 50);
    assert.equal(m['Маша'].won_pct.v, 50);
    assert.equal(m['Маша'].on_time_pct.v, 50, 'пинг вовремя, КП с опозданием');
    assert.equal(m['Маша'].overdue.v, 1);
    assert.equal(m['Маша'].no_task.v, 1);
    assert.equal(m['Маша'].open.v, 2);
    assert.equal(m['Маша'].reaction_min.v, 90, 'медиана 60 и 120 минут');
    assert.equal(m['Петя'].messages.v, 0, 'сообщение без автора — не работа менеджера');
    assert.equal(m['Петя'].messages.prev, 1);
    assert.equal(m['Петя'].no_task.v, 0, 'у Пети есть открытая задача');
    assert.equal(m['Петя'].overdue.prev, null, 'у среза на сейчас прошлого периода нет');

    const only = computeCompare(db, {
      pipelineIds: [pid],
      from: '2026-11-01',
      to: '2026-11-30',
      managerIds: [idle, petya],
      now,
    });
    assert.deepEqual(
      only.managers.map(x => x.name).sort(),
      ['Без сделок', 'Петя'],
      'выбранные вручную показываются даже без данных',
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ячейка «Сообщения» (drill): сделки с равным временем создания идут в порядке первого сообщения за период, как раньше
// (правило 6: переделка ради скорости ответ не меняет). Переписка «Сравнения» читается по времени, не по сделке
test('сравнение: сделки ячейки — в порядке первого сообщения, при равном времени создания', async () => {
  const { INTEGRATION_VISIBILITY } = await import('../server/access/policy.js');
  const dir = mkdtempSync(join(tmpdir(), 'today-compare-drill-'));
  const db = createDb(join(dir, 'crm.db'));
  try {
    createReportTables(db);
    const petya = db
      .prepare("INSERT INTO users (name,email,password_hash) VALUES ('Петя','petya@example.test','x')")
      .run().lastInsertRowid;
    const pid = db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('База',9)").run().lastInsertRowid;
    const stage = db
      .prepare("INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,'Написали',1,'active')")
      .run(pid).lastInsertRowid;
    const deal = () =>
      db
        .prepare("INSERT INTO deals (name,stage_id,owner_id,created_at,updated_at) VALUES ('Сделка',?,?,?,?)")
        .run(stage, petya, '2026-11-02 07:00:00', '2026-11-02 07:00:00').lastInsertRowid;
    const say = (id, at) =>
      db
        .prepare(
          "INSERT INTO deal_communications (deal_id,user_id,kind,direction,body,created_at) VALUES (?,?,'message','outgoing','x',?)",
        )
        .run(id, petya, at);
    const first = deal(),
      second = deal(),
      third = deal();
    say(third, '2026-11-05 08:00:00');
    say(first, '2026-11-05 10:00:00');
    say(second, '2026-11-05 09:00:00');
    say(third, '2026-11-06 08:00:00');
    const cell = computeCompare(db, {
      pipelineIds: [pid],
      from: '2026-11-01',
      to: '2026-11-30',
      now: Date.parse('2026-11-25T12:00:00Z'),
      drill: `c.${petya}.messages`,
      vis: INTEGRATION_VISIBILITY,
    }).drill;
    assert.deepEqual(
      cell.deals.map(d => d.id),
      [third, second, first].map(Number),
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
