// До оптимизации. Сверяем полный ответ, включая порядок сделок при одинаковых датах.
// Копии вычислений внизу не используют новый обход сделок.
import { computeTeam, periodBounds } from '../server/report-day.js';
import { presentAllWith } from '../server/access/present.js';
import { reportBytes } from '../server/report-json.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb } from '../server/db.js';
import { ts as currentTs, computeReport, createReportTables, setReportRoles, readSettings } from '../server/reports.js';
import { computeCompare, COMPARE_METRICS } from '../server/report-compare.js';
import { pickTab, REPORT_TABS } from '../server/report-tabs.js';
import { taskSqlFor, historySqlFor, dealSqlFor, INTEGRATION_VISIBILITY as FULL } from '../server/access/policy.js';
import { translate, pluralFor, intlFor } from '../src/i18n.js';
import {
  baseStages,
  firstTouchAt,
  firstTouchOrders,
  humanOf,
  noTaskProblem,
  outboundPipelines,
  outboundPipelines as outboundOf,
  pingsOf,
  reachOf,
  rolesFor,
  serviceUsers,
} from '../server/report-rules.js';
const REPORT_COMMS_SQL =
  'SELECT deal_id,direction,user_id,created_at FROM deal_communications WHERE deal_id IN (@IDS) ORDER BY deal_id,created_at,id';
const MSK = 3 * 3600000,
  MIN = 60000,
  HOUR = 3600000,
  DAY = 86400000;

test('даты SQLite, часовые пояса, начало эпохи и некорректные даты разбираются по-прежнему', () => {
  for (const value of [
    null,
    0,
    Infinity,
    '0001-01-01 00:00:00',
    '1970-01-01 00:00:00',
    '2024-02-29 12:34:56',
    '2026-02-31 23:59:59',
    '2026-11-30 24:00:00',
    '2026-12-01 00:00:00.500',
    '2026-12-01T04:30:01+03:00',
    '2026-13-40 29:99:67',
    'нет',
  ])
    assert.equal(currentTs(value), ts(value), String(value));
});

