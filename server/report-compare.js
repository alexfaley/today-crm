import { reportDeals } from './report-deals.js';
import { ts, median, pct, readSettings } from './reports.js';
import { dealSqlFor } from './access/policy.js';
import { translate } from '../src/i18n.js';
import {
  baseStages,
  firstTouchOrders,
  humanOf,
  noTaskProblem,
  outboundPipelines,
  rolesFor,
  serviceUsers,
} from './report-rules.js';

const MSK = 3 * 3600000,
  MIN = 60000,
  HOUR = 3600000,
  DAY = 86400000;
const hm = s => {
  const [h, m] = String(s).split(':').map(Number);
  return h + (m || 0) / 60;
};

// порядок важен: так показатели идут на экране
export const COMPARE_METRICS = [
  {
    group: 'activity',
    key: 'first_touches',
    title: 'Первых касаний',
    hint: 'сделок, где менеджер впервые написал, позвонил или сдвинул этап',
    fmt: 'num',
    better: 1,
    per_day: true,
  },
  {
    group: 'activity',
    key: 'pings',
    title: 'Пингов',
    hint: 'напоминаний, пока клиент молчал после первого касания: этап-пинг, задача «пинг» или сообщение, не больше одного на сделку в день',
    fmt: 'num',
    better: 1,
    per_day: true,
  },
  {
    group: 'activity',
    key: 'messages',
    title: 'Звонков и сообщений',
    hint: 'исходящие звонки, письма и сообщения, записанные в сделках',
    fmt: 'num',
    better: 1,
    per_day: true,
  },
  {
    group: 'activity',
    key: 'tasks_done',
    title: 'Задач выполнено',
    hint: 'закрытые задачи по сделкам выбранных воронок',
    fmt: 'num',
    better: 1,
    per_day: true,
  },
  {
    group: 'activity',
    key: 'moves',
    title: 'Переводов по этапам',
    hint: 'сколько раз менеджер передвинул сделку',
    fmt: 'num',
    better: 1,
    per_day: true,
  },
  {
    group: 'result',
    key: 'replied',
    title: 'Лид ответил',
    hint: 'сделок, где лид впервые ответил за период',
    fmt: 'num',
    better: 1,
  },
  {
    group: 'result',
    key: 'proposal',
    title: 'Дошли до КП',
    hint: 'этап «КП» или выполненная задача «КП»',
    fmt: 'num',
    better: 1,
  },
  {
    group: 'result',
    key: 'meeting',
    title: 'Дошли до встречи',
    hint: 'этап «встреча» или выполненная задача «Встреча»',
    fmt: 'num',
    better: 1,
  },
  { group: 'result', key: 'won', title: 'Успешных сделок', hint: 'закрыты успешно за период', fmt: 'num', better: 1 },
  {
    group: 'result',
    key: 'revenue',
    title: 'Выручка',
    hint: 'бюджет успешных сделок периода',
    fmt: 'money',
    better: 1,
  },
  {
    group: 'result',
    key: 'avg_check',
    title: 'Средний чек',
    hint: 'по успешным сделкам с заполненным бюджетом',
    fmt: 'money',
    better: 1,
  },
  {
    group: 'result',
    key: 'replied_pct',
    title: 'Касание → ответ',
    hint: 'из сделок с первым касанием в периоде лид ответил',
    fmt: 'pct',
    better: 1,
  },
  {
    group: 'result',
    key: 'proposal_pct',
    title: 'Касание → КП',
    hint: 'из сделок с первым касанием в периоде дошли до КП',
    fmt: 'pct',
    better: 1,
  },
  {
    group: 'result',
    key: 'meeting_pct',
    title: 'Касание → встреча',
    hint: 'из сделок с первым касанием в периоде дошли до встречи',
    fmt: 'pct',
    better: 1,
  },
  {
    group: 'result',
    key: 'won_pct',
    title: 'Касание → успех',
    hint: 'из сделок с первым касанием в периоде закрыты успешно',
    fmt: 'pct',
    better: 1,
  },
  {
    group: 'discipline',
    key: 'reaction_min',
    title: 'Скорость первого касания',
    hint: 'медиана от появления сделки до первого действия; у базы — все контакты, у входящих заявок — пришедшие в рабочее время',
    fmt: 'min',
    better: -1,
  },
  {
    group: 'discipline',
    key: 'on_time_pct',
    title: 'Задачи вовремя',
    hint: 'из задач, закрытых за период, закрыты до срока',
    fmt: 'pct',
    better: 1,
  },
  {
    group: 'discipline',
    key: 'overdue',
    title: 'Просрочено задач сейчас',
    hint: 'открытые задачи со сроком в прошлом',
    fmt: 'num',
    better: -1,
    now: true,
  },
  {
    group: 'discipline',
    key: 'no_task',
    title: 'Без задачи после касания',
    hint: 'открытые сделки, где касание было, а открытой задачи нет; в базе — ещё и без движения дольше порога',
    fmt: 'num',
    better: -1,
    now: true,
  },
  {
    group: 'discipline',
    key: 'abandoned',
    title: 'Брошено',
    hint: 'открытые сделки без задачи и без движения дольше порога; контакты базы до первого касания не считаются',
    fmt: 'num',
    better: -1,
    now: true,
  },
  {
    group: 'discipline',
    key: 'open',
    title: 'Сделок в работе',
    hint: 'открытые сделки менеджера сейчас, для сравнения нагрузки',
    fmt: 'num',
    better: 0,
    now: true,
  },
];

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
export function computeCompare(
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

  // Оба периода и срез на сейчас пополняются за один проход. Отдельно запоминаем только
  // сделки запрошенной ячейки. pingsOf уже оставил одно напоминание на сделку и московский день.
  const [kind, who, metric] = String(drill).split('.'),
    cell = Number(who),
    m = COMPARE_METRICS.find(x => x.key === metric);
  if (drill && (kind !== 'c' || !m || !cell)) return { drill: null };
  const selected = new Map();
  const mark = (user, key, d, event) => {
    if (user === cell && metric === key && !selected.has(d.id)) selected.set(d.id, { d, event });
  };
  const cur = new Map(),
    prev = new Map(),
    snap = new Map();
  const period = time => (inRange(time, fromMs, toMs) ? cur : inRange(time, prevFrom, fromMs) ? prev : null);
  function stats(map, id) {
    if (!map.has(id))
      map.set(id, {
        first_touches: 0,
        pings: 0,
        messages: 0,
        tasks_done: 0,
        moves: 0,
        replied: 0,
        proposal: 0,
        meeting: 0,
        won: 0,
        revenue: 0,
        checks: 0,
        cohort: 0,
        cohort_replied: 0,
        cohort_proposal: 0,
        cohort_meeting: 0,
        cohort_won: 0,
        reaction: [],
        due_closed: 0,
        on_time: 0,
      });
    return map.get(id);
  }
  function snapshot(id) {
    if (!snap.has(id)) snap.set(id, { overdue: 0, no_task: 0, abandoned: 0, open: 0 });
    return snap.get(id);
  }
  const steps = ['replied', 'proposal', 'meeting'];
  for (const r of reportDeals(db, { pipelineIds, stages, compare: true, drill, stageById, ftOrders, roles, human })) {
    const { d, stage, created, firstTouch } = r,
      owner = d.owner_id;
    const activity = (event, key) => {
      const map = period(event.at);
      if (!map || !human(event.user)) return;
      stats(map, event.user)[key]++;
      if (map === cur) mark(event.user, key, d, event);
    };
    for (const move of r.moves) if (move.from != null && move.user) activity(move, 'moves');
    for (const p of r.pings) activity(p, 'pings');
    for (const msg of r.outgoing) if (msg.user) activity(msg, 'messages');
    for (const task of r.done) {
      const map = period(task.at);
      if (!map || !human(task.user)) continue;
      const s = stats(map, task.user);
      s.tasks_done++;
      if (map === cur) mark(task.user, 'tasks_done', d);
      if (task.due) {
        s.due_closed++;
        if (map === cur) mark(task.user, 'on_time_pct', d);
        if (task.at <= ts(task.due) + MIN) s.on_time++;
      }
    }
    for (const task of r.openTasks)
      if (human(task.user) && task.due_at != null && ts(task.due_at) < now) {
        snapshot(task.user).overdue++;
        mark(task.user, 'overdue', d);
      }
    if (!owner) continue;
    // У ответственного без действий всё равно есть нули за оба периода (в том числе пустой средний чек).
    stats(cur, owner);
    stats(prev, owner);
    const won = stage.kind === 'won',
      pid = stage.pipeline_id;
    const touched = period(firstTouch);
    if (touched) {
      const s = stats(touched, owner);
      s.first_touches++;
      s.cohort++;
      if (touched === cur) mark(owner, 'first_touches', d);
      for (const role of steps)
        if (r[role].ever) {
          s['cohort_' + role]++;
          if (touched === cur) mark(owner, role + '_pct', d);
        }
      if (won) {
        s.cohort_won++;
        if (touched === cur) mark(owner, 'won_pct', d);
      }
    }
    for (const role of steps) {
      const map = period(r[role].at);
      if (map) {
        stats(map, owner)[role]++;
        if (map === cur) mark(owner, role, d);
      }
    }
    const closed = won && period(r.closedAt ?? ts(d.updated_at));
    if (closed) {
      const s = stats(closed, owner);
      s.won++;
      if (closed === cur) mark(owner, 'won', d);
      if (d.price > 0) {
        s.revenue += d.price;
        s.checks++;
        if (closed === cur) {
          mark(owner, 'revenue', d);
          mark(owner, 'avg_check', d);
        }
      }
    }
    const entered = period(created);
    if (entered && firstTouch != null && (outbound.has(pid) || isWorking(created))) {
      stats(entered, owner).reaction.push(firstTouch - created);
      if (entered === cur) mark(owner, 'reaction_min', d);
    }
    if (won || stage.kind === 'lost') continue;
    const s = snapshot(owner),
      openTask = !!r.openTasks.length,
      idleMs = now - r.lastActivity;
    s.open++;
    mark(owner, 'open', d);
    if (noTaskProblem({ firstTouch, openTask, outbound: outbound.has(pid), idleMs, abandonMs: abandon * DAY })) {
      s.no_task++;
      mark(owner, 'no_task', d);
    }
    if (!openTask && !base.has(d.stage_id) && idleMs > abandon * DAY) {
      s.abandoned++;
      mark(owner, 'abandoned', d);
    }
  }
  for (const map of [cur, prev])
    for (const s of map.values()) {
      s.avg_check = s.checks ? Math.round(s.revenue / s.checks) : null;
      for (const step of [...steps, 'won']) s[step + '_pct'] = pct(s['cohort_' + step], s.cohort);
      s.reaction_min = s.reaction.length ? Math.round(median(s.reaction) / MIN) : null;
      s.on_time_pct = pct(s.on_time, s.due_closed);
    }
  if (drill) {
    // При одинаковой дате создания прежний порядок задаёт первое событие ячейки:
    // у переводов и сообщений — created_at,id, у задач — индекс deal_id, у остальных — порядок сделок.
    const list = [...selected.values()];
    if (metric === 'moves' || metric === 'messages')
      list.sort(({ event: a }, { event: b }) => (a.date === b.date ? a.key - b.key : a.date < b.date ? -1 : 1));
    else if (['tasks_done', 'overdue', 'on_time_pct'].includes(metric)) list.sort((a, b) => a.d.id - b.d.id);
    const ids = visibleDeals(
        db,
        vis,
        list.map(x => x.d.id),
      ),
      user = db.prepare('SELECT name FROM users WHERE id=?').get(cell),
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
          .map(x => selected.get(x).d)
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
