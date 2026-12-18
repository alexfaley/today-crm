// Общие правила отчётов: работа — только действия людей, база в исходящей
// воронке не брошена и не «без задачи», «ping 1» — пинг, пинги и касания на «Отчётах» и в «Сравнении» сходятся.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { computeReport, createReportTables } from '../server/reports.js';
import { computeCompare } from '../server/report-compare.js';
import { computeDay } from '../server/report-day.js';
import { INTEGRATION_VISIBILITY as FULL } from '../server/access/policy.js';
import {
  baseStages,
  firstTouchAt,
  guessRoles,
  humanOf,
  noTaskProblem,
  outboundPipelines,
  pingsOf,
  reachOf,
  serviceUsers,
} from '../server/report-rules.js';

const H = 3600000,
  DAY = 24 * H;

test('правила: роли по названиям, база, пинги, касания людей, шаги по ролям', () => {
  const stages = [
    { id: 1, pipeline_id: 7, name: 'База 1', kind: 'active', sort_order: 0 },
    { id: 2, pipeline_id: 7, name: 'Написали в холод', kind: 'active', sort_order: 1 },
    { id: 3, pipeline_id: 7, name: 'ЗАИНТЕРЕсован', kind: 'active', sort_order: 2 },
    { id: 4, pipeline_id: 7, name: 'ping 1', kind: 'active', sort_order: 3 },
    { id: 5, pipeline_id: 7, name: 'Успешно', kind: 'won', sort_order: 10000 },
    { id: 6, pipeline_id: 8, name: 'Новая заявка', kind: 'active', sort_order: 0 },
  ];
  const roles = guessRoles(stages);
  assert.equal(roles[4], 'ping', '«ping 1» — пинг');
  assert.equal(roles[2], 'first_touch');
  assert.equal(roles[3], 'replied');
  const outbound = outboundPipelines([7, 8], stages, roles);
  assert.deepEqual([...outbound], [7]);
  assert.deepEqual([...baseStages(stages, roles, outbound)], [1], 'база — этапы до первого касания');

  const human = humanOf(new Set([99]));
  assert.equal(human(null), false, 'без автора — не человек');
  assert.equal(human(99), false, 'служебная учётка — не человек');
  assert.equal(human(5), true);

  const stageById = new Map(stages.map(s => [s.id, s]));
  const t0 = Date.UTC(2026, 10, 2, 9);
  const touch = firstTouchAt(
    {
      created: t0,
      moves: [
        { stage: 2, user: null, at: t0 + H },
        { stage: 2, user: 5, at: t0 + 5 * H },
      ],
      outgoing: [],
      done: [],
      notes: [{ user: 99, at: t0 + 2 * H }],
    },
    { stageById, ftOrder: 1, human },
  );
  assert.equal(touch, t0 + 5 * H, 'перенос без автора и примечание Claude касанием не считаются');

  const pings = pingsOf(
    {
      firstTouch: touch,
      firstReply: t0 + 4 * DAY,
      moves: [
        { stage: 4, user: 5, at: t0 + DAY },
        { stage: 4, user: null, at: t0 + 2 * DAY },
        { stage: 4, user: 5, at: t0 + 5 * DAY },
      ],
      done: [{ type: 'пинг', user: 5, at: t0 + DAY + H }],
      outgoing: [{ user: 5, at: t0 + 3 * DAY }],
    },
    { roles, human },
  );
  assert.deepEqual(
    pings.map(p => p.at),
    [t0 + DAY, t0 + 3 * DAY],
    'один пинг в день, без автора не пинг, после ответа не пинг',
  );

  // этап-пинг стоит после «ЗАИНТЕРЕсован», но ответом не считается: шаг — по роли этапа
  const reached = reachOf(
    'replied',
    { stage: 4, moves: [{ stage: 4, user: 5, at: t0 + DAY }], incoming: [], done: [] },
    { stageById, roles },
  );
  assert.deepEqual(reached, { at: null, ever: false });

  assert.equal(noTaskProblem({ firstTouch: 1, openTask: false, outbound: false, idleMs: 0, abandonMs: DAY }), true);
  assert.equal(
    noTaskProblem({ firstTouch: 1, openTask: false, outbound: true, idleMs: 0, abandonMs: DAY }),
    false,
    'в исходящей воронке после холодного сообщения задачу не ставят',
  );
  assert.equal(
    noTaskProblem({ firstTouch: 1, openTask: false, outbound: true, idleMs: 2 * DAY, abandonMs: DAY }),
    true,
  );
});