test('отчёт, вкладки и сравнение совпадают с прежним расчётом, в том числе за границей порции', () => {
  const db = createDb(':memory:');
  try {
    createReportTables(db);
    db.exec(`DROP TRIGGER IF EXISTS trg_deal_stage_insert; DROP TRIGGER IF EXISTS trg_deal_stage_update;`);
    const insert = (sql, ...args) => Number(db.prepare(sql).run(...args).lastInsertRowid);
    const [alice, bob, bot] = ['anna', 'boris', 'bot'].map(name =>
      insert("INSERT INTO users (name,email,password_hash) VALUES (?,?,'x')", name, name + '@example.test'),
    );
    const [inbound, outbound] = ['Заявки', 'Холодная база'].map(name =>
      insert('INSERT INTO pipelines (name,sort_order) VALUES (?,9)', name),
    );
    const stage = (pid, name, i, kind = 'active') =>
      insert('INSERT INTO stages (pipeline_id,name,sort_order,kind) VALUES (?,?,?,?)', pid, name, i, kind);
    const start = stage(inbound, 'Новая', 1),
      offer = stage(inbound, 'КП', 2),
      won = stage(inbound, 'Успех', 3, 'won'),
      lost = stage(inbound, 'Отказ', 4, 'lost');
    const base = stage(outbound, 'База', 1),
      touch = stage(outbound, 'Контакт', 2),
      ping = stage(outbound, 'Пинг', 3);
    setReportRoles(db, outbound, { [touch]: 'first_touch', [ping]: 'ping' });
    const first = '2026-11-01 21:00:00',
      last = '2026-11-30 20:59:59',
      old = '2026-10-30 21:00:00';
    const deal = db.prepare(
      'INSERT INTO deals (name,stage_id,owner_id,price,source,loss_reason,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    );
    const history = db.prepare(
      "INSERT INTO deal_stage_history(deal_id,from_stage_id,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at) VALUES(?,?,?,?,'этап',?,?)",
    );
    const msg = db.prepare(
      "INSERT INTO deal_communications(deal_id,user_id,kind,direction,body,created_at) VALUES(?,?,'message',?,'тест',?)",
    );
    const task = db.prepare(
      "INSERT INTO tasks(title,deal_id,owner_id,task_type,created_at,due_at,completed_at,deleted_at) VALUES('тест',?,?,?,?,?,?,?)",
    );
    const note = db.prepare("INSERT INTO notes(deal_id,user_id,body,created_at) VALUES(?,?,'тест',?)");
    const ids = [];
    for (let i = 0; i < 1100; i++) {
      const st = [start, offer, won, lost, base, touch, ping][i % 7],
        owner = [alice, bob, null, bot, alice][i % 5];
      const created = i % 4 ? first : old;
      const id = Number(
        deal.run(
          'Обращение ' + i,
          st,
          owner,
          i % 3 ? 150.25 : 0,
          i % 3 ? ' сайт ' : '',
          i % 4 ? 'цена' : '',
          created,
          last,
        ).lastInsertRowid,
      );
      ids.push(id);
      if (i % 11 === 0) continue;
      history.run(id, null, inbound, start, null, created);
      history.run(id, start, outbound, touch, bob, first);
      if (i % 2) history.run(id, touch, outbound, ping, alice, '2026-11-02 21:01:00');
      history.run(id, touch, st >= base ? outbound : inbound, st, owner, last);
      // Строки старого этапа добавили после закрытия, несколько переходов в одну секунду.
      if (i % 5 === 0) {
        history.run(id, st, inbound, start, bob, first);
        history.run(id, start, st >= base ? outbound : inbound, st, alice, first);
      }
      task.run(id, alice, 'пинг', old, first, i % 5 ? first : null, i % 13 ? null : last);
      task.run(id, bob, i % 2 ? 'КП' : 'Встреча', first, old, i % 7 ? null : last, null);
      if (i % 17 === 0) task.run(id, alice, 'пинг', last, 'не дата', null, null);
      note.run(id, owner, i % 9 ? first : 'не дата');
    }
    for (const id of ids.reverse()) {
      msg.run(id, null, 'incoming', old);
      msg.run(id, bob, 'outgoing', first);
      msg.run(id, bot, 'outgoing', '2026-11-02 21:02:00');
      msg.run(id, alice, 'outgoing', '2026-11-02 21:03:00');
      msg.run(id, null, 'incoming', '2026-11-03 08:00:00');
      msg.run(id, null, 'incoming', '2026-11-03 09:00:00');
      msg.run(id, alice, 'outgoing', last);
    }
    db.prepare('UPDATE deals SET deleted_at=? WHERE id=?').run(last, ids[0]);
    const q = {
      pipelineIds: [inbound, outbound],
      from: '2026-11-01',
      to: '2026-11-30',
      now: Date.parse('2026-12-15T12:00:00Z'),
    };
    for (const filter of [
      {},
      { pipelineIds: [inbound], allPipelines: false, period: 'week' },
      { pipelineIds: [outbound], vis: { ...FULL, deals: 'own', me: alice } },
      { vis: null },
      { userIds: [] },
    ]) {
      const args = { pipelineIds: q.pipelineIds, now: q.now, userIds: [alice, bob, bot], vis: FULL, ...filter };
      assert.deepEqual(computeTeam(db, args), oldTeam(db, args));
    }
    for (const filter of [
      {},
      { scope: 'new', ownerIds: [alice], lang: 'en' },
      { pipelineIds: [outbound], scope: 'new' },
      { from: '2026-12-01', to: '2026-12-05', lang: 'sr' },
      { ownerIds: [-7] },
    ]) {
      const args = { ...q, ...filter };
      const expected = oldReport(db, args);
      const actual = computeReport(db, args);
      assert.deepEqual(actual, expected);
      assert.equal(Buffer.from(reportBytes(actual)).toString(), JSON.stringify(expected));
      for (const tab of REPORT_TABS)
        assert.deepEqual(pickTab(computeReport(db, { ...args, tab }), tab), pickTab(expected, tab));
      assert.deepEqual(computeReport(db, { ...args, details: true }), oldReport(db, { ...args, details: true }));
    }
    for (const drill of [
      'm.all.worked',
      'm.all.replied',
      'm.all.abandoned',
      'm.all.won_period',
      'ceo.check',
      'ctl.all.overdue',
      'src.0.leads',
      'coh.2026-11-02.touched',
      'st.' + start + '.passed',
      'st.' + offer + '.now',
      'funnel.reached.' + touch,
      'funnel.now.' + base,
      'нет',
    ]) {
      const args = { ...q, drill };
      assert.deepEqual(computeReport(db, args), oldReport(db, args), drill);
    }
    for (const filter of [
      {},
      { allowIds: [bob], managerIds: [bob, bot], lang: 'en' },
      { pipelineIds: [outbound], abandonDays: 40 },
      { from: '2026-12-01', to: '2026-12-31' },
    ]) {
      const args = { ...q, ...filter };
      assert.deepEqual(computeCompare(db, args), oldCompare(db, args));
    }
    for (const { key } of COMPARE_METRICS) {
      const args = { ...q, drill: 'c.' + alice + '.' + key, vis: FULL };
      assert.deepEqual(computeCompare(db, args), oldCompare(db, args), key);
    }
    for (const vis of [null, { ...FULL, deals: 'own', me: alice }]) {
      const args = { ...q, drill: 'c.' + bob + '.messages', vis };
      assert.deepEqual(computeCompare(db, args), oldCompare(db, args));
    }
    db.exec('ANALYZE');
    for (const ownerIds of [[], [alice], [alice, bob]]) {
      const args = { ...q, ownerIds, details: true };
      assert.deepEqual(computeReport(db, args), oldReport(db, args));
    }
  } finally {
    db.close();
  }
});

test('полный JSON по частям, точные пороги времени и пять самых давних сделок при равных датах', () => {
  const db = createDb(':memory:');
  try {
    createReportTables(db);
    const pid = db.prepare("INSERT INTO pipelines(name,sort_order) VALUES('Входящие',10)").run().lastInsertRowid;
    const stage = db.prepare('INSERT INTO stages(pipeline_id,name,sort_order,kind) VALUES(?,?,?,?)');
    const active = stage.run(pid, 'КП', 1, 'active').lastInsertRowid;
    const lost = stage.run(pid, 'Отказ', 2, 'lost').lastInsertRowid;
    const owner = db
      .prepare("INSERT INTO users(name,email,password_hash) VALUES('Саша','owner@example.test','x')")
      .run().lastInsertRowid;
    const insert = db.prepare(
      'INSERT INTO deals(name,stage_id,owner_id,price,loss_reason,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
    );
    const note = db.prepare("INSERT INTO notes(deal_id,user_id,body,created_at) VALUES(?,?,'тест',?)");
    const start = Date.parse('2026-11-02T08:00:00Z');
    const delays = [0, 15 * 60000 - 1, 15 * 60000, HOUR, HOUR + 1, 4 * HOUR, DAY, 7 * DAY];
    db.transaction(() => {
      for (let i = 0; i < 2305; i++) {
        const created = start + (i % 9) * HOUR,
          at = new Date(created).toISOString();
        const id = insert.run(
          'Тест "🚀"\n' + i,
          i % 3 === 0 ? lost : active,
          owner,
          i / 100,
          'Дорого "или нет"',
          at,
          at,
        ).lastInsertRowid;
        note.run(id, owner, new Date(created + delays[i % delays.length]).toISOString());
      }
    })();
    const args = { pipelineIds: [pid], from: '2026-11-01', to: '2026-11-30', now: Date.parse('2026-12-15T12:00:00Z') };
    const expected = oldReport(db, args),
      actual = computeReport(db, args);
    assert.ok(
      expected.control.length > 1024 &&
        expected.abandoned.length > 1024 &&
        expected.lost_reasons.items[0].deals.length > 512,
    );
    assert.equal(expected.stage_times[0].stuck.length, 5);
    assert.deepEqual(actual, expected);
    assert.equal(Buffer.from(reportBytes(actual)).toString(), JSON.stringify(expected));
    for (const tab of REPORT_TABS)
      assert.equal(Buffer.from(reportBytes(pickTab(actual, tab))).toString(), JSON.stringify(pickTab(expected, tab)));
  } finally {
    db.close();
  }
});

// общий пустой список для строк отчёта без просроченных задач и ответов: тысячи пустых массивов стоили памяти;
// списки строк после расчёта не меняются
const NONE = Object.freeze([]);
const parseDate = s => {
  const t = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return Number.isFinite(t) ? t : null;
};
// дата из базы → миллисекунды; уже разобранное число — как есть (неразборчивое — null)
const ts = v => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  return v ? parseDate(String(v)) : null;
};
// дата разбирается один раз при загрузке (скорость и память): прежде одна и та же строка разбиралась
// в отчёте по нескольку раз. Пустая — null, непустая неразборчивая — Infinity: проверки «есть ли дата» дают то же,
// а ts() — null, как от строки
const dateNum = v => (v ? (parseDate(String(v)) ?? Infinity) : null);
const datesToNum = (rows, fields) => {
  for (const row of rows) for (const f of fields) row[f] = dateNum(row[f]);
  return rows;
};
const median = list => {
  if (!list.length) return null;
  const a = [...list].sort((x, y) => x - y),
    m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const hm = s => {
  const [h, m] = String(s).split(':').map(Number);
  return h + (m || 0) / 60;
};

// details — добавить в ответ построчно сделки периода (для API: скорость реакции по каждой сделке)
function oldReport(
  db,
  {
    pipelineIds,
    from,
    to,
    ownerIds = [],
    abandonDays,
    now = Date.now(),
    details = false,
    drill = '',
    scope: reportScope = 'all',
    lang = 'ru',
  },
) {
  const settings = readSettings(db);
  const allMode = reportScope !== 'new';
  const abandon = Number(abandonDays) > 0 ? Number(abandonDays) : settings.abandon_days;
  const startH = hm(settings.work_start),
    endH = hm(settings.work_end),
    days = settings.work_days;
  const isWorking = ms => {
    const d = new Date(ms + MSK),
      h = d.getUTCHours() + d.getUTCMinutes() / 60;
    return days.includes(d.getUTCDay()) && h >= startH && h < endH;
  };
  const fromMs = Date.parse(from + 'T00:00:00Z') - MSK,
    toMs = Date.parse(to + 'T00:00:00Z') - MSK + DAY;
  const span = toMs - fromMs,
    prevFrom = fromMs - span;
  const workingDays = (() => {
    let n = 0;
    for (let t = fromMs; t < Math.min(toMs, now); t += DAY)
      if (days.includes(new Date(t + MSK + 12 * HOUR).getUTCDay())) n++;
    return Math.max(1, n);
  })();

  const pIn = pipelineIds.map(() => '?').join(',');
  const stages = db
    .prepare(
      `SELECT id,pipeline_id,name,color,kind,sort_order FROM stages WHERE pipeline_id IN (${pIn}) ORDER BY pipeline_id,sort_order,id`,
    )
    .all(...pipelineIds);
  const roles = rolesFor(db, pipelineIds, stages);
  const stageById = new Map(stages.map(s => [s.id, s]));
  // «Сумма в работе»: открытые сделки на этапе «КП» и дальше — с первого этапа воронки с ролью
  // «КП» или «Встреча» (разметка «Отчёты → Настройка», без неё — по названиям). Воронка без таких этапов не считается
  const lateFrom = new Map();
  for (const st of stages)
    if (st.kind === 'active' && ['proposal', 'meeting'].includes(roles[st.id]))
      lateFrom.set(st.pipeline_id, Math.min(lateFrom.get(st.pipeline_id) ?? Infinity, st.sort_order));
  const isLate = r =>
    !r.won &&
    !r.lost &&
    r.stage.kind === 'active' &&
    r.stage.sort_order >= (lateFrom.get(r.stage.pipeline_id) ?? Infinity);
  const firstTouchOrder = firstTouchOrders(stages, roles); // pipeline → порядковый номер первого этапа-касания
  // тип воронки: исходящая (база, пинги) или входящая (заявки) — от него зависят пороги реакции, база и «Контроль»
  const outboundPipelines = outboundOf(pipelineIds, stages, roles);
  const outbound = outboundPipelines.size === pipelineIds.length;
  const base = baseStages(stages, roles, outboundPipelines);
  // работа — только действия людей (server/report-rules.js): без автора и от служебных учёток не считается
  const service = serviceUsers(db, settings),
    human = humanOf(service);
  const users = db.prepare('SELECT id,name FROM users').all(),
    userName = new Map(users.map(u => [u.id, u.name]));

  const ownerSql = ownerIds.length ? ` AND d.owner_id IN (${ownerIds.map(() => '?').join(',')})` : '';
  const allDeals = db
    .prepare(
      `SELECT d.id,d.name,d.owner_id,d.stage_id,d.price,d.source,d.loss_reason,d.created_at,d.updated_at FROM deals d JOIN stages s ON s.id=d.stage_id
    WHERE d.deleted_at IS NULL AND s.pipeline_id IN (${pIn})${ownerSql}`,
    )
    .all(...pipelineIds, ...ownerIds);
  datesToNum(allDeals, ['created_at', 'updated_at']);
  // одинаковые источники и причины отказа — одной строкой на все сделки
  const shared = new Map(),
    same = v => {
      if (typeof v !== 'string') return v;
      if (!shared.has(v)) shared.set(v, v);
      return shared.get(v);
    };
  // строки базы переложены в обычные объекты одной формы: так V8 хранит их компактно (память)
  for (let i = 0; i < allDeals.length; i++) {
    const d = allDeals[i];
    allDeals[i] = {
      id: d.id,
      name: d.name,
      owner_id: d.owner_id,
      stage_id: d.stage_id,
      price: d.price,
      source: same(d.source),
      loss_reason: same(d.loss_reason),
      created_at: d.created_at,
      updated_at: d.updated_at,
    };
  }
  const inRange = (ms, a, b) => ms != null && ms >= a && ms < b;
  const ids = allDeals.map(d => d.id);
  // номера сделок — одним параметром JSON: текст SQL с тысячами номеров разбирается дольше самого чтения
  const idsJson = JSON.stringify(ids);
  // переписка, задачи, примечания сделок — столбцами (память): по всем воронкам это сотни тысяч записей,
  // объект на каждую держал десятки мегабайт. Первый столбец запроса — deal_id; записи сделки связаны цепочкой
  // в том порядке, в каком пришли из базы; даты разбираются один раз, одинаковые строки хранятся одной копией.
  // Возвращает of(id) — записи одной сделки объектами, на время её расчёта
  const strings = new Map();
  const columns = (sql, fields, dates) => {
    const cols = fields.map(() => []),
      next = [],
      head = new Map(),
      tail = new Map();
    if (ids.length)
      for (const row of db
        .prepare(sql.replace('@IDS', 'SELECT value FROM json_each(@ids)'))
        .raw()
        .iterate({ ids: idsJson })) {
        const i = next.length;
        next.push(-1);
        if (head.has(row[0])) next[tail.get(row[0])] = i;
        else head.set(row[0], i);
        tail.set(row[0], i);
        fields.forEach((f, k) => {
          let v = row[k + 1];
          if (dates.includes(f)) v = dateNum(v);
          else if (typeof v === 'string') {
            if (!strings.has(v)) strings.set(v, v);
            v = strings.get(v);
          }
          cols[k].push(v);
        });
      }
    tail.clear();
    return id => {
      const out = [];
      for (let i = head.get(id) ?? -1; i !== -1; i = next[i]) {
        const row = {};
        fields.forEach((f, k) => (row[f] = cols[k][i]));
        out.push(row);
      }
      return out;
    };
  };
  // история этапов — плоскими массивами чисел (скорость и память): по всем воронкам это 800 000 записей,
  // объект со строкой даты на каждую держал сотни мегабайт. Дата разбирается один раз тем же ts(); записи сделки —
  // подряд, в прежнем порядке (по времени, затем по номеру). histOf(id) отдаёт записи одной сделки на время расчёта
  const histStage = [],
    histUser = [],
    histTime = [],
    histAt = new Map(); // id сделки → начало * 2^20 + число записей
  if (ids.length)
    for (const row of db
      .prepare(
        'SELECT deal_id,to_stage_id,user_id,created_at FROM deal_stage_history WHERE deal_id IN (SELECT value FROM json_each(@ids)) ORDER BY deal_id,created_at,id',
      )
      .raw()
      .iterate({ ids: idsJson })) {
      const at = histAt.get(row[0]);
      if (at === undefined) histAt.set(row[0], histStage.length * 2 ** 20 + 1);
      else histAt.set(row[0], at + 1);
      histStage.push(row[1]);
      histUser.push(row[2] ?? -1);
      histTime.push(ts(row[3]) ?? Number.NaN);
    }
  const histOf = id => {
    const at = histAt.get(id);
    if (at === undefined) return [];
    const start = Math.floor(at / 2 ** 20),
      end = start + (at % 2 ** 20),
      out = [];
    for (let i = start; i < end; i++)
      out.push({
        to_stage_id: histStage[i],
        user_id: histUser[i] === -1 ? null : histUser[i],
        created_at: histTime[i],
      });
    return out;
  };
  const commsOf = columns(REPORT_COMMS_SQL, ['direction', 'user_id', 'created_at'], ['created_at']);
  const tasksOf = columns(
    'SELECT deal_id,owner_id,task_type,due_at,created_at,completed_at,deleted_at FROM tasks WHERE deal_id IN (@IDS)',
    ['owner_id', 'task_type', 'due_at', 'created_at', 'completed_at', 'deleted_at'],
    ['due_at', 'created_at', 'completed_at', 'deleted_at'],
  );
  const notesOf = columns(
    'SELECT deal_id,user_id,created_at FROM notes WHERE deal_id IN (@IDS) AND user_id IS NOT NULL',
    ['user_id', 'created_at'],
    ['created_at'],
  );

  const analyse = d => {
    const created = ts(d.created_at),
      stage = stageById.get(d.stage_id),
      h = histOf(d.id),
      c = commsOf(d.id),
      t = tasksOf(d.id),
      n = notesOf(d.id);
    const pid = stage.pipeline_id,
      isOutbound = outboundPipelines.has(pid);
    // события сделки в общем виде для правил отчётов (server/report-rules.js)
    const moves = h.map(r => ({ stage: r.to_stage_id, user: r.user_id, at: ts(r.created_at) }));
    const outgoing = c.filter(r => r.direction === 'outgoing').map(r => ({ user: r.user_id, at: ts(r.created_at) }));
    const done = t
      .filter(r => r.completed_at && !r.deleted_at)
      .map(r => ({ user: r.owner_id, type: r.task_type, at: ts(r.completed_at) }));
    const noted = n.map(r => ({ user: r.user_id, at: ts(r.created_at) }));
    const incoming = c.filter(r => r.direction === 'incoming').map(r => ts(r.created_at));
    const firstTouch = firstTouchAt(
      { created, moves, outgoing, done, notes: noted },
      { stageById, ftOrder: firstTouchOrder.get(pid), human },
    );
    // этапы, где сделка побывала, без повторов и в прежнем порядке — массивом: Set на каждую сделку стоил памяти
    const reached = [...new Set([d.stage_id, ...h.map(r => r.to_stage_id)])];
    const wonAt =
      stage.kind === 'won'
        ? (ts([...h].reverse().find(r => r.to_stage_id === d.stage_id)?.created_at) ?? ts(d.updated_at))
        : null;
    const lostAt =
      stage.kind === 'lost'
        ? (ts([...h].reverse().find(r => r.to_stage_id === d.stage_id)?.created_at) ?? ts(d.updated_at))
        : null;
    // до какого шага дошла сделка и когда: этап, входящее, задача «КП» и «Встреча» — как в «Сравнении»
    const ctx = { stageById, roles },
      facts = { stage, moves, incoming, done, firstTouch };
    const reachReplied = reachOf('replied', facts, ctx),
      reachProposal = reachOf('proposal', facts, ctx),
      reachMeeting = reachOf('meeting', facts, ctx);
    const replied = reachReplied.ever;
    // скорость ответа на вопросы лида: от входящей до следующей нашей исходящей (или записи менеджера)
    const replyTimes = [];
    const outs = [...outgoing, ...noted]
      .filter(r => human(r.user))
      .map(r => r.at)
      .sort((a, b) => a - b);
    // несколько входящих подряд ждут одного ответа: время — от первого из них (раньше каждое
    // входящее давало свою, более короткую цифру)
    let answered = -Infinity;
    for (const inc of incoming) {
      if (firstTouch == null || inc < firstTouch || inc < answered) continue;
      const ans = outs.find(o => o > inc);
      if (ans == null) break;
      replyTimes.push(ans - inc);
      answered = ans;
    }
    // пинги — одно правило с «Сравнением» (pingsOf): этап-пинг, задача «пинг», исходящее; до первого ответа клиента,
    // не больше одного в день
    const firstReply =
      firstTouch == null ? null : (incoming.filter(x => x > firstTouch).sort((a, b) => a - b)[0] ?? null);
    const pingTimes = pingsOf({ firstTouch, firstReply, moves, done, outgoing }, { roles, human }).map(p => p.at);
    const followups = pingTimes.length;
    // режим «все сделки»: когда по сделке работали и когда клиент откликнулся — для счёта за период
    const acts = [
      ...moves.filter(r => human(r.user)).map(r => r.at),
      ...outgoing.filter(r => human(r.user)).map(r => r.at),
      ...done.filter(r => human(r.user)).map(r => r.at),
      ...noted.filter(r => human(r.user)).map(r => r.at),
    ];
    const replyAt = [
      ...incoming.filter(x => firstTouch != null && x > firstTouch),
      ...h
        .filter(
          r =>
            ['replied', 'proposal', 'meeting'].includes(roles[r.to_stage_id]) ||
            stageById.get(r.to_stage_id)?.kind === 'won',
        )
        .map(r => ts(r.created_at)),
    ];
    const closed = stage.kind !== 'active';
    const openTask = t.some(r => !r.completed_at && !r.deleted_at);
    const overdue = t
      .filter(r => !r.completed_at && !r.deleted_at && r.due_at && ts(r.due_at) < now)
      .sort((a, b) => ts(a.due_at) - ts(b.due_at));
    const lastActivity = Math.max(
      created,
      ...h.map(r => ts(r.created_at)),
      ...c.map(r => ts(r.created_at)),
      ...t.map(r => Math.max(ts(r.created_at) || 0, ts(r.completed_at) || 0)),
      ...n.map(r => ts(r.created_at)),
    );
    const idleMs = now - lastActivity;
    // сделка базы (исходящая воронка, этап до первого касания) ещё не начата: не брошена и не «без задачи»
    const inBase = base.has(d.stage_id);
    const abandoned = !closed && !openTask && !inBase && idleMs > abandon * DAY;
    // встреча или КП за период (карточка директору исходящей воронки)
    const stepAt = [reachProposal.at, reachMeeting.at].filter(x => x != null);
    return {
      d,
      stage,
      openTask,
      overdue: overdue.length ? overdue : NONE,
      lastActivity,
      created,
      firstTouch,
      // за период — признаки и счётчик вместо массивов всех дат (память отчёта по всем воронкам)
      acted: acts.some(x => inRange(x, fromMs, toMs)),
      repliedIn: replyAt.some(x => inRange(x, fromMs, toMs)),
      pingsIn: pingTimes.filter(x => inRange(x, fromMs, toMs)).length,
      stepIn: stepAt.some(x => inRange(x, fromMs, toMs)),
      working: isWorking(created),
      outbound: isOutbound,
      inBase,
      reached,
      reachProposal: reachProposal.ever,
      reachMeeting: reachMeeting.ever,
      wonAt,
      lostAt,
      lost: stage.kind === 'lost',
      won: stage.kind === 'won',
      replied,
      replyTimes: replyTimes.length ? replyTimes : NONE,
      followups,
      abandoned,
      noTask: noTaskProblem({ firstTouch, openTask, outbound: isOutbound, idleMs, abandonMs: abandon * DAY }),
      idleDays: Math.floor(idleMs / DAY),
    };
  };
  const allRows = allDeals.map(analyse);
  // лиды периода и прошлого периода — в порядке сделок, как раньше (без карты всех сделок по номеру)
  const rows = allRows.filter(r => inRange(r.created, fromMs, toMs)),
    prevRows = allRows.filter(r => inRange(r.created, prevFrom, fromMs));

  // days — корзины в днях: в исходящей воронке контакт ждёт первого сообщения днями после загрузки в базу
  const reaction = (list, days = false) => {
    const touched = list.filter(r => r.firstTouch != null),
      times = touched.map(r => r.firstTouch - r.created);
    const within = ms => (touched.length ? pct(times.filter(x => x <= ms).length, list.length) : null);
    return {
      leads: list.length,
      touched: touched.length,
      not_touched: list.length - touched.length,
      median_min: times.length ? Math.round(median(times) / MIN) : null,
      within_15m: within(15 * MIN),
      within_1h: within(HOUR),
      within_1d: within(DAY),
      buckets: (days
        ? [
            ['до 1 дня', 0, DAY],
            ['1–3 дня', DAY, 3 * DAY],
            ['3–7 дней', 3 * DAY, 7 * DAY],
            ['7–14 дней', 7 * DAY, 14 * DAY],
            ['больше 14 дней', 14 * DAY, Infinity],
          ]
        : [
            ['до 15 минут', 0, 15 * MIN],
            ['15–60 минут', 15 * MIN, HOUR],
            ['1–4 часа', HOUR, 4 * HOUR],
            ['4–24 часа', 4 * HOUR, DAY],
            ['дольше суток', DAY, Infinity],
          ]
      )
        .map(([label, a, b]) => ({ label, count: times.filter(x => x >= a && x < b).length }))
        .concat([{ label: 'нет касания', count: list.length - touched.length }]),
    };
  };
  const summary = (list, prevList, scope) => {
    const won = list.filter(r => r.won),
      lost = list.filter(r => r.lost),
      open = list.filter(r => !r.won && !r.lost);
    // успешные, выручка, чек и срок — по дате закрытия в периоде; брошенные — по всем открытым сделкам на сегодня
    const wonPeriod = scope.filter(r => r.won && inRange(r.wonAt, fromMs, toMs)),
      wonPrev = scope.filter(r => r.won && inRange(r.wonAt, prevFrom, fromMs));
    const openNow = scope.filter(r => !r.won && !r.lost),
      abandonedNow = openNow.filter(r => r.abandoned),
      lateNow = openNow.filter(isLate);
    const cycle = wonPeriod.filter(r => r.wonAt).map(r => (r.wonAt - r.created) / DAY);
    const withAmount = wonPeriod.filter(r => r.d.price > 0);
    const replyTimes = list.flatMap(r => r.replyTimes);
    const touched = list.filter(r => r.firstTouch != null);
    const followDeals = touched.filter(r => r.followups > 0);
    return {
      leads: list.length,
      leads_prev: prevList ? prevList.length : null,
      leads_per_day: Math.round((list.length / workingDays) * 10) / 10,
      working_days: workingDays,
      // все лиды периода без деления на рабочее время: у исходящей воронки — главная цифра, директору — настоящая
      // медиана вместо среднего двух медиан
      reaction_all: reaction(list, outbound),
      reaction_working: reaction(list.filter(r => r.working)),
      reaction_off: reaction(list.filter(r => !r.working)),
      inbound_reaction_working: reaction(list.filter(r => r.working && !outboundPipelines.has(r.stage.pipeline_id))),
      inbound_reaction_off: reaction(list.filter(r => !r.working && !outboundPipelines.has(r.stage.pipeline_id))),
      won: won.length,
      lost: lost.length,
      open: open.length,
      won_period: wonPeriod.length,
      // сумма в работе: сейчас, без периода
      late: lateNow.length,
      late_sum: lateNow.reduce((n, r) => n + (r.d.price > 0 ? r.d.price : 0), 0),
      late_priced: lateNow.filter(r => r.d.price > 0).length,
      late_stages: lateFrom.size > 0,
      won_period_prev: wonPrev.length,
      open_now: openNow.length,
      won_pct: pct(won.length, list.length),
      lost_pct: pct(lost.length, list.length),
      closed_pct: pct(won.length + lost.length, list.length),
      won_prev_pct: prevList ? pct(prevList.filter(r => r.won).length, prevList.length) : null,
      cycle_days_median: cycle.length ? Math.round(median(cycle) * 10) / 10 : null,
      cycle_count: cycle.length,
      avg_check: withAmount.length
        ? Math.round(withAmount.reduce((s, r) => s + r.d.price, 0) / withAmount.length)
        : null,
      avg_check_count: withAmount.length,
      revenue: withAmount.reduce((s, r) => s + r.d.price, 0),
      abandoned: abandonedNow.length,
      // доля — от открытых сделок без базы: база (до первого касания) брошенной не бывает
      abandoned_pct: pct(abandonedNow.length, openNow.filter(r => !r.inBase).length),
      reply_median_min: replyTimes.length ? Math.round(median(replyTimes) / MIN) : null,
      reply_count: replyTimes.length,
      // ответили — из тех, кому написали: «{0} из {1} лидов, кому написали» не больше 100%
      replied: touched.filter(r => r.replied).length,
      replied_pct: pct(touched.filter(r => r.replied).length, touched.length),
      followup_deals: followDeals.length,
      followup_pct: pct(followDeals.length, touched.length),
      followups: touched.reduce((s, r) => s + r.followups, 0),
      touched: touched.length,
      // первых касаний и встреч или КП за период — по всем сделкам, неважно, когда созданы (исходящая воронка)
      first_touches: scope.filter(r => inRange(r.firstTouch, fromMs, toMs)).length,
      steps_period: scope.filter(r => r.stepIn).length,
      // контактов базы ещё без первого сообщения — сейчас
      base_waiting: openNow.filter(r => r.firstTouch == null && r.outbound).length,
      ...(allMode ? periodFields(scope) : {}),
    };
  };
  // «Все сделки»: ответы, пинги и успешность — по событиям периода во всех сделках, неважно, когда они созданы
  function periodFields(scope) {
    // ответили и пинговали — из сделок в работе: «{0} из {1} сделок в работе»
    const worked = scope.filter(r => r.acted),
      replied = worked.filter(r => r.repliedIn),
      pinged = worked.filter(r => r.pingsIn > 0),
      wonP = scope.filter(r => r.won && inRange(r.wonAt, fromMs, toMs)).length,
      lostP = scope.filter(r => r.lost && inRange(r.lostAt, fromMs, toMs)).length;
    return {
      worked: worked.length,
      replied: replied.length,
      replied_pct: pct(replied.length, worked.length),
      followup_deals: pinged.length,
      followup_pct: pct(pinged.length, worked.length),
      followups: worked.reduce((n, r) => n + r.pingsIn, 0),
      lost_period: lostP,
      closed_period: wonP + lostP,
      won_pct: pct(wonP, wonP + lostP),
      lost_pct: pct(lostP, wonP + lostP),
      closed_pct: null,
    };
  }
  const total = summary(rows, prevRows, allRows);
  const pipelineNames = new Map(
    db
      .prepare(`SELECT id,name FROM pipelines WHERE id IN (${pIn})`)
      .all(...pipelineIds)
      .map(p => [p.id, p.name]),
  );
  const reactionByPipeline = pipelineIds
    .map(pid => {
      const list = rows.filter(r => r.stage.pipeline_id === pid);
      return {
        pipeline_id: pid,
        name: pipelineNames.get(pid),
        outbound: outboundPipelines.has(pid),
        all: reaction(list, outboundPipelines.has(pid)),
        working: reaction(list.filter(r => r.working)),
        off: reaction(list.filter(r => !r.working)),
      };
    })
    .filter(x => x.working.leads + x.off.leads > 0);

  // помесячно и по неделям — для графика лидов
  const monthKey = ms => {
    const d = new Date(ms + MSK);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  };
  const byMonth = new Map();
  for (const r of rows) {
    const k = monthKey(r.created);
    if (!byMonth.has(k)) byMonth.set(k, { month: k, leads: 0, won: 0 });
    const m = byMonth.get(k);
    m.leads++;
    if (r.won) m.won++;
  }

  // «Движение за период»: сколько сделок пришло на этап в выбранные дни, неважно, когда они
  // созданы; «сейчас» — все сделки на этапе. Нужна на коротких периодах, где новых лидов нет, а работа идёт.
  const moveMode = allMode;
  // один проход по сделкам вместо прохода на каждый этап (скорость: 25 воронок — 200 этапов × 200 000
  // сделок): кто пришёл на этап за период, сколько сделок воронки двигалось, сколько сейчас на этапе и в воронке
  const arrived = new Map(),
    moved = new Map(),
    onStage = new Map(),
    inPipeline = new Map();
  const add = (map, key, value = 1) => map.set(key, (map.get(key) || 0) + value);
  for (const r of allRows) {
    const to = new Set();
    let anyStage = false;
    for (const h of histOf(r.d.id)) {
      if (!inRange(ts(h.created_at), fromMs, toMs)) continue;
      to.add(h.to_stage_id);
      if (stageById.get(h.to_stage_id)) anyStage = true;
    }
    for (const id of to) {
      if (!arrived.has(id)) arrived.set(id, []);
      arrived.get(id).push(r);
    }
    if (anyStage) add(moved, r.stage.pipeline_id);
    add(onStage, r.d.stage_id);
    add(inPipeline, r.stage.pipeline_id);
  }
  const arrivedOn = stageId => arrived.get(stageId) || [];
  const movedIn = pid => moved.get(pid) || 0;
  // воронка: сколько дошли до этапа хотя бы раз и сколько сейчас на этапе
  const funnel = [];
  for (const pid of pipelineIds) {
    if (moveMode) {
      const base = movedIn(pid);
      for (const s of stages.filter(x => x.pipeline_id === pid)) {
        const n = arrivedOn(s.id).length,
          nowOn = onStage.get(s.id) || 0;
        funnel.push({
          pipeline_id: pid,
          stage_id: s.id,
          name: s.name,
          color: s.color,
          kind: s.kind,
          role: roles[s.id] || null,
          reached: n,
          reached_pct: pct(n, base),
          conversion: null,
          now: nowOn,
          now_pct: pct(nowOn, inPipeline.get(pid) || 0),
        });
      }
      continue;
    }
    const list = stages.filter(s => s.pipeline_id === pid && s.kind !== 'lost');
    let prevReached = null;
    for (const s of list) {
      const later = new Set(list.filter(x => x.sort_order >= s.sort_order).map(x => x.id));
      const reached = rows.filter(r => r.stage.pipeline_id === pid && [...r.reached].some(id => later.has(id))).length;
      const nowOn = rows.filter(r => r.d.stage_id === s.id).length;
      funnel.push({
        pipeline_id: pid,
        stage_id: s.id,
        name: s.name,
        color: s.color,
        kind: s.kind,
        role: roles[s.id] || null,
        reached,
        reached_pct: pct(reached, rows.filter(r => r.stage.pipeline_id === pid).length),
        conversion: prevReached ? pct(reached, prevReached) : null,
        now: nowOn,
        now_pct: pct(nowOn, rows.filter(r => r.stage.pipeline_id === pid).length),
      });
      prevReached = reached;
    }
    const lostStage = stages.find(s => s.pipeline_id === pid && s.kind === 'lost');
    if (lostStage) {
      const n = rows.filter(r => r.d.stage_id === lostStage.id).length;
      funnel.push({
        pipeline_id: pid,
        stage_id: lostStage.id,
        name: lostStage.name,
        color: lostStage.color,
        kind: 'lost',
        reached: n,
        reached_pct: pct(n, rows.filter(r => r.stage.pipeline_id === pid).length),
        conversion: null,
        now: n,
        now_pct: pct(n, rows.filter(r => r.stage.pipeline_id === pid).length),
      });
    }
  }

  // today CRM: причины отказа — сделки, закрытые как нереализованные в периоде (по дате перехода в «Закрыто»),
  // с разбивкой по менеджерам; у старых сделок без причины — «Без причины». Для сравнения — прошлый такой же период.
  const lossOf = r => (r.d.loss_reason || '').trim() || 'Без причины';
  const lostPeriod = allRows.filter(r => r.lost && inRange(r.lostAt, fromMs, toMs)),
    lostPrev = allRows.filter(r => r.lost && inRange(r.lostAt, prevFrom, fromMs));
  const reasonMap = new Map();
  for (const r of lostPeriod) {
    const key = lossOf(r),
      item = reasonMap.get(key) || { reason: key, count: 0, amount: 0, prev: 0, owners: {}, deals: [] };
    item.count++;
    item.amount += Number(r.d.price) || 0;
    const owner = userName.get(r.d.owner_id) || '—';
    item.owners[owner] = (item.owners[owner] || 0) + 1;
    // сами сделки — для раскрывающегося списка ссылок под причиной
    item.deals.push({ id: r.d.id, name: r.d.name, owner, price: Number(r.d.price) || 0, lost_at: r.lostAt });
    reasonMap.set(key, item);
  }
  for (const r of lostPrev) {
    const key = lossOf(r);
    const item = reasonMap.get(key) || { reason: key, count: 0, amount: 0, prev: 0, owners: {}, deals: [] };
    item.prev++;
    reasonMap.set(key, item);
  }
  const lostReasons = {
    total: lostPeriod.length,
    prev_total: lostPrev.length,
    items: [...reasonMap.values()]
      .map(x => ({
        ...x,
        share: pct(x.count, lostPeriod.length),
        deals: x.deals.sort((a, b) => (b.lost_at || 0) - (a.lost_at || 0)),
        owners: Object.entries(x.owners)
          .sort((a, b) => b[1] - a[1])
          .map(([name, count]) => ({ name, count })),
      }))
      .sort(
        (a, b) =>
          (a.reason === 'Без причины') - (b.reason === 'Без причины') ||
          b.count - a.count ||
          b.prev - a.prev ||
          a.reason.localeCompare(b.reason, 'ru'),
      ),
  };

  // менеджеры
  const ownersInData = [
    ...new Set(
      [...rows, ...allRows.filter(r => (r.won && inRange(r.wonAt, fromMs, toMs)) || (allMode && r.acted))].map(
        r => r.d.owner_id,
      ),
    ),
  ].filter(Boolean);
  // сделки по ответственным — один раз, а не проход по всем сделкам на каждого менеджера
  const byOwner = list => {
    const m = new Map();
    for (const r of list) {
      if (!m.has(r.d.owner_id)) m.set(r.d.owner_id, []);
      m.get(r.d.owner_id).push(r);
    }
    return id => m.get(id) || [];
  };
  const rowsOf = byOwner(rows),
    prevRowsOf = byOwner(prevRows),
    allRowsOf = byOwner(allRows);
  const managers = ownersInData
    .map(id => {
      const list = rowsOf(id),
        s = summary(list, prevRowsOf(id), allRowsOf(id));
      return {
        id,
        name: userName.get(id) || '—',
        ...s,
        leads_per_week: Math.round((list.length / Math.max(1, workingDays / 5)) * 10) / 10,
        leads_per_month: Math.round((list.length / Math.max(1, workingDays / 21)) * 10) / 10,
      };
    })
    .sort((a, b) => (allMode ? b.worked - a.worked : 0) || b.leads - a.leads);

  // контроль менеджера: открытые сделки, где после касания нет открытой задачи («без задач»), или есть просроченная задача
  const control = allRows
    .filter(r => !r.won && !r.lost && (r.noTask || r.overdue.length))
    .map(r => {
      const no_task = r.noTask,
        od = r.overdue[0];
      const overdue_days = od ? Math.max(0, Math.floor((now - ts(od.due_at)) / DAY)) : null;
      return {
        id: r.d.id,
        name: r.d.name,
        owner_id: r.d.owner_id,
        owner: userName.get(r.d.owner_id) || '—',
        stage: r.stage.name,
        stage_id: r.stage.id,
        stage_order: r.stage.sort_order,
        pipeline_id: r.stage.pipeline_id,
        idle_days: r.idleDays,
        first_touch: r.firstTouch != null ? new Date(r.firstTouch).toISOString() : null,
        no_task,
        overdue_count: r.overdue.length,
        overdue_days,
        overdue_due: od ? new Date(ts(od.due_at)).toISOString() : null,
        overdue_type: od ? od.task_type : null,
        problem_days: no_task ? r.idleDays : overdue_days,
      };
    })
    .sort((a, b) => b.problem_days - a.problem_days);
  // открытых сделок на каждом этапе — чтобы показать долю проблемных: «16 из 25» (отзыв будущего пользователя)
  const controlOpen = {};
  for (const r of allRows) if (!r.won && !r.lost) controlOpen[r.stage.id] = (controlOpen[r.stage.id] || 0) + 1;
  const abandonedList = allRows
    .filter(r => r.abandoned && !r.won && !r.lost)
    .sort((a, b) => b.idleDays - a.idleDays)
    .map(r => ({
      id: r.d.id,
      name: r.d.name,
      owner: userName.get(r.d.owner_id) || '—',
      stage: r.stage.name,
      idle_days: r.idleDays,
      price: r.d.price,
    }));

  // ── новые блоки отчётов: источники, время на этапе, недельная когорта, контроль по людям ──
  const medianOr = list => (list.length ? median(list) : null);
  const days1 = ms => (ms == null ? null : Math.round((ms / DAY) * 10) / 10);
  // дошла ли сделка до шага: те же правила, что в «Сравнении» (server/report-rules.js, reachOf)
  const reachedStep = (r, step) => {
    if (step === 'touched') return r.firstTouch != null;
    if (step === 'won') return r.won;
    if (step === 'replied') return r.replied;
    if (step === 'proposal') return r.reachProposal;
    if (step === 'meeting') return r.reachMeeting;
    return false;
  };

  // источники лидов: сделки, созданные в периоде, по полю «Источник»
  const NO_SOURCE = '—';
  const sourceMap = new Map();
  for (const r of rows) {
    const k = String(r.d.source || '').trim() || NO_SOURCE;
    if (!sourceMap.has(k)) sourceMap.set(k, { source: k, leads: [], replied: [], won: [] });
    const x = sourceMap.get(k);
    x.leads.push(r);
    if (r.replied) x.replied.push(r);
    if (r.won) x.won.push(r);
  }
  const sourceList = [...sourceMap.values()].sort(
    (a, b) =>
      (a.source === NO_SOURCE) - (b.source === NO_SOURCE) ||
      b.leads.length - a.leads.length ||
      a.source.localeCompare(b.source, 'ru'),
  );
  const sources = sourceList.map((x, i) => ({
    i,
    source: x.source,
    leads: x.leads.length,
    replied: x.replied.length,
    won: x.won.length,
    won_pct: pct(x.won.length, x.leads.length),
    revenue: x.won.reduce((sum, r) => sum + (Number(r.d.price) || 0), 0),
  }));

  // время на этапе: отрезки из истории этапов; сколько сделки стоят на этапе (медиана по отрезкам, закончившимся
  // в периоде), сколько сейчас на этапе и кто застрял дольше всех
  const spansOf = r => {
    const h = histOf(r.d.id);
    if (!h.length) return [{ stage: r.d.stage_id, enter: r.created, leave: null }];
    return h.map((x, i) => ({
      stage: x.to_stage_id,
      enter: ts(x.created_at),
      leave: i + 1 < h.length ? ts(h[i + 1].created_at) : null,
    }));
  };
  // копятся только нужные отрезки (память): открытые на текущем этапе открытых сделок и закончившиеся
  // в периоде; прежде — объект на каждую запись истории
  const nowSpans = new Map(),
    passedSpans = new Map();
  for (const r of allRows)
    for (const sp of spansOf(r)) {
      if (sp.enter == null) continue;
      if (sp.leave == null) {
        if (sp.stage === r.d.stage_id && !r.won && !r.lost) {
          // открытые на текущем этапе: сделки и время входа — двумя массивами
          if (!nowSpans.has(sp.stage)) nowSpans.set(sp.stage, { rows: [], enter: [] });
          const x = nowSpans.get(sp.stage);
          x.rows.push(r);
          x.enter.push(sp.enter);
        }
      } else if (inRange(sp.leave, fromMs, toMs)) {
        // закончившиеся в периоде: сделки и длительности — двумя массивами, без объекта на отрезок
        if (!passedSpans.has(sp.stage)) passedSpans.set(sp.stage, { rows: [], spent: [] });
        const x = passedSpans.get(sp.stage);
        x.rows.push(r);
        x.spent.push(sp.leave - sp.enter);
      }
    }
  // сейчас на этапе, дольше всех сверху; при равном времени — в порядке сделок, как раньше
  const onStageNow = stageId => {
    const x = nowSpans.get(stageId);
    if (!x) return [];
    return x.rows.map((r, i) => ({ r, enter: x.enter[i] })).sort((a, b) => a.enter - b.enter);
  };
  const passedStage = stageId => passedSpans.get(stageId) || { rows: [], spent: [] };
  const stageTimes = stages
    .filter(st => st.kind === 'active')
    .map(st => {
      const nowList = onStageNow(st.id),
        passed = passedStage(st.id);
      return {
        id: st.id,
        name: st.name,
        pipeline_id: st.pipeline_id,
        median_days: days1(medianOr(passed.spent)),
        passed: passed.rows.length,
        now: nowList.length,
        now_median_days: days1(medianOr(nowList.map(sp => now - sp.enter))),
        stuck: nowList.slice(0, 5).map(sp => ({
          id: sp.r.d.id,
          name: sp.r.d.name,
          owner: userName.get(sp.r.d.owner_id) || '—',
          days: Math.floor((now - sp.enter) / DAY),
        })),
      };
    });

  // недельная когорта: по неделе первого касания — сколько из них дошли до каждого шага к сегодняшнему дню.
  // Недели периода; если их меньше четырёх — последние восемь недель до конца периода
  const COHORT_STEPS = ['touched', 'replied', 'proposal', 'meeting', 'won'];
  const weekStart = ms => {
    const d = new Date(ms + MSK),
      back = (d.getUTCDay() + 6) % 7;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back) - MSK;
  };
  const lastWeek = weekStart(Math.min(toMs, now) - 1);
  let firstWeek = weekStart(fromMs);
  if ((lastWeek - firstWeek) / (7 * DAY) + 1 < 4) firstWeek = lastWeek - 7 * 7 * DAY;
  if ((lastWeek - firstWeek) / (7 * DAY) + 1 > 26) firstWeek = lastWeek - 25 * 7 * DAY;
  const weekKey = ms => new Date(ms + MSK).toISOString().slice(0, 10);
  const weekRows = ws => allRows.filter(r => inRange(r.firstTouch, ws, ws + 7 * DAY));
  const cohortWeeks = [];
  for (let ws = firstWeek; ws <= lastWeek; ws += 7 * DAY) {
    const list = weekRows(ws);
    cohortWeeks.push({
      week: weekKey(ws),
      ...Object.fromEntries(COHORT_STEPS.map(step => [step, list.filter(r => reachedStep(r, step)).length])),
    });
  }

  // контроль по людям: у кого сколько просроченных, без задачи после касания, брошенных и открытых сделок сейчас
  const peopleMap = new Map(),
    person = id => {
      if (!peopleMap.has(id))
        peopleMap.set(id, { id, name: userName.get(id) || '—', overdue: 0, no_task: 0, abandoned: 0, open: 0 });
      return peopleMap.get(id);
    };
  for (const r of allRows) {
    if (r.won || r.lost || !r.d.owner_id) continue;
    const x = person(r.d.owner_id);
    x.open++;
    if (r.overdue.length) x.overdue++;
    if (r.noTask) x.no_task++;
    if (r.abandoned) x.abandoned++;
  }
  const controlPeople = [...peopleMap.values()].sort(
    (a, b) => b.overdue + b.no_task + b.abandoned - (a.overdue + a.no_task + a.abandoned) || b.open - a.open,
  );

  // сделки за цифрой отчёта: щелчок по цифре воронки или таблицы менеджеров — список этих сделок.
  // Ключ описывает запрос, ничего не хранится: funnel.reached.<этап>, funnel.now.<этап>,
  // m.<менеджер|all>.<leads|replied|followup|won|lost|open|won_period|abandoned|late>
  if (drill) return { drill: drillDeals(drill) };
  function drillDeals(key) {
    const [kind, a, b] = String(key).split('.');
    const T = k => translate(lang, k);
    let list = null,
      title = '';
    if (kind === 'funnel') {
      const stage = stageById.get(Number(b));
      if (!stage) return null;
      if (moveMode && a === 'now') {
        list = allRows.filter(r => r.d.stage_id === stage.id);
        title = `${stage.name} · ${T('сейчас на этапе')}`;
      } else if (moveMode && a === 'reached') {
        list = arrivedOn(stage.id);
        title = `${stage.name} · ${T('пришли на этап за период')}`;
      } else if (a === 'now') {
        list = rows.filter(r => r.d.stage_id === stage.id);
        title = `${stage.name} · ${T('сейчас на этапе')}`;
      } else if (a === 'reached') {
        const later = new Set(
          stages
            .filter(x => x.pipeline_id === stage.pipeline_id && x.kind !== 'lost' && x.sort_order >= stage.sort_order)
            .map(x => x.id),
        );
        list = rows.filter(r => r.stage.pipeline_id === stage.pipeline_id && [...r.reached].some(id => later.has(id)));
        title = `${stage.name} · ${T('дошли до этапа')}`;
      }
    } else if (kind === 'm') {
      const owner = a === 'all' ? null : Number(a),
        mine = r => owner == null || r.d.owner_id === owner,
        own = rows.filter(mine),
        scope = allRows.filter(mine);
      const sets = {
        leads: [T('новые лиды периода'), own],
        worked: [T('сделки в работе за период'), scope.filter(r => r.acted)],
        first_touches: [T('первое касание за период'), scope.filter(r => inRange(r.firstTouch, fromMs, toMs))],
        steps: [T('дошли до встречи или КП за период'), scope.filter(r => r.stepIn)],
        replied: allMode
          ? [T('откликнулись за период'), scope.filter(r => r.acted && r.repliedIn)]
          : [T('ответили'), own.filter(r => r.firstTouch != null && r.replied)],
        followup: allMode
          ? [T('пинговали за период'), scope.filter(r => r.acted && r.pingsIn > 0)]
          : [T('пинговали'), own.filter(r => r.firstTouch != null && r.followups > 0)],
        won: allMode
          ? [
              T('закрыты за период'),
              scope.filter(
                r => (r.won && inRange(r.wonAt, fromMs, toMs)) || (r.lost && inRange(r.lostAt, fromMs, toMs)),
              ),
            ]
          : [T('успешные из лидов периода'), own.filter(r => r.won)],
        lost: [T('закрытые из лидов периода'), own.filter(r => r.lost)],
        open: [T('в работе из лидов периода'), own.filter(r => !r.won && !r.lost)],
        won_period: [T('успешные за период'), scope.filter(r => r.won && inRange(r.wonAt, fromMs, toMs))],
        abandoned: [T('брошенные сейчас'), scope.filter(r => !r.won && !r.lost && r.abandoned)],
        late: [T('в работе на этапе КП и дальше'), scope.filter(isLate)],
      };
      if (!sets[b]) return null;
      [title, list] = sets[b];
      title = `${owner == null ? T('Все менеджеры') : userName.get(owner) || '—'} · ${title}`;
    } else if (kind === 'ceo' && a === 'check') {
      list = allRows.filter(r => r.won && inRange(r.wonAt, fromMs, toMs) && Number(r.d.price) > 0);
      title = T('успешные за период с бюджетом');
    } else if (kind === 'src') {
      const x = sourceList[Number(a)];
      if (!x || !['leads', 'replied', 'won'].includes(b)) return null;
      list = x[b];
      title = `${x.source === NO_SOURCE ? T('без источника') : x.source} · ${T({ leads: 'новые лиды периода', replied: 'ответили', won: 'успешные' }[b])}`;
    } else if (kind === 'st') {
      const st = stageById.get(Number(a));
      if (!st) return null;
      if (b === 'now') {
        list = onStageNow(st.id).map(sp => sp.r);
        title = `${st.name} · ${T('сейчас на этапе, дольше всех сверху')}`;
      } else if (b === 'passed') {
        list = passedStage(st.id).rows;
        title = `${st.name} · ${T('ушли с этапа за период')}`;
      }
      if (list) return dealsOf(key, title, list, false);
    } else if (kind === 'coh') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || !COHORT_STEPS.includes(b)) return null;
      const ws = Date.parse(a + 'T00:00:00Z') - MSK;
      list = weekRows(ws).filter(r => reachedStep(r, b));
      title = `${translate(lang, 'неделя с {date}', { date: a.split('-').reverse().join('.') })} · ${T({ touched: 'первое касание', replied: 'ответили', proposal: 'дошли до КП', meeting: 'дошли до встречи', won: 'успешные' }[b])}`;
    } else if (kind === 'ctl') {
      const owner = a === 'all' ? null : Number(a),
        open = allRows.filter(r => !r.won && !r.lost && (owner == null || r.d.owner_id === owner));
      const sets = {
        overdue: [T('просроченные задачи'), open.filter(r => r.overdue.length)],
        no_task: [T('без задачи после касания'), open.filter(r => r.noTask)],
        abandoned: [T('брошенные'), open.filter(r => r.abandoned)],
        open: [T('открытые сделки'), open],
      };
      if (!sets[b]) return null;
      [title, list] = sets[b];
      title = `${owner == null ? T('Все менеджеры') : userName.get(owner) || '—'} · ${title}`;
    }
    if (!list) return null;
    return dealsOf(key, title, list, true);
  }
  function dealsOf(key, title, list, byCreated) {
    const out = {
      key,
      title,
      deals: list.map(r => ({
        id: r.d.id,
        name: r.d.name,
        owner: userName.get(r.d.owner_id) || '—',
        stage: r.stage.name,
        price: Number(r.d.price) || 0,
        created_at: r.created ? new Date(r.created).toISOString() : null,
      })),
    };
    if (byCreated) out.deals.sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)));
    return out;
  }

  return {
    lost_reasons: lostReasons,
    reaction_by_pipeline: reactionByPipeline,
    control,
    period: { from, to, working_days: workingDays },
    settings: { ...settings, abandon_days: abandon },
    roles,
    total,
    by_month: [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month)),
    funnel,
    scope: allMode ? 'all' : 'new',
    managers,
    abandoned: abandonedList,
    sources,
    stage_times: stageTimes,
    pipeline_names: Object.fromEntries(
      db
        .prepare(`SELECT id,name FROM pipelines WHERE id IN (${pIn})`)
        .all(...pipelineIds)
        .map(x => [x.id, x.name]),
    ),
    cohort_weeks: cohortWeeks,
    control_people: controlPeople,
    control_open: controlOpen,
    outbound,
    ceo: ceoView(total, managers, abandon, outbound, allMode, lang, reportCurrency(db)),
    ...(details ? { deals: rows.map(dealDetail) } : {}),
  };
}

