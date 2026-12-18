// today CRM: «Мой день» как рабочая панель: периоды «Сегодня · Неделя · Месяц»,
// важные отдельным блоком, давность просроченного, следующая задача сделки, «Команда» для руководителя
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { createReportTables } from '../server/reports.js';
import { computeDay, computeTeam, periodBounds } from '../server/report-day.js';
import { INTEGRATION_VISIBILITY as FULL } from '../server/access/policy.js';

const MSK = 3 * 3600000;
const iso = ms => new Date(ms).toISOString();

test('periodBounds: день, неделя с понедельника, месяц — по Москве', () => {
  // суббота 5 декабря 2026, 23:30 по Москве — это 20:30 UTC
  const now = Date.parse('2026-12-05T20:30:00Z');
  const day = periodBounds(now, 'day');
  assert.equal(iso(day.start + MSK), '2026-12-05T00:00:00.000Z');
  assert.equal(day.end - day.start, 86400000);
  const week = periodBounds(now, 'week');
  assert.equal(iso(week.start + MSK), '2026-11-30T00:00:00.000Z', 'неделя начинается с понедельника');
  assert.equal(iso(week.end + MSK), '2026-12-07T00:00:00.000Z');
  const month = periodBounds(now, 'month');
  assert.equal(iso(month.start + MSK), '2026-12-01T00:00:00.000Z');
  assert.equal(iso(month.end + MSK), '2027-01-01T00:00:00.000Z');
  assert.equal(iso(month.nextEnd + MSK), '2027-02-01T00:00:00.000Z');
  // выбранная дата в календаре
  assert.equal(iso(periodBounds(now, 'day', '2026-11-03').start + MSK), '2026-11-03T00:00:00.000Z');
  assert.equal(periodBounds(now, 'year').period, 'day', 'неизвестный период — день');
  // свой период из календаря: оба дня включительно, порядок не важен, без следующего периода, не длиннее 93 дней
  const range = periodBounds(now, 'range', '2026-12-10', '2026-12-03');
  assert.deepEqual(
    [range.period, iso(range.start + MSK), iso(range.end + MSK), range.nextEnd],
    ['range', '2026-12-03T00:00:00.000Z', '2026-12-11T00:00:00.000Z', range.end],
  );
  const long = periodBounds(now, 'range', '2026-01-01', '2026-12-31');
  assert.equal((long.end - long.start) / 86400000, 93);
  assert.equal(periodBounds(now, 'range', '2026-12-03').period, 'day', 'период без конца — день');
});