test('отчёты, «Сравнение» и «Мой день» на исходящей воронке: база, загрузчики, Claude', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-rules-'));
  const db = createDb(join(dir, 'crm.db'));
  try {
    createReportTables(db);
    db.exec('DROP TRIGGER IF EXISTS trg_deal_stage_insert; DROP TRIGGER IF EXISTS trg_deal_stage_update;');
    const user = (name, email) =>
      db.prepare("INSERT INTO users (name,email,password_hash) VALUES (?,?,'x')").run(name, email).lastInsertRowid;
    const masha = user('Маша', 'masha@example.test'),
      claude = user('Claude', 'claude@example.test');
    assert.deepEqual([...serviceUsers(db, {})], [claude], 'служебная учётка угадана по почте');
    assert.deepEqual([...serviceUsers(db, { service_users: [] })], [], 'сохранённый выбор важнее угадывания');

    const pid = db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Холод',9)").run().lastInsertRowid;
    const st = (name, order, kind = 'active') =>
      db.prepare('INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,?,?,?)').run(pid, name, order, kind)
        .lastInsertRowid;
    const s = { base: st('База 1', 0), cold: st('Написали в холод', 1), ping: st('ping 1', 2) };
    st('Успешно', 10000, 'won');
    const loaded = '2026-11-02 07:00:00';
    const deal = (name, stage, updated = loaded) =>
      db
        .prepare('INSERT INTO deals (name,stage_id,owner_id,created_at,updated_at) VALUES (?,?,?,?,?)')
        .run(name, stage, masha, loaded, updated).lastInsertRowid;
    const move = (id, to, at, who) =>
      db
        .prepare(
          'INSERT INTO deal_stage_history (deal_id,from_stage_id,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at) VALUES (?,?,?,?,?,?,?)',
        )
        .run(id, null, pid, to, 'x', who, at);
    const note = (id, who, at) =>
      db.prepare("INSERT INTO notes (deal_id,user_id,body,created_at) VALUES (?,?,'x',?)").run(id, who, at);

    // в базе: Claude оставил примечание при загрузке — касания нет, в брошенные не идёт
    const inBase = deal('База', s.base);
    move(inBase, s.base, loaded, null);
    note(inBase, claude, loaded);
    // перенос из ОМА без автора на «Написали в холод» — касания нет, сделка не в базе
    const migrated = deal('Перенос', s.cold);
    move(migrated, s.cold, '2026-11-02 07:01:00', null);
    // Маша написала, напомнила и оставила примечание личным ключом MCP: запись от её имени, это её работа
    const worked = deal('Работа', s.ping, '2026-11-06 07:00:00');
    move(worked, s.base, loaded, null);
    move(worked, s.cold, '2026-11-03 07:00:00', masha);
    move(worked, s.ping, '2026-11-05 07:00:00', masha);
    note(worked, masha, '2026-11-06 07:00:00');

    const now = Date.parse('2026-12-05T12:00:00Z');
    const q = { pipelineIds: [pid], from: '2026-11-01', to: '2026-11-30', now };
    const r = computeReport(db, q);
    const drill = key =>
      computeReport(db, { ...q, drill: key })
        .drill.deals.map(d => d.name)
        .sort();
    assert.equal(r.outbound, true);
    assert.equal(r.total.leads, 3, 'загружено в базу');
    assert.equal(r.total.first_touches, 1, 'касание — только у Маши');
    assert.equal(r.total.base_waiting, 2);
    assert.deepEqual(drill('m.all.abandoned'), ['Перенос', 'Работа'], 'база не брошена');
    assert.equal(r.total.abandoned_pct, 100, 'доля брошенных — от открытых без базы');
    assert.deepEqual(drill('m.all.followup'), ['Работа']);
    assert.deepEqual(drill('ctl.all.no_task'), ['Работа'], 'без задачи в базе — после простоя дольше порога');
    const rp = r.reaction_by_pipeline[0];
    assert.equal(rp.outbound, true);
    assert.equal(rp.all.buckets[0].label, 'до 1 дня', 'корзины базы — в днях');
    assert.equal(r.ceo.cards.find(c => c.key === 'leads').status, 'none', 'полная цифра без плашки «Мало данных»');
    assert.equal(
      computeReport(db, { ...q, lang: 'en', drill: 'm.all.abandoned' }).drill.title,
      'All managers · abandoned now',
    );

    const cmp = computeCompare(db, q);
    assert.deepEqual(
      cmp.managers.map(m => m.name),
      ['Маша'],
      'служебная учётка в «Сравнение» не попадает',
    );
    const v = cmp.managers[0].values;
    assert.equal(v.first_touches.v, r.total.first_touches, 'касания на вкладках сходятся');
    assert.equal(v.pings.v, 1, 'пинг — переход на «ping 1»; примечание пингом не считается');
    assert.equal(
      cmp.metrics.some(m => m.key === 'messages'),
      false,
      'без переписки в CRM строки «Звонков и сообщений» нет',
    );

    const day = computeDay(db, { ownerId: masha, pipelineIds: [pid], now, vis: FULL });
    assert.equal(day.no_task.total, 2, '«Мой день»: база в «без задач» не идёт');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// «Сумма в работе»: открытые сделки на этапе КП и дальше, щелчок — эти сделки
test('сумма в работе: бюджет открытых сделок с этапа «КП», без бюджета считаются отдельно', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-late-'));
  const db = createDb(join(dir, 'crm.db'));
  try {
    createReportTables(db);
    const owner = db
      .prepare("INSERT INTO users (name,email,password_hash) VALUES ('Оля','olya@example.test','x')")
      .run().lastInsertRowid;
    const pid = db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Продажи',1)").run().lastInsertRowid;
    const st = (name, order, kind = 'active') =>
      db.prepare('INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,?,?,?)').run(pid, name, order, kind)
        .lastInsertRowid;
    const fresh = st('Новая заявка', 0),
      kp = st('Отправили КП', 1),
      contract = st('Договор', 2),
      won = st('Успешно', 10000, 'won');
    const deal = (name, stage, price) =>
      db
        .prepare("INSERT INTO deals (name,stage_id,owner_id,price,created_at) VALUES (?,?,?,?,'2026-11-10 09:00:00')")
        .run(name, stage, owner, price);
    deal('Ранняя', fresh, 100);
    deal('На КП', kp, 200);
    deal('Договор без бюджета', contract, 0);
    deal('Выиграна', won, 500);
    const q = { pipelineIds: [pid], from: '2026-11-01', to: '2026-11-30', now: Date.parse('2026-12-05T12:00:00Z') };
    const t = computeReport(db, q).total;
    assert.deepEqual([t.late, t.late_sum, t.late_priced, t.late_stages], [2, 200, 1, true]);
    const drill = computeReport(db, { ...q, drill: 'm.all.late' }).drill;
    assert.deepEqual(drill.deals.map(d => d.name).sort(), ['Договор без бюджета', 'На КП']);
    // воронка без этапов КП и встречи: считать не с чего
    db.prepare("UPDATE stages SET name='Думает' WHERE id=?").run(kp);
    assert.equal(computeReport(db, q).total.late_stages, false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Проверка отчётов: «ответил» — только после первого касания (заявка до касания — обращение), доля ответивших
// не больше 100%, скорость ответа — от первого неотвеченного входящего, вопрос директору про лидов без касания —
// только о входящих лидах
test('входящая воронка: ответ после касания, доли не больше 100%, скорость ответа от первого входящего', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-replies-'));
  const db = createDb(join(dir, 'crm.db'));
  try {
    createReportTables(db);
    db.exec('DROP TRIGGER IF EXISTS trg_deal_stage_insert; DROP TRIGGER IF EXISTS trg_deal_stage_update;');
    const masha = db
      .prepare("INSERT INTO users (name,email,password_hash) VALUES ('Маша','masha@example.test','x')")
      .run().lastInsertRowid;
    const pid = db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Заявки',9)").run().lastInsertRowid;
    const st = (name, order, kind = 'active') =>
      db.prepare('INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,?,?,?)').run(pid, name, order, kind)
        .lastInsertRowid;
    const fresh = st('Новая заявка', 0);
    st('Взяли в работу', 1);
    st('Успешно', 10000, 'won');
    const at = h => new Date(Date.parse('2026-11-10T07:00:00Z') + h * H).toISOString().replace('T', ' ').slice(0, 19);
    const deal = name =>
      db
        .prepare('INSERT INTO deals (name,stage_id,owner_id,created_at,updated_at) VALUES (?,?,?,?,?)')
        .run(name, fresh, masha, at(0), at(0)).lastInsertRowid;
    const msg = (id, direction, h, who = null) =>
      db
        .prepare(
          "INSERT INTO deal_communications (deal_id,user_id,kind,direction,body,created_at) VALUES (?,?,'message',?,'x',?)",
        )
        .run(id, who, direction, at(h));
    // А: заявка, ответ менеджера, два вопроса подряд, один ответ через 3 часа после первого вопроса
    const a = deal('А');
    msg(a, 'incoming', 0);
    msg(a, 'outgoing', 1, masha);
    msg(a, 'incoming', 2);
    msg(a, 'incoming', 3);
    msg(a, 'outgoing', 5, masha);
    // Б: заявка, менеджер написал, клиент молчит — не ответил
    const b = deal('Б');
    msg(b, 'incoming', 0);
    msg(b, 'outgoing', 1, masha);
    // В: заявка, никто не написал
    msg(deal('В'), 'incoming', 0);

    const now = Date.parse('2026-12-05T12:00:00Z');
    const q = { pipelineIds: [pid], from: '2026-11-01', to: '2026-11-30', now };
    const only = computeReport(db, { ...q, scope: 'new' });
    assert.equal(only.total.touched, 2);
    assert.equal(only.total.replied, 1, 'заявка до касания — не ответ');
    assert.equal(only.total.replied_pct, 50);
    assert.equal(only.total.reply_median_min, 180, 'от первого из двух вопросов подряд до ответа');
    const all = computeReport(db, q);
    assert.deepEqual([all.total.worked, all.total.replied, all.total.replied_pct], [2, 1, 50]);
    assert.deepEqual(
      computeReport(db, { ...q, drill: 'm.all.replied' }).drill.deals.map(d => d.name),
      ['А'],
    );
    const ask = all.ceo.questions.find(x => /первого касания/.test(x));
    assert.match(ask, /^1 /, 'без касания — один входящий лид');
    assert.equal(
      all.ceo.questions.some(x => /бюджет/.test(x)),
      false,
      'вопрос о бюджете — только когда успешные за период есть',
    );
    const cmp = computeCompare(db, q).managers[0].values;
    assert.deepEqual([cmp.replied.v, cmp.replied_pct.v], [1, 50], '«Сравнение» считает так же');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