const unixOf = ms => (ms == null ? null : Math.floor(ms / 1000));
// одна сделка периода: первое касание, исход, простой — то, из чего собраны цифры отчёта
const dealDetail = r => ({
  id: r.d.id,
  name: r.d.name,
  pipeline_id: r.stage.pipeline_id,
  status_id: r.d.stage_id,
  responsible_user_id: r.d.owner_id,
  price: r.d.price,
  created_at: unixOf(r.created),
  created_in_working_hours: r.working,
  first_touch_at: unixOf(r.firstTouch),
  won: r.won,
  lost: r.lost,
  loss_reason: r.lost ? r.d.loss_reason || null : null,
  closed_at: unixOf(r.wonAt ?? r.lostAt),
  replied: r.replied,
  followups: r.followups,
  reply_median_seconds: r.replyTimes.length ? Math.round(median(r.replyTimes) / 1000) : null,
  overdue_tasks: r.overdue.length,
  has_open_task: r.openTask,
  abandoned: r.abandoned,
  idle_days: r.idleDays,
});

// валюта установки (app_settings.currency; нет — по языку CRM)
const reportCurrency = db => {
  const get = key => db.prepare('SELECT value FROM app_settings WHERE key=?').get(key)?.value;
  return ['RUB', 'USD', 'EUR', 'RSD'].includes(get('currency'))
    ? get('currency')
    : { en: 'USD', sr: 'RSD' }[get('lang')] || 'RUB';
};
// карточки директору: мало цифр, цвет, одна фраза «что это значит», вопросы РОПу
// карточки и вопросы «Директору» — на языке запроса (заголовок X-Lang), суммы — в валюте установки
function ceoView(t, managers, abandon, outbound, allMode = false, lang = 'ru', currency = 'RUB') {
  const L = (key, params) => translate(lang, key, params);
  const ru = v => (lang === 'en' ? String(v) : String(v).replace('.', ','));
  const leadsWord = n => pluralFor(lang, n, 'лид', 'лида', 'лидов');
  const moneyOf = n =>
    new Intl.NumberFormat(intlFor(lang), { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
  const fmtMin = m =>
    m == null
      ? '—'
      : m < 60
        ? L('{0} мин', { 0: m })
        : m < 24 * 60
          ? L('{0} ч', { 0: ru(Math.round(m / 6) / 10) })
          : L('{0} дн', { 0: ru(Math.round(m / 144) / 10) });
  const change = t.leads_prev ? Math.round(((t.leads - t.leads_prev) / t.leads_prev) * 100) : null;
  // drill — ключ списка сделок за цифрой карточки (щелчок по цифре везде открывает сделки)
  const DRILL = {
    leads: 'm.all.leads',
    touches: 'm.all.first_touches',
    replied: 'm.all.replied',
    steps: 'm.all.steps',
    reaction: 'm.all.leads',
    won: 'm.all.won_period',
    abandoned: 'm.all.abandoned',
    check: 'ceo.check',
    cycle: 'm.all.won_period',
  };
  const card = (key, title, value, hint, status) => ({ key, title, value, hint, status, drill: DRILL[key] });
  const rw = outbound ? t.reaction_working.median_min : t.inbound_reaction_working.median_min,
    ro = outbound ? t.reaction_off.median_min : t.inbound_reaction_off.median_min,
    // у исходящей воронки — настоящая медиана по всем контактам периода, без деления на рабочее время
    rb = t.reaction_all.median_min;
  // плашка: «Мало данных» — только когда цифры нет; цифра есть, а сравнить не с чем — без плашки
  const leadsStatus =
    change == null ? (t.leads ? 'none' : 'neutral') : change >= -10 ? 'good' : change >= -30 ? 'warn' : 'bad';
  // исходящая воронка: объём работы — первые касания, ответы, встречи и КП за период;
  // «новые лиды» там — загрузка базы
  const work = outbound
    ? [
        card(
          'touches',
          L('Первых касаний'),
          String(t.first_touches),
          L('сколько контактов получили первое сообщение за период'),
          'none',
        ),
        card(
          'replied',
          L('Ответили'),
          String(t.replied),
          allMode
            ? L('{0}% сделок, по которым работали за период', { 0: ru(t.replied_pct ?? 0) })
            : L('{0}% контактов, кому написали', { 0: ru(t.replied_pct ?? 0) }),
          'none',
        ),
        card('steps', L('Встречи и КП'), String(t.steps_period), L('сделок дошли до встречи или КП за период'), 'none'),
      ]
    : [];
  const cards = [
    ...work,
    card(
      'leads',
      outbound ? L('Загружено в базу') : L('Новые лиды'),
      String(t.leads),
      change == null
        ? outbound
          ? L('сколько контактов добавили в базу за период')
          : L('Сколько новых обращений пришло за период')
        : Math.abs(change) < 1
          ? L('столько же, сколько в прошлом таком же периоде ({0})', { 0: t.leads_prev })
          : L('{0}{1}% к прошлому такому же периоду (было {2})', {
              0: change > 0 ? '+' : '',
              1: change,
              2: t.leads_prev,
            }),
      outbound ? (t.leads ? 'none' : 'neutral') : leadsStatus,
    ),
    outbound
      ? card(
          'reaction',
          L('Первое касание базы'),
          fmtMin(rb),
          L('сколько контакт ждёт первого сообщения после загрузки в базу, у половины быстрее'),
          rb == null ? 'neutral' : rb <= 2 * 1440 ? 'good' : rb <= 5 * 1440 ? 'warn' : 'bad',
        )
      : card(
          'reaction',
          L('Отвечаем на новый лид'),
          fmtMin(rw),
          L('в рабочее время, у половины лидов быстрее · ночью и в выходные: {0}', { 0: fmtMin(ro) }),
          rw == null ? 'neutral' : rw <= 15 ? 'good' : rw <= 60 ? 'warn' : 'bad',
        ),
    card(
      'won',
      L('Успешные сделки'),
      String(t.won_period),
      t.won_period_prev == null
        ? L('закрыты успешно за период')
        : L('закрыты успешно за период · в прошлом таком же периоде {0}', { 0: t.won_period_prev }),
      t.won_period_prev == null || (!t.won_period && !t.won_period_prev)
        ? 'none'
        : t.won_period >= t.won_period_prev
          ? 'good'
          : t.won_period >= t.won_period_prev * 0.7
            ? 'warn'
            : 'bad',
    ),
    card(
      'abandoned',
      L('Брошенные лиды'),
      String(t.abandoned),
      L('{0}% открытых: больше {1} дней без движения и без задачи', { 0: ru(t.abandoned_pct ?? 0), 1: abandon }),
      t.abandoned_pct == null ? 'neutral' : t.abandoned_pct < 10 ? 'good' : t.abandoned_pct < 25 ? 'warn' : 'bad',
    ),
    card(
      'check',
      L('Средний чек'),
      t.avg_check == null ? L('нет данных') : moneyOf(t.avg_check),
      t.avg_check == null
        ? t.won_period
          ? L('У успешных сделок не заполнен бюджет')
          : L('Успешных сделок за период нет')
        : L('по {0} успешным сделкам, всего {1}', { 0: t.avg_check_count, 1: moneyOf(t.revenue) }),
      t.avg_check == null ? 'neutral' : 'good',
    ),
    card(
      'cycle',
      L('Сделка длится'),
      t.cycle_days_median == null ? '—' : L('{0} дн', { 0: ru(t.cycle_days_median) }),
      L('от первого обращения до оплаты, у половины сделок быстрее'),
      t.cycle_days_median == null
        ? 'neutral'
        : t.cycle_days_median <= 21
          ? 'good'
          : t.cycle_days_median <= 45
            ? 'warn'
            : 'bad',
    ),
  ];
  const questions = [];
  if (t.won_period_prev != null && t.won_period < t.won_period_prev * 0.7)
    questions.push(
      L('Успешных сделок {0} против {1} в прошлом периоде. Что пошло не так?', {
        0: t.won_period,
        1: t.won_period_prev,
      }),
    );
  if (t.abandoned_pct >= 10)
    questions.push(
      L('{0} {1} ({2}% открытых) больше {3} дней без движения и без задачи. Кто и когда их разберёт?', {
        0: t.abandoned,
        1: leadsWord(t.abandoned),
        2: ru(t.abandoned_pct),
        3: abandon,
      }),
    );
  if (!outbound && rw != null && rw > 15)
    questions.push(
      L('Половина новых лидов в рабочее время ждёт ответа дольше {0}. Что мешает отвечать за 15 минут?', {
        0: fmtMin(rw),
      }),
    );
  if (!outbound && ro != null && ro > 12 * 60)
    questions.push(L('Лиды ночью и в выходные ждут ответа {0}. Нужно ли дежурство или автоответ?', { 0: fmtMin(ro) }));
  if (outbound && rb > 5 * 1440)
    questions.push(L('Контакты из базы ждут первого сообщения {0}. Хватает ли рук на базу?', { 0: fmtMin(rb) }));
  // входящие лиды без касания: контакты базы исходящих воронок сюда не идут, у них свой вопрос
  const untouched = t.inbound_reaction_working.not_touched + t.inbound_reaction_off.not_touched;
  // база: все открытые контакты без первого сообщения сейчас, неважно, когда загружены
  if (outbound && t.base_waiting > 0)
    questions.push(
      L('{0} {1} из базы ещё не получили первого сообщения. Когда до них дойдём?', {
        0: t.base_waiting,
        1: pluralFor(lang, t.base_waiting, 'контакт', 'контакта', 'контактов'),
      }),
    );
  else if (!outbound && untouched > 0)
    questions.push(
      L('{0} {1} так и не получили первого касания. Почему?', {
        0: untouched,
        1: leadsWord(untouched),
      }),
    );
  if (!outbound && change != null && change < -10)
    questions.push(L('Лидов стало меньше на {0}% к прошлому периоду. Что изменилось в источниках?', { 0: -change }));
  if (t.followup_pct != null && t.followup_pct < 50 && (allMode ? t.worked : t.touched) > 10)
    questions.push(
      allMode
        ? L('Пинговали только {0}% сделок, по которым работали за период. Почему не пингуем?', {
            0: ru(t.followup_pct),
          })
        : L('Только {0}% молчащих лидов получили повторное сообщение от менеджера. Почему не пингуем?', {
            0: ru(t.followup_pct),
          }),
    );
  if (managers.length > 1) {
    const withData = managers.filter(m => (allMode ? m.closed_period >= 10 : m.leads >= 10) && m.won_pct != null);
    if (withData.length > 1) {
      const best = withData.reduce((a, b) => (a.won_pct >= b.won_pct ? a : b)),
        worst = withData.reduce((a, b) => (a.won_pct <= b.won_pct ? a : b));
      if (best.won_pct - worst.won_pct >= 3)
        questions.push(
          allMode
            ? L('У {0} успешно {1}% закрытых за период сделок, у {2} — {3}%. В чём разница в работе?', {
                0: best.name,
                1: ru(best.won_pct),
                2: worst.name,
                3: ru(worst.won_pct),
              })
            : L('{0} доводит до сделки {1}% лидов, {2} — {3}%. В чём разница в работе?', {
                0: best.name,
                1: ru(best.won_pct),
                2: worst.name,
                3: ru(worst.won_pct),
              }),
        );
    }
  }
  if (t.avg_check == null && t.won_period > 0)
    questions.push(L('У успешных сделок не заполнен бюджет. Когда команда начнёт его вносить?'));
  return { cards, questions: questions.slice(0, 5) };
}

const mskDay = ms => new Date(ms + MSK).toISOString().slice(0, 10);
// номера видимых смотрящему сделок из списка, в том же порядке; без видимости — ни одной (закрыто по умолчанию)
function visibleDeals(db, vis, ids) {
  const scope = dealSqlFor(vis, 'd');
  if (scope.sql === '0' || !ids.length) return [];
  if (scope.sql === '1') return ids;
  const seen = new Set(
    db
      .prepare(`SELECT d.id FROM deals d WHERE d.id IN (SELECT value FROM json_each(@ids)) AND ${scope.sql}`)
      .pluck()
      .all({ ...scope.params, ids: JSON.stringify(ids) }),
  );
  return ids.filter(id => seen.has(id));
}

// drill — ключ «c.<менеджер>.<показатель>»: вместо таблицы вернуть сделки за этой ячейкой.
// allowIds — кого можно показать строкой (null — любого), vis — видимость смотрящего (visibilityOf): в ячейке
// только видимые ему сделки (коллега отдела мог двигать сделку другого отдела). Без vis в ячейке пусто; полная
// видимость для API и тестов — INTEGRATION_VISIBILITY
function oldCompare(
  db,
  {
    pipelineIds,
    from,
    to,
    managerIds = [],
    allowIds = null,
    abandonDays,
    now = Date.now(),
    drill = '',
    vis = null,
    lang = 'ru',
  },
) {
  const settings = readSettings(db);
  // работа — только действия людей (server/report-rules.js); служебные учётки строкой не показываются
  const service = serviceUsers(db, settings),
    human = humanOf(service);
  const abandon = Number(abandonDays) > 0 ? Number(abandonDays) : settings.abandon_days;
  const startH = hm(settings.work_start),
    endH = hm(settings.work_end),
    days = settings.work_days;
  const isWorking = ms => {
    const d = new Date(ms + MSK),
      h = d.getUTCHours() + d.getUTCMinutes() / 60;
    return days.includes(d.getUTCDay()) && h >= startH && h < endH;
  };
  const fromMs = Date.parse(from + 'T00:00:00Z') - MSK,
    toMs = Date.parse(to + 'T00:00:00Z') - MSK + DAY,
    prevFrom = fromMs - (toMs - fromMs);
  const workingDaysIn = (a, b) => {
    let n = 0;
    for (let t = a; t < Math.min(b, now); t += DAY) if (days.includes(new Date(t + MSK + 12 * HOUR).getUTCDay())) n++;
    return Math.max(1, n);
  };
  const inRange = (ms, a, b) => ms != null && ms >= a && ms < b;

  const pIn = pipelineIds.map(() => '?').join(',');
  const stages = db
    .prepare(
      `SELECT id,pipeline_id,name,kind,sort_order FROM stages WHERE pipeline_id IN (${pIn}) ORDER BY pipeline_id,sort_order,id`,
    )
    .all(...pipelineIds);
  const roles = rolesFor(db, pipelineIds, stages);
  const stageById = new Map(stages.map(s => [s.id, s]));
  const ftOrders = firstTouchOrders(stages, roles);
  const outbound = outboundPipelines(pipelineIds, stages, roles);
  const base = baseStages(stages, roles, outbound);

  const deals = db
    .prepare(
      `SELECT d.id,d.name,d.owner_id,d.stage_id,d.price,d.created_at,d.updated_at FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.deleted_at IS NULL AND s.pipeline_id IN (${pIn})`,
    )
    .all(...pipelineIds);
  const ids = deals.map(d => d.id),
    dealById = new Map(deals.map(d => [d.id, d]));
  // номера сделок — одним параметром JSON: текст SQL с тысячами номеров разбирается дольше самого чтения
  const idsJson = JSON.stringify(ids);
  const byIds = q =>
    ids.length ? db.prepare(q.replace('@IDS', 'SELECT value FROM json_each(@ids)')).all({ ids: idsJson }) : [];
  const group = rows => {
    const m = new Map();
    for (const r of rows) {
      if (!m.has(r.deal_id)) m.set(r.deal_id, []);
      m.get(r.deal_id).push(r);
    }
    return m;
  };
  const histRows = byIds(
    'SELECT deal_id,from_stage_id,to_stage_id,user_id,created_at FROM deal_stage_history WHERE deal_id IN (@IDS) ORDER BY created_at,id',
  );
  // переписка — по времени (created_at, id), как прежде: «Сравнение» обходит её целиком, и порядок первого сообщения
  // задаёт порядок сделок в ячейке (drill) при равном времени создания. «Отчёты» читают по сделке (REPORT_COMMS_SQL)
  const commRows = byIds(
    'SELECT deal_id,direction,user_id,created_at FROM deal_communications WHERE deal_id IN (@IDS) ORDER BY created_at,id',
  );
  const taskRows = byIds(
    'SELECT deal_id,owner_id,task_type,due_at,created_at,completed_at,deleted_at FROM tasks WHERE deal_id IN (@IDS)',
  );
  const noteRows = byIds(
    'SELECT deal_id,user_id,created_at FROM notes WHERE deal_id IN (@IDS) AND user_id IS NOT NULL',
  );
  const hist = group(histRows),
    comms = group(commRows),
    tasks = group(taskRows),
    notes = group(noteRows);

  const rows = deals.map(d => {
    const created = ts(d.created_at),
      stage = stageById.get(d.stage_id),
      pid = stage.pipeline_id;
    const h = hist.get(d.id) || [],
      c = comms.get(d.id) || [],
      t = (tasks.get(d.id) || []).filter(x => !x.deleted_at),
      n = notes.get(d.id) || [];
    const at = (r, k = 'created_at') => ts(r[k]);
    // события сделки в общем виде для правил отчётов — те же, что в «Отчётах» (server/report-rules.js)
    const moves = h.map(r => ({ stage: r.to_stage_id, user: r.user_id, at: at(r) }));
    const outgoing = c.filter(r => r.direction === 'outgoing').map(r => ({ user: r.user_id, at: at(r) }));
    const incoming = c.filter(r => r.direction === 'incoming').map(r => at(r));
    const done = t
      .filter(r => r.completed_at)
      .map(r => ({ user: r.owner_id, type: r.task_type, at: at(r, 'completed_at') }));
    const noted = n.map(r => ({ user: r.user_id, at: at(r) }));
    const firstTouch = firstTouchAt(
      { created, moves, outgoing, done, notes: noted },
      { stageById, ftOrder: ftOrders.get(pid), human },
    );
    const firstReply =
      firstTouch == null ? null : (incoming.filter(x => x > firstTouch).sort((a, b) => a - b)[0] ?? null);
    const facts = { stage, moves, incoming, done, firstTouch },
      ctx = { stageById, roles };
    const won = stage.kind === 'won',
      lost = stage.kind === 'lost';
    const wonAt = won
      ? (ts([...h].reverse().find(r => r.to_stage_id === d.stage_id)?.created_at) ?? ts(d.updated_at))
      : null;
    const openTask = t.some(r => !r.completed_at);
    const lastActivity = Math.max(
      created,
      ...h.map(r => at(r)),
      ...c.map(r => at(r)),
      ...t.map(r => Math.max(at(r) || 0, ts(r.completed_at) || 0)),
      ...n.map(r => at(r)),
    );
    const idleMs = now - lastActivity,
      isOutbound = outbound.has(pid);
    return {
      d,
      pid,
      created,
      firstTouch,
      reached: {
        replied: reachOf('replied', facts, ctx),
        proposal: reachOf('proposal', facts, ctx),
        meeting: reachOf('meeting', facts, ctx),
      },
      pings: pingsOf({ firstTouch, firstReply, moves, done, outgoing }, { roles, human }),
      won,
      lost,
      wonAt,
      open: !won && !lost,
      openTask,
      noTask: noTaskProblem({ firstTouch, openTask, outbound: isOutbound, idleMs, abandonMs: abandon * DAY }),
      abandoned: !won && !lost && !openTask && !base.has(d.stage_id) && idleMs > abandon * DAY,
    };
  });

  // кому засчитать действие: только автору-человеку; записи без автора (загрузка, триггеры) и служебных учёток —
  // ничьи (server/report-rules.js)
  const actor = r => (human(r.user_id) ? r.user_id : null);

  const periodStats = (a, b) => {
    const out = new Map(),
      get = id => {
        if (!out.has(id))
          out.set(id, {
            first_touches: 0,
            pings: new Set(),
            messages: 0,
            tasks_done: 0,
            moves: 0,
            replied: 0,
            proposal: 0,
            meeting: 0,
            won: 0,
            revenue: 0,
            checks: [],
            cohort: 0,
            cohort_replied: 0,
            cohort_proposal: 0,
            cohort_meeting: 0,
            cohort_won: 0,
            reaction: [],
            due_closed: 0,
            on_time: 0,
            sets: {},
          });
        return out.get(id);
      },
      mark = (s, metric, dealId) => {
        if (dealId == null) return;
        (s.sets[metric] ||= new Set()).add(dealId);
      };
    for (const r of histRows) {
      const t = ts(r.created_at);
      if (!inRange(t, a, b)) continue;
      const who = actor(r);
      if (!who) continue;
      if (r.from_stage_id != null) {
        get(who).moves++;
        mark(get(who), 'moves', r.deal_id);
      }
    }
    // пинги — то же правило, что в «Отчётах» (pingsOf): засчитываются тому, кто напомнил
    for (const x of rows)
      for (const p of x.pings) {
        if (!inRange(p.at, a, b)) continue;
        get(p.user).pings.add(`${x.d.id}:${mskDay(p.at)}`);
        mark(get(p.user), 'pings', x.d.id);
      }
    for (const r of commRows)
      if (r.direction === 'outgoing' && inRange(ts(r.created_at), a, b) && actor(r)) {
        get(actor(r)).messages++;
        mark(get(actor(r)), 'messages', r.deal_id);
      }
    for (const r of taskRows) {
      if (r.deleted_at || !r.completed_at || !human(r.owner_id)) continue;
      const t = ts(r.completed_at);
      if (!inRange(t, a, b)) continue;
      const s = get(r.owner_id);
      s.tasks_done++;
      mark(s, 'tasks_done', r.deal_id);
      if (r.due_at) {
        s.due_closed++;
        mark(s, 'on_time_pct', r.deal_id);
        if (t <= ts(r.due_at) + MIN) s.on_time++;
      }
    }
    for (const x of rows) {
      const owner = x.d.owner_id;
      if (!owner) continue;
      const s = get(owner);
      const id = x.d.id;
      if (inRange(x.firstTouch, a, b)) {
        s.first_touches++;
        s.cohort++;
        mark(s, 'first_touches', id);
        for (const role of ['replied', 'proposal', 'meeting'])
          if (x.reached[role].ever) {
            s['cohort_' + role]++;
            mark(s, role + '_pct', id);
          }
        if (x.won) {
          s.cohort_won++;
          mark(s, 'won_pct', id);
        }
      }
      for (const role of ['replied', 'proposal', 'meeting'])
        if (inRange(x.reached[role].at, a, b)) {
          s[role]++;
          mark(s, role, id);
        }
      if (x.won && inRange(x.wonAt, a, b)) {
        s.won++;
        mark(s, 'won', id);
        if (x.d.price > 0) {
          s.revenue += x.d.price;
          s.checks.push(x.d.price);
          mark(s, 'revenue', id);
          mark(s, 'avg_check', id);
        }
      }
      if (inRange(x.created, a, b) && x.firstTouch != null && (outbound.has(x.pid) || isWorking(x.created))) {
        s.reaction.push(x.firstTouch - x.created);
        mark(s, 'reaction_min', id);
      }
    }
    const result = new Map();
    for (const [id, s] of out)
      result.set(id, {
        first_touches: s.first_touches,
        pings: s.pings.size,
        messages: s.messages,
        tasks_done: s.tasks_done,
        moves: s.moves,
        replied: s.replied,
        proposal: s.proposal,
        meeting: s.meeting,
        won: s.won,
        revenue: s.revenue,
        avg_check: s.checks.length ? Math.round(s.checks.reduce((x, y) => x + y, 0) / s.checks.length) : null,
        replied_pct: pct(s.cohort_replied, s.cohort),
        proposal_pct: pct(s.cohort_proposal, s.cohort),
        meeting_pct: pct(s.cohort_meeting, s.cohort),
        won_pct: pct(s.cohort_won, s.cohort),
        cohort: s.cohort,
        reaction_min: s.reaction.length ? Math.round(median(s.reaction) / MIN) : null,
        on_time_pct: pct(s.on_time, s.due_closed),
        due_closed: s.due_closed,
        sets: s.sets,
      });
    return result;
  };
  const cur = periodStats(fromMs, toMs),
    prev = periodStats(prevFrom, fromMs);

  // срез на сейчас
  const snap = new Map(),
    getSnap = id => {
      if (!snap.has(id)) snap.set(id, { overdue: 0, no_task: 0, abandoned: 0, open: 0, sets: {} });
      return snap.get(id);
    },
    markSnap = (s, metric, dealId) => dealId != null && (s.sets[metric] ||= new Set()).add(dealId);
  for (const r of taskRows)
    if (!r.deleted_at && !r.completed_at && human(r.owner_id) && r.due_at && ts(r.due_at) < now) {
      getSnap(r.owner_id).overdue++;
      markSnap(getSnap(r.owner_id), 'overdue', r.deal_id);
    }
  for (const x of rows) {
    if (!x.open || !x.d.owner_id) continue;
    const s = getSnap(x.d.owner_id);
    s.open++;
    markSnap(s, 'open', x.d.id);
    if (x.noTask) {
      s.no_task++;
      markSnap(s, 'no_task', x.d.id);
    }
    if (x.abandoned) {
      s.abandoned++;
      markSnap(s, 'abandoned', x.d.id);
    }
  }

  // сделки за ячейкой таблицы
  if (drill) {
    const [kind, who, metric] = String(drill).split('.'),
      m = COMPARE_METRICS.find(x => x.key === metric),
      id = Number(who);
    if (kind !== 'c' || !m || !id) return { drill: null };
    const sets = (m.now ? snap.get(id)?.sets : cur.get(id)?.sets) || {},
      ids = visibleDeals(db, vis, [...(sets[metric] || [])]),
      user = db.prepare('SELECT name FROM users WHERE id=?').get(id),
      names = new Map(
        db
          .prepare('SELECT id,name FROM users')
          .all()
          .map(u => [u.id, u.name]),
      );
    return {
      drill: {
        key: drill,
        title: `${user?.name || '—'} · ${translate(lang, m.title)}`,
        deals: ids
          .map(x => dealById.get(x))
          .filter(Boolean)
          .map(d => ({
            id: d.id,
            name: d.name,
            owner: names.get(d.owner_id) || '—',
            stage: stageById.get(d.stage_id)?.name || '—',
            price: Number(d.price) || 0,
            created_at: d.created_at,
          }))
          .sort((x, y) => String(y.created_at).localeCompare(String(x.created_at))),
      },
    };
  }

  const users = db.prepare('SELECT id,name FROM users').all();
  const hasData = id => {
    const c = cur.get(id),
      s = snap.get(id);
    return (
      (s && s.open > 0) || (c && COMPARE_METRICS.some(m => !m.now && typeof c[m.key] === 'number' && c[m.key] > 0))
    );
  };
  // без отбора — люди с данными; служебные учётки строкой не показываются (их действия не считаются работой)
  const chosen = (
    managerIds.length
      ? users.filter(u => managerIds.includes(u.id))
      : users.filter(u => hasData(u.id) && !service.has(u.id))
  ).filter(u => !allowIds || allowIds.includes(u.id));
  // «Звонков и сообщений» — только когда в CRM есть переписка (интеграции телефонии, почты, мессенджеров);
  // без неё строка всегда 0
  const hasComms = !!db.prepare('SELECT 1 FROM deal_communications WHERE id>0 LIMIT 1').get();
  const metrics = hasComms ? COMPARE_METRICS : COMPARE_METRICS.filter(m => m.key !== 'messages');
  const empty = {
    ...Object.fromEntries(COMPARE_METRICS.map(m => [m.key, m.fmt === 'num' || m.fmt === 'money' ? 0 : null])),
  };
  const managers = chosen
    .map(u => {
      const c = {
          ...empty,
          ...(cur.get(u.id) || {}),
          ...(snap.get(u.id) || { overdue: 0, no_task: 0, abandoned: 0, open: 0 }),
        },
        p = { ...empty, ...(prev.get(u.id) || {}) };
      const values = Object.fromEntries(
        COMPARE_METRICS.map(m => [m.key, { v: c[m.key] ?? null, prev: m.now ? null : (p[m.key] ?? null) }]),
      );
      return { id: u.id, name: u.name, values, cohort: c.cohort || 0, due_closed: c.due_closed || 0 };
    })
    .sort((a, b) => b.values.first_touches.v + b.values.open.v - (a.values.first_touches.v + a.values.open.v));

  return {
    period: { from, to, working_days: workingDaysIn(fromMs, toMs) },
    settings: { ...settings, abandon_days: abandon },
    metrics,
    managers,
  };
}

const iso = ms => new Date(ms).toISOString();
// время в формате CURRENT_TIMESTAMP (история пишется им): сравнение строкой идёт по индексу activity(user_id, created_at)
const sqlTime = ms => iso(ms).slice(0, 19).replace('T', ' ');

const pipeTasks = all =>
  `(${all ? 't.deal_id IS NULL OR ' : ''}EXISTS (SELECT 1 FROM deals pd JOIN stages ps ON ps.id=pd.stage_id
    WHERE pd.id=t.deal_id AND ps.pipeline_id IN (SELECT value FROM json_each(@pipes))))`;

// действия (activity, псевдоним act) — тоже только в сделках отмеченных воронок; при всех воронках — все его действия
const pipeActs = (all, alias = 'activity') =>
  all
    ? '1'
    : `EXISTS (SELECT 1 FROM deals pd JOIN stages ps ON ps.id=pd.stage_id
    WHERE pd.id=${alias}.deal_id AND ps.pipeline_id IN (SELECT value FROM json_each(@pipes)))`;

const LIVE_LINKS = `(t.deal_id IS NULL OR EXISTS (SELECT 1 FROM deals ld WHERE ld.id=t.deal_id AND ld.deleted_at IS NULL))
  AND (t.contact_id IS NULL OR EXISTS (SELECT 1 FROM contacts lc WHERE lc.id=t.contact_id AND lc.deleted_at IS NULL))
  AND (t.company_id IS NULL OR EXISTS (SELECT 1 FROM companies lo WHERE lo.id=t.company_id AND lo.deleted_at IS NULL))`;

function oldTeam(
  db,
  { userIds, pipelineIds, allPipelines = true, now = Date.now(), vis = null, period = 'day', anchor = '', to = '' },
) {
  const span = periodBounds(now, period, anchor, to);
  const { start: dayStart } = periodBounds(now, 'day');
  const periodInfo = {
    kind: span.period,
    from: iso(span.start + MSK).slice(0, 10),
    to: iso(span.end - DAY + MSK).slice(0, 10),
    past: span.end <= dayStart,
  };
  if (!userIds.length) return { day: new Date(now + MSK).toISOString().slice(0, 10), period: periodInfo, rows: [] };
  const taskScope = taskSqlFor(vis, 't'),
    dealScope = dealSqlFor(vis, 'd'),
    history = historySqlFor(vis);
  const users = JSON.stringify(userIds);
  const byOwner = (sql, ...args) => {
    const map = new Map();
    for (const row of db.prepare(sql).all(...args)) map.set(row.owner_id, row.n);
    return map;
  };
  const openTasks = `FROM tasks t WHERE t.owner_id IN (SELECT value FROM json_each(@users)) AND t.deleted_at IS NULL
    AND t.completed_at IS NULL AND t.due_at IS NOT NULL AND ${taskScope.sql} AND ${LIVE_LINKS} AND ${pipeTasks(allPipelines)}`;
  const pipes = JSON.stringify(pipelineIds);
  const overdue = byOwner(
    `SELECT t.owner_id,COUNT(*) n ${openTasks} AND julianday(t.due_at) < julianday(@now) GROUP BY t.owner_id`,
    { ...taskScope.params, users, pipes, now: iso(now) },
  );
  const today = byOwner(
    `SELECT t.owner_id,COUNT(*) n ${openTasks} AND julianday(t.due_at) >= julianday(@from) AND julianday(t.due_at) < julianday(@end) GROUP BY t.owner_id`,
    { ...taskScope.params, users, pipes, from: iso(Math.max(now, span.start)), end: iso(span.end) },
  );
  const done = byOwner(
    `SELECT t.owner_id,COUNT(*) n FROM tasks t WHERE t.owner_id IN (SELECT value FROM json_each(@users))
      AND t.deleted_at IS NULL AND t.completed_at>=@from AND t.completed_at<@to AND ${taskScope.sql}
      AND ${pipeTasks(allPipelines)} GROUP BY t.owner_id`,
    { ...taskScope.params, users, pipes, from: iso(span.start), to: iso(span.end) },
  );
  const pIn = pipelineIds.map(() => '?').join(',');
  const stages = pipelineIds.length
    ? db
        .prepare(`SELECT id,pipeline_id,name,kind,sort_order FROM stages WHERE pipeline_id IN (${pIn})`)
        .all(...pipelineIds)
    : [];
  const roles = rolesFor(db, pipelineIds, stages),
    outbound = outboundPipelines(pipelineIds, stages, roles),
    base = baseStages(stages, roles, outbound);
  const outStages = stages.filter(st => outbound.has(st.pipeline_id) && !base.has(st.id)).map(st => st.id);
  const noTask = pipelineIds.length
    ? byOwner(
        `SELECT d.owner_id,COUNT(*) n FROM deals d JOIN stages s ON s.id=d.stage_id
        WHERE d.deleted_at IS NULL AND d.owner_id IN (SELECT value FROM json_each(@users)) AND s.kind='active'
          AND s.pipeline_id IN (SELECT value FROM json_each(@pipes)) AND ${history.sql}
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL)
          AND d.stage_id NOT IN (SELECT value FROM json_each(@base))
          AND (d.stage_id NOT IN (SELECT value FROM json_each(@outbound)) OR julianday(@now)-julianday(d.updated_at)>@abandon)
        GROUP BY d.owner_id`,
        {
          ...history.params,
          users,
          pipes,
          base: JSON.stringify([...base]),
          outbound: JSON.stringify(outStages),
          now: iso(now),
          abandon: readSettings(db).abandon_days,
        },
      )
    : new Map();
  // последнее действие и действия по часам — по индексу activity(user_id, created_at)
  const lastStmt = db.prepare(
    `SELECT a.id,a.deal_id,a.event,a.created_at,d.name deal_name FROM activity a
    LEFT JOIN deals d ON d.id=a.deal_id AND d.deleted_at IS NULL AND ${dealScope.sql}
    WHERE a.user_id=@user AND ${pipeActs(allPipelines, 'a')} ORDER BY a.created_at DESC LIMIT 1`,
  );
  const hoursStmt = db.prepare(
    `SELECT CAST(strftime('%H', created_at, '+3 hours') AS INTEGER) h,COUNT(*) n FROM activity
    WHERE user_id=? AND created_at>=? AND created_at<? AND ${pipeActs(allPipelines)} GROUP BY h`,
  );
  const names = db.prepare('SELECT id,name FROM users WHERE id IN (SELECT value FROM json_each(?))').all(users);
  const nameOf = new Map(names.map(u => [u.id, u.name]));
  const rows = userIds.map(id => {
    const last = lastStmt.get({ ...dealScope.params, user: id, pipes }) || null;
    const hours = Array.from({ length: 24 }, () => 0);
    for (const row of hoursStmt.all({ pipes }, id, sqlTime(span.start), sqlTime(Math.min(span.end, now + 1000))))
      hours[row.h] = row.n;
    const shownLast = last
      ? presentAllWith(vis, 'activity', [{ ...last, deal_id: last.deal_name ? last.deal_id : null }])[0]
      : null;
    return {
      id,
      name: nameOf.get(id) || '—',
      last: shownLast,
      hours,
      actions: hours.reduce((a, b) => a + b, 0),
      done: done.get(id) || 0,
      today: today.get(id) || 0,
      overdue: overdue.get(id) || 0,
      no_task: noTask.get(id) || 0,
    };
  });
  return { day: new Date(dayStart + MSK).toISOString().slice(0, 10), period: periodInfo, rows };
}