test('«Мой день»: важные, давность просрочки, завтра, итог, следующая задача сделки, «Команда»', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-day-'));
  const db = createDb(join(dir, 'crm.db'));
  try {
    createReportTables(db);
    const user = name =>
      db.prepare("INSERT INTO users (name,email,password_hash) VALUES (?,?,'x')").run(name, name + '@example.test')
        .lastInsertRowid;
    const anna = user('Анна'),
      boris = user('Борис');
    const pid = db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Продажи',9)").run().lastInsertRowid;
    const stage = db
      .prepare("INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,'В работе',0,'active')")
      .run(pid).lastInsertRowid;
    const deal = (name, owner) =>
      db
        .prepare(
          "INSERT INTO deals (name,stage_id,owner_id,created_at,updated_at) VALUES (?,?,?,'2026-12-01','2026-12-01')",
        )
        .run(name, stage, owner).lastInsertRowid;
    const task = (dealId, owner, due, { done = null, important = 0 } = {}) =>
      db
        .prepare(
          "INSERT INTO tasks (title,task_type,deal_id,owner_id,due_at,completed_at,important) VALUES ('t','Связаться',?,?,?,?,?)",
        )
        .run(dealId, owner, due, done, important).lastInsertRowid;
    // сейчас — пятница 4 декабря 2026, 12:00 по Москве
    const now = Date.parse('2026-12-04T09:00:00Z');
    const a = deal('Альфа', anna),
      b = deal('Бета', anna),
      c = deal('Гамма', anna);
    deal('Дельта', boris);
    const late1 = task(a, anna, '2026-12-03T15:00:00.000Z'); // вчера
    task(b, anna, '2026-11-30T15:00:00.000Z'); // на этой неделе
    task(c, anna, '2026-10-01T15:00:00.000Z', { important: 1 }); // давно, важная
    task(a, anna, '2026-12-04T12:00:00.000Z'); // сегодня, 15:00 по Москве
    task(b, anna, '2026-12-04T06:00:00.000Z', { done: '2026-12-04T07:00:00.000Z' }); // выполнена сегодня
    task(c, anna, '2026-12-05T07:00:00.000Z'); // завтра
    task(c, anna, '2026-12-09T07:00:00.000Z'); // следующая неделя
    db.prepare("INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,'Этап изменён',?)").run(
      a,
      anna,
      '2026-12-04 08:30:00',
    );

    const day = computeDay(db, { ownerId: anna, pipelineIds: [pid], now, vis: FULL });
    assert.equal(day.period.kind, 'day');
    assert.equal(day.period.from, '2026-12-04');
    assert.equal(day.overdue.total, 3);
    assert.deepEqual(day.overdue.buckets, { today: 0, yesterday: 1, week: 1, older: 1 });
    assert.equal(day.overdue.items[0].id, late1, 'просрочка — свежая сверху');
    assert.deepEqual(day.overdue.ids.length, 3);
    assert.equal(day.important.total, 1);
    assert.equal(day.today.total, 1);
    assert.equal(day.next.total, 1, 'завтра — одна задача');
    assert.deepEqual([day.summary.done, day.summary.left, day.summary.actions], [1, 1, 1]);
    assert.equal(day.summary.yesterday, 0);
    assert.equal(day.timeline.kind, 'hours');
    assert.equal(day.timeline.items.length, 2, 'часы дня: открытая и выполненная задачи');
    // у сделки «Альфа» есть ещё открытая задача — следующий шаг при выполнении не спрашиваем
    const alpha = day.overdue.items.find(t => t.id === late1);
    assert.equal(alpha.deal_next_due, '2026-12-04T12:00:00.000Z');

    // задача со сроком на прошлой неделе выполнена в среду: в «По дням» — на среде
    task(b, anna, '2026-11-20T07:00:00.000Z', { done: '2026-12-02T09:00:00.000Z' });
    const week = computeDay(db, { ownerId: anna, pipelineIds: [pid], now, vis: FULL, period: 'week' });
    assert.deepEqual(
      week.timeline.days.map(d => [d.day.slice(8), d.done, d.open]),
      [
        ['30', 0, 1],
        ['01', 0, 0],
        ['02', 1, 0],
        ['03', 0, 1],
        ['04', 1, 1],
        ['05', 0, 1],
        ['06', 0, 0],
      ],
    );
    const sum = k => week.timeline.days.reduce((n, d) => n + d[k], 0);
    assert.deepEqual([sum('done'), sum('open')], [week.summary.done, week.summary.left], 'столбики сходятся с итогом');
    assert.equal(week.period.from, '2026-11-30');
    assert.equal(week.period.to, '2026-12-06');
    assert.equal(week.today.total, 2, 'на неделю — сегодня и завтра, просроченное не считается');
    assert.equal(week.next.total, 1, 'следующая неделя');
    assert.equal(week.timeline.kind, 'days');
    assert.equal(week.timeline.days.length, 7);
    assert.equal(week.summary.yesterday, null);
    // «Сделано» — выполненные за период списком
    assert.deepEqual([day.done.total, day.done.items[0].completed_at], [1, '2026-12-04T07:00:00.000Z']);
    assert.equal(week.done.total, 2);

    // «Изменилось»: чужие руки и автоматика; сегодня — за сутки, у недели — за неделю;
    // служебные учётки (загрузчики) не считаются
    const robot = user('claude');
    const act = (who, at) =>
      db
        .prepare("INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,'Теги изменены',?)")
        .run(a, who, at);
    act(boris, '2026-12-04 07:00:00');
    act(boris, '2026-12-01 10:00:00');
    act(null, '2026-12-03 20:00:00');
    act(robot, '2026-12-04 07:30:00');
    const changedDay = computeDay(db, { ownerId: anna, pipelineIds: [pid], now, vis: FULL });
    assert.deepEqual([changedDay.changes.span, changedDay.changes.total], ['day', 2]);
    const changedWeek = computeDay(db, { ownerId: anna, pipelineIds: [pid], now, vis: FULL, period: 'week' });
    assert.deepEqual([changedWeek.changes.span, changedWeek.changes.total], ['period', 3]);
    db.prepare('DELETE FROM activity WHERE user_id IS NULL OR user_id IN (?,?)').run(boris, robot);

    // прошедший день — план того дня: выполненные и нет, «Завтра» нет
    task(b, anna, '2026-12-03T08:00:00.000Z', { done: '2026-12-03T09:00:00.000Z' });
    const yesterday = computeDay(db, { ownerId: anna, pipelineIds: [pid], now, vis: FULL, anchor: '2026-12-03' });
    assert.equal(yesterday.period.past, true);
    assert.equal(yesterday.today.total, 2, 'план вчера: выполненная и невыполненная');
    assert.equal(yesterday.today.items[0].id, late1, 'невыполненные сверху');
    assert.equal(yesterday.summary.left, 1, 'не выполнено из плана');
    assert.equal(yesterday.summary.done, 1);
    assert.equal(yesterday.next.total, 0);
    assert.equal(day.period.past, false);

    // слепок дня: его действия за тот день списком и работа по часам — первое, последнее, по часам
    db.prepare("INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,'Примечание добавлено',?)").run(
      b,
      anna,
      '2026-12-03 06:10:00',
    );
    db.prepare("INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,'Этап изменён',?)").run(
      c,
      anna,
      '2026-12-03 14:45:00',
    );
    db.prepare("INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,'Теги изменены',?)").run(
      c,
      boris,
      '2026-12-03 10:00:00',
    );
    const snap = computeDay(db, { ownerId: anna, pipelineIds: [pid], now, vis: FULL, anchor: '2026-12-03' });
    assert.deepEqual(
      snap.actions.items.map(x => [x.deal_name, x.event]),
      [
        ['Гамма', 'Этап изменён'],
        ['Бета', 'Примечание добавлено'],
      ],
      'только свои действия того дня, последние сверху',
    );
    assert.deepEqual([snap.work.first, snap.work.last], ['2026-12-03T06:10:00Z', '2026-12-03T14:45:00Z']);
    assert.deepEqual([snap.work.hours[9], snap.work.hours[17], snap.work.hours.reduce((x, y) => x + y)], [1, 1, 2]);
    assert.equal(snap.summary.actions, 2);
    assert.equal(week.work, null, 'у недели работы по часам нет');
    const hidden = computeDay(db, {
      ownerId: anna,
      pipelineIds: [pid],
      now,
      vis: { ...FULL, see: { ...FULL.see, notes: false } },
      anchor: '2026-12-03',
    });
    assert.equal(hidden.actions.total, 0, 'без права see.notes — без списка действий');
    db.prepare('DELETE FROM activity WHERE created_at LIKE ?').run('2026-12-03%');

    const team = computeTeam(db, { userIds: [anna, boris], pipelineIds: [pid], now, vis: FULL });
    const row = Object.fromEntries(team.rows.map(r => [r.name, r]));
    assert.deepEqual([row['Анна'].overdue, row['Анна'].today, row['Анна'].done, row['Анна'].actions], [3, 1, 1, 1]);
    assert.equal(row['Анна'].hours[11], 1, 'действие в 11:30 по Москве');
    assert.equal(row['Анна'].last.event, 'Этап изменён');
    assert.equal(row['Борис'].no_task, 1);
    assert.equal(row['Борис'].last, null);
    // «Команда» за неделю: план — сегодня и завтра, выполненное за неделю (с 03.12), просрочено — на «сейчас»
    const teamWeek = computeTeam(db, { userIds: [anna], pipelineIds: [pid], now, vis: FULL, period: 'week' });
    assert.deepEqual(
      [teamWeek.period.kind, teamWeek.period.from, teamWeek.period.to],
      ['week', '2026-11-30', '2026-12-06'],
    );
    assert.deepEqual([teamWeek.rows[0].today, teamWeek.rows[0].done, teamWeek.rows[0].overdue], [2, 3, 3]);
    // вчера: план «вперёд» прошедшего дня пуст, выполненное — за тот день
    const teamPast = computeTeam(db, { userIds: [anna], pipelineIds: [pid], now, vis: FULL, anchor: '2026-12-03' });
    assert.deepEqual([teamPast.period.past, teamPast.rows[0].today, teamPast.rows[0].done], [true, 0, 1]);

    // сделка в корзине: её задачи не правятся (404 «Задача не найдена»), в «Моём дне» и «Команде» их нет
    const gone = deal('Удалённая', anna);
    task(gone, anna, '2026-12-02T15:00:00.000Z');
    task(gone, anna, '2026-12-04T13:00:00.000Z');
    db.prepare("UPDATE deals SET deleted_at='2026-12-04 08:00:00' WHERE id=?").run(gone);
    const afterTrash = computeDay(db, { ownerId: anna, pipelineIds: [pid], now, vis: FULL });
    assert.equal(afterTrash.overdue.total, 3, 'просроченная задача сделки из корзины не видна');
    assert.equal(afterTrash.today.total, 1, 'задача на сегодня сделки из корзины не видна');
    const teamAfter = computeTeam(db, { userIds: [anna], pipelineIds: [pid], now, vis: FULL });
    assert.deepEqual([teamAfter.rows[0].overdue, teamAfter.rows[0].today], [3, 1]);

    // строка задачи сделки: имя главного контакта и компания сделки; контакт в корзине — без имени
    const person = db.prepare("INSERT INTO contacts (name) VALUES ('Мария Соколова')").run().lastInsertRowid;
    const firm = db.prepare("INSERT INTO companies (name) VALUES ('ООО «Ривьера Групп»')").run().lastInsertRowid;
    db.prepare('UPDATE deals SET contact_id=?,company_id=? WHERE id=?').run(person, firm, a);
    const withNames = computeDay(db, { ownerId: anna, pipelineIds: [pid], now, vis: FULL });
    const named = withNames.overdue.items.find(t => t.id === late1);
    assert.deepEqual([named.deal_contact_name, named.deal_company_name], ['Мария Соколова', 'ООО «Ривьера Групп»']);
    db.prepare("UPDATE contacts SET deleted_at='2026-12-04 08:00:00' WHERE id=?").run(person);
    const noPerson = computeDay(db, { ownerId: anna, pipelineIds: [pid], now, vis: FULL });
    assert.equal(noPerson.overdue.items.find(t => t.id === late1).deal_contact_name, null);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('«Мой день» и «Команда»: задачи только из отмеченных воронок, без сделки — при всех воронках', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-day-pipes-'));
  const db = createDb(join(dir, 'crm.db'));
  try {
    createReportTables(db);
    const anna = db
      .prepare("INSERT INTO users (name,email,password_hash) VALUES ('Анна','anna@example.test','x')")
      .run().lastInsertRowid;
    const pipeline = name => {
      const id = db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,9)').run(name).lastInsertRowid;
      const stage = db
        .prepare("INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,'В работе',0,'active')")
        .run(id).lastInsertRowid;
      return [id, stage];
    };
    const [crg, crgStage] = pipeline('CRG'),
      [other, otherStage] = pipeline('Другая');
    const deal = stage =>
      db
        .prepare(
          "INSERT INTO deals (name,stage_id,owner_id,created_at,updated_at) VALUES ('с',?,?,'2026-12-01','2026-12-01')",
        )
        .run(stage, anna).lastInsertRowid;
    const contact = db.prepare("INSERT INTO contacts (name) VALUES ('Без сделки')").run().lastInsertRowid;
    const task = (dealId, due, done = null, contactId = null) =>
      db
        .prepare(
          "INSERT INTO tasks (title,task_type,deal_id,contact_id,owner_id,due_at,completed_at) VALUES ('t','Связаться',?,?,?,?,?)",
        )
        .run(dealId, contactId, anna, due, done).lastInsertRowid;
    const now = Date.parse('2026-12-04T09:00:00Z');
    const mine = task(deal(crgStage), '2026-12-03T15:00:00.000Z');
    task(deal(otherStage), '2026-12-03T15:00:00.000Z');
    const loose = task(null, '2026-12-02T15:00:00.000Z', null, contact);
    task(deal(crgStage), '2026-12-04T06:00:00.000Z', '2026-12-04T07:00:00.000Z');
    task(deal(otherStage), '2026-12-04T06:00:00.000Z', '2026-12-04T07:00:00.000Z');

    // просрочено сегодня (срок 10:00, сейчас 12:00) — своя группа «Сегодня» и в «осталось» дня
    const lateToday = task(deal(crgStage), '2026-12-04T07:00:00.000Z');
    // действия Анны: одно в сделке CRG, одно в другой воронке
    const act = dealId =>
      db
        .prepare(
          "INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,'Этап изменён','2026-12-04 08:00:00')",
        )
        .run(dealId, anna);
    act(deal(crgStage));
    act(deal(otherStage));

    const one = computeDay(db, { ownerId: anna, pipelineIds: [crg], allPipelines: false, now, vis: FULL });
    assert.equal(one.overdue.items.find(t => t.id === lateToday).age, 'today');
    assert.deepEqual(one.overdue.buckets, { today: 1, yesterday: 1, week: 0, older: 0 });
    assert.equal(one.summary.left, 1, '«осталось» — и просроченное сегодня');
    assert.equal(one.summary.actions, 1, 'действия — только в сделках CRG');
    assert.deepEqual([one.work.hours[11], one.actions.total], [1, 1]);
    assert.deepEqual(
      one.overdue.items.map(t => t.id).filter(id => id !== lateToday),
      [mine],
      'просрочено — только CRG, без чужой воронки и без задачи контакта',
    );
    assert.equal(one.summary.done, 1, 'выполнено — только CRG');
    assert.equal(one.done.total, 1);

    const all = computeDay(db, { ownerId: anna, pipelineIds: [crg, other], allPipelines: true, now, vis: FULL });
    assert.deepEqual(
      all.overdue.items.map(t => t.id).sort((a, b) => a - b),
      [mine, mine + 1, loose, lateToday].sort((a, b) => a - b),
      'все воронки — и задача без сделки',
    );
    assert.equal(all.summary.done, 2);
    assert.equal(all.summary.actions, 2, 'при всех воронках — все действия');

    const team = computeTeam(db, { userIds: [anna], pipelineIds: [crg], allPipelines: false, now, vis: FULL });
    const row = team.rows.find(r => r.id === anna);
    assert.deepEqual([row.overdue, row.done, row.actions], [2, 1, 1], '«Команда» считает так же');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
