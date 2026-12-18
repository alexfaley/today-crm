import { reportDeals, ts } from './report-deals.js';
export { ts };
import { parseJsonObject } from '../src/json.js';
import { translate, pluralFor, intlFor } from '../src/i18n.js';
import '../src/i18n-dicts.js'; // отчёты на английском и сербском: словари на сервере нужны оба
import {
  baseStages,
  firstTouchOrders,
  guessRoles,
  humanOf,
  noTaskProblem,
  outboundPipelines as outboundOf,
  rolesFor,
  serviceUsers,
} from './report-rules.js';
// today CRM: раздел «Отчёты» — расчёт метрик для дашбордов «Директору» и «Руководителю продаж».
// Отвечает на вопросы оценки отдела продаж: лиды в месяц, реакция в рабочее и нерабочее время, нагрузка на менеджера,
// срок сделки, процент закрытых, воронка по этапам, брошенные, средний чек, скорость ответа лиду, пинги после касания.
// «Ключевые этапы» (первое касание, пинг, лид ответил, КП, встреча) задаются на воронку: report_stage_roles.

const ROLES = ['first_touch', 'ping', 'replied', 'proposal', 'meeting'];
const MSK = 3 * 3600000,
  MIN = 60000,
  HOUR = 3600000,
  DAY = 86400000;
export const defaultReportSettings = {
  work_days: [1, 2, 3, 4, 5],
  work_start: '10:00',
  work_end: '19:00',
  abandon_days: 7,
};

export function createReportTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS report_stage_roles (
    stage_id INTEGER PRIMARY KEY REFERENCES stages(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK(role IN ('first_touch','ping','replied','proposal','meeting')))`);
}
export function setReportRoles(db, pipelineId, roles) {
  createReportTables(db);
  const stageIds = db
    .prepare('SELECT id FROM stages WHERE pipeline_id=?')
    .all(pipelineId)
    .map(r => r.id);
  db.transaction(() => {
    db.prepare(`DELETE FROM report_stage_roles WHERE stage_id IN (${stageIds.map(() => '?').join(',') || 'NULL'})`).run(
      ...stageIds,
    );
    for (const [stageId, role] of Object.entries(roles || {})) {
      if (role && ROLES.includes(role) && stageIds.includes(Number(stageId)))
        db.prepare('INSERT INTO report_stage_roles (stage_id,role) VALUES (?,?)').run(Number(stageId), role);
    }
  })();
}
export const getReportRoles = (db, pipelineId) =>
  Object.fromEntries(
    db
      .prepare(
        'SELECT r.stage_id,r.role FROM report_stage_roles r JOIN stages s ON s.id=r.stage_id WHERE s.pipeline_id=?',
      )
      .all(pipelineId)
      .map(r => [r.stage_id, r.role]),
  );

// угадывание ролей по названиям — в server/report-rules.js (общие правила отчётов)
export { guessRoles };

export function readSettings(db) {
  const saved = db.prepare("SELECT value FROM app_settings WHERE key='report_settings'").get()?.value;
  return { ...defaultReportSettings, ...parseJsonObject(saved) };
}

export const median = list => {
  if (!list.length) return null;
  const a = [...list].sort((x, y) => x - y),
    m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
export const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const hm = s => {
  const [h, m] = String(s).split(':').map(Number);
  return h + (m || 0) / 60;
};

// Для точной медианы нужны все интервалы. Копия массива при сортировке и промежуточные
// массивы для каждого порога давали пик на длинных периодах. Числа копим блоками, перед
// сортировкой собираем только одну группу. Порядок чисел внутри группы нигде не показываем.
class Intervals {
  length = 0;
  blocks = [];
  push(value) {
    // Для небольших групп (один сотрудник или этап) начинаем с 64 чисел.
    const i = this.length++;
    if (i === 0) this.blocks.push(new Float64Array(64));
    if (i >= 64 && (i - 64) % 1024 === 0) this.blocks.push(new Float64Array(1024));
    this.blocks[this.blocks.length - 1][i < 64 ? i : (i - 64) % 1024] = value;
  }
  sorted() {
    if (this.blocks.length === 1) return this.blocks[0].subarray(0, this.length).sort();
    const values = new Float64Array(this.length);
    let offset = 0;
    for (const block of this.blocks) {
      values.set(block.subarray(0, this.length - offset), offset);
      offset += block.length;
    }
    return values.sort();
  }
}
function middle(values) {
  const n = values.length,
    m = Math.floor(n / 2);
  return n === 0 ? null : n % 2 ? values[m] : (values[m - 1] + values[m]) / 2;
}
const reactionGroup = () => ({ leads: 0, times: new Intervals() });
function addReaction(group, r) {
  group.leads++;
  if (r.firstTouch != null) group.times.push(r.firstTouch - r.created);
}
function reaction({ leads, times }, days = false) {
  const touched = times.length;
  const ordered = times.sorted();
  // Слева от границы лежат все значения меньше порога (или равные ему для «в течение»).
  function countBefore(ms, inclusive = false) {
    let lo = 0,
      hi = touched;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (ordered[mid] < ms || (inclusive && ordered[mid] === ms)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const within = ms => (touched ? pct(countBefore(ms, true), leads) : null);
  return {
    leads,
    touched,
    not_touched: leads - touched,
    median_min: touched ? Math.round(middle(ordered) / MIN) : null,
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
      .map(([label, a, b]) => ({ label, count: countBefore(b) - countBefore(a) }))
      .concat([{ label: 'нет касания', count: leads - touched }]),
  };
}

function newSummary() {
  return {
    leads: 0,
    prev: 0,
    wonPrev: 0,
    won: 0,
    lost: 0,
    open: 0,
    wonPeriod: 0,
    wonPeriodPrev: 0,
    lostPeriod: 0,
    late: 0,
    lateSum: 0,
    latePriced: 0,
    openNow: 0,
    notBase: 0,
    abandoned: 0,
    baseWaiting: 0,
    revenue: 0,
    priced: 0,
    firstTouches: 0,
    steps: 0,
    worked: 0,
    replied: 0,
    pinged: 0,
    followups: 0,
    all: reactionGroup(),
    working: reactionGroup(),
    off: reactionGroup(),
    inboundWorking: reactionGroup(),
    inboundOff: reactionGroup(),
    cycles: new Intervals(),
    replies: new Intervals(),
  };
}

function addSummary(s, r, allMode) {
  if (r.current) {
    s.leads++;
    if (r.won) s.won++;
    else if (r.lost) s.lost++;
    else s.open++;
    addReaction(s.all, r);
    addReaction(r.working ? s.working : s.off, r);
    if (!r.outbound) addReaction(r.working ? s.inboundWorking : s.inboundOff, r);
    for (const time of r.replyTimes) s.replies.push(time);
  } else if (r.previous) {
    s.prev++;
    if (r.won) s.wonPrev++;
  }
  if (r.wonPeriod) {
    s.wonPeriod++;
    if (r.wonAt) s.cycles.push((r.wonAt - r.created) / DAY);
    if (r.d.price > 0) {
      s.priced++;
      s.revenue += r.d.price;
    }
  }
  if (r.wonPrev) s.wonPeriodPrev++;
  if (r.lostPeriod) s.lostPeriod++;
  if (!r.won && !r.lost) {
    s.openNow++;
    if (!r.inBase) s.notBase++;
    if (r.abandoned) s.abandoned++;
    if (r.outbound && r.firstTouch == null) s.baseWaiting++;
    if (r.late) {
      s.late++;
      if (r.d.price > 0) {
        s.lateSum += r.d.price;
        s.latePriced++;
      }
    }
  }
  if (r.touchedIn) s.firstTouches++;
  if (r.stepIn) s.steps++;
  if (allMode ? r.acted : r.current && r.firstTouch != null) {
    s.worked++;
    if (allMode ? r.repliedIn : r.replied) s.replied++;
    const pings = allMode ? r.pingsIn : r.followups;
    if (pings) s.pinged++;
    s.followups += pings;
  }
}
function summary(s, workingDays, outbound, allMode, lateStages) {
  const closed = s.wonPeriod + s.lostPeriod;
  return {
    leads: s.leads,
    leads_prev: s.prev,
    leads_per_day: Math.round((s.leads / workingDays) * 10) / 10,
    working_days: workingDays,
    reaction_all: reaction(s.all, outbound),
    reaction_working: reaction(s.working),
    reaction_off: reaction(s.off),
    inbound_reaction_working: reaction(s.inboundWorking),
    inbound_reaction_off: reaction(s.inboundOff),
    won: s.won,
    lost: s.lost,
    open: s.open,
    won_period: s.wonPeriod,
    late: s.late,
    late_sum: s.lateSum,
    late_priced: s.latePriced,
    late_stages: lateStages,
    won_period_prev: s.wonPeriodPrev,
    open_now: s.openNow,
    won_pct: allMode ? pct(s.wonPeriod, closed) : pct(s.won, s.leads),
    lost_pct: allMode ? pct(s.lostPeriod, closed) : pct(s.lost, s.leads),
    closed_pct: allMode ? null : pct(s.won + s.lost, s.leads),
    won_prev_pct: pct(s.wonPrev, s.prev),
    cycle_days_median: s.cycles.length ? Math.round(middle(s.cycles.sorted()) * 10) / 10 : null,
    cycle_count: s.cycles.length,
    avg_check: s.priced ? Math.round(s.revenue / s.priced) : null,
    avg_check_count: s.priced,
    revenue: s.revenue,
    abandoned: s.abandoned,
    abandoned_pct: pct(s.abandoned, s.notBase),
    reply_median_min: s.replies.length ? Math.round(middle(s.replies.sorted()) / MIN) : null,
    reply_count: s.replies.length,
    replied: s.replied,
    replied_pct: pct(s.replied, s.worked),
    followup_deals: s.pinged,
    followup_pct: pct(s.pinged, s.worked),
    followups: s.followups,
    touched: s.all.times.length,
    first_touches: s.firstTouches,
    steps_period: s.steps,
    base_waiting: s.baseWaiting,
    ...(allMode ? { worked: s.worked, lost_period: s.lostPeriod, closed_period: closed } : {}),
  };
}
// details — добавить в ответ построчно сделки периода (для API: скорость реакции по каждой сделке)
export function computeReport(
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
    tab = null,
    lang = 'ru',
  },
) {
  if (drill || details) tab = null;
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

  // Вкладка задаёт объём расчёта. Права и окончательный набор полей по-прежнему проверяют маршрут и pickTab.
  const controlOnly = tab === 'control';
  const needControl = !drill && (!tab || controlOnly);
  const needRop = !drill && (!tab || tab === 'rop');
  const current = ms => ms != null && ms >= fromMs && ms < toMs;
  const previous = ms => ms != null && ms >= prevFrom && ms < fromMs;
  const pipelineNames = new Map(
    db
      .prepare(`SELECT id,name FROM pipelines WHERE id IN (${pIn})`)
      .all(...pipelineIds)
      .map(p => [p.id, p.name]),
  );
  const overall = newSummary(),
    byOwner = new Map(),
    owners = new Set(),
    otherOwners = new Set();
  const byMonth = new Map(),
    byPipe = new Map(),
    sourceMap = new Map(),
    reasonMap = new Map(),
    peopleMap = new Map();
  const control = [],
    controlOpen = {},
    abandonedList = [],
    deals = [];
  const onStage = new Map(),
    inPipeline = new Map(),
    arrived = new Map(),
    moved = new Map(),
    nowSpans = new Map(),
    passedSpans = new Map();
  const add = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  const NO_SOURCE = '—';
  let lostCount = 0,
    lostPrevCount = 0;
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
  const cohortWeeks = [];
  for (let ws = firstWeek; ws <= lastWeek; ws += 7 * DAY)
    cohortWeeks.push({
      week: new Date(ws + MSK).toISOString().slice(0, 10),
      touched: 0,
      replied: 0,
      proposal: 0,
      meeting: 0,
      won: 0,
    });

  function recordControl(r) {
    const { d, stage, overdue, noTask } = r;
    controlOpen[stage.id] = (controlOpen[stage.id] || 0) + 1;
    const id = d.owner_id;
    if (id) {
      if (!peopleMap.has(id))
        peopleMap.set(id, { id, name: userName.get(id) || '—', overdue: 0, no_task: 0, abandoned: 0, open: 0 });
      const x = peopleMap.get(id);
      x.open++;
      if (overdue.length) x.overdue++;
      if (noTask) x.no_task++;
      if (r.abandoned) x.abandoned++;
    }
    if (!noTask && !overdue.length) return;
    const no_task = r.noTask,
      od = r.overdue[0];
    const overdue_days = od ? Math.max(0, Math.floor((now - ts(od.due_at)) / DAY)) : null;
    control.push({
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
    });
  }

  // У отрезка храним только длительность, а у открытой сделки — время входа и поля для пяти ссылок.
  function recordSpans(r, moves) {
    const { stage, d } = r;
    for (let i = 0; i < Math.max(1, moves.length); i++) {
      const id = moves.length ? moves[i].stage : stage.id;
      const enter = moves.length ? moves[i].at : r.created,
        leave = moves[i + 1]?.at;
      if (enter == null) continue;
      if (leave == null) {
        if (id === stage.id && !r.won && !r.lost) {
          if (!nowSpans.has(id)) nowSpans.set(id, { ages: new Intervals(), stuck: [] });
          const { ages, stuck } = nowSpans.get(id);
          ages.push(now - enter);
          // Только пять сделок попадут в ответ. При одинаковом времени сохраняем порядок обхода.
          if (stuck.length < 5 || enter < stuck[4].enter) {
            const pos = stuck.findIndex(item => item.enter > enter);
            stuck.splice(pos < 0 ? stuck.length : pos, 0, {
              enter,
              id: d.id,
              name: d.name,
              owner: userName.get(d.owner_id) || '—',
            });
            if (stuck.length > 5) stuck.pop();
          }
        }
      } else if (current(leave)) {
        if (!passedSpans.has(id)) passedSpans.set(id, new Intervals());
        passedSpans.get(id).push(leave - enter);
      }
    }
  }

  function recordFunnel(r, moves) {
    const pid = r.stage.pipeline_id;
    if (!allMode && !r.current) return;
    add(onStage, r.stage.id);
    add(inPipeline, pid);
    if (allMode) {
      const ids = new Set();
      for (const move of moves) if (current(move.at) && stageById.has(move.stage)) ids.add(move.stage);
      if (ids.size) add(moved, pid);
      for (const id of ids) add(arrived, id);
    } else {
      // В режиме новых лидов показаны и пропущенные ступени до самой дальней достигнутой.
      const list = funnelStages.get(pid);
      let last = -Infinity;
      for (const id of [r.stage.id, ...moves.map(m => m.stage)]) {
        const s = stageById.get(id);
        if (s && s.pipeline_id === pid && s.kind !== 'lost') last = Math.max(last, s.sort_order);
      }
      for (const s of list) if (s.kind !== 'lost' && s.sort_order <= last) add(arrived, s.id);
    }
  }
  const funnelStages = new Map(pipelineIds.map(pid => [pid, stages.filter(s => s.pipeline_id === pid)]));
  const sourceOf = r => String(r.d.source || '').trim() || NO_SOURCE;
  function recordSource(r) {
    const source = sourceOf(r);
    if (!sourceMap.has(source)) sourceMap.set(source, { source, leads: 0, replied: 0, won: 0, revenue: 0 });
    const x = sourceMap.get(source);
    x.leads++;
    if (r.replied) x.replied++;
    if (r.won) {
      x.won++;
      x.revenue += Number(r.d.price) || 0;
    }
  }
  function recordRop(r, moves) {
    const { d, stage } = r;
    recordFunnel(r, moves);
    recordSpans(r, moves);
    if (r.current) {
      const pid = stage.pipeline_id;
      if (!byPipe.has(pid)) byPipe.set(pid, { all: reactionGroup(), working: reactionGroup(), off: reactionGroup() });
      const group = byPipe.get(pid);
      addReaction(group.all, r);
      addReaction(r.working ? group.working : group.off, r);
      recordSource(r);
    }
    if (r.firstTouch != null) {
      const week = cohortWeeks[Math.floor((r.firstTouch - firstWeek) / (7 * DAY))];
      if (week) for (const step of COHORT_STEPS) if (step === 'touched' || r[step]) week[step]++;
    }
    const owner = userName.get(d.owner_id) || '—';
    if (r.abandoned)
      abandonedList.push({ id: d.id, name: d.name, owner, stage: stage.name, idle_days: r.idleDays, price: d.price });
    if (r.lostPeriod || r.lostPrev) {
      const reason = (d.loss_reason || '').trim() || 'Без причины';
      if (!reasonMap.has(reason))
        reasonMap.set(reason, { reason, count: 0, amount: 0, prev: 0, owners: {}, deals: [] });
      const item = reasonMap.get(reason);
      if (r.lostPeriod) {
        lostCount++;
        item.count++;
        item.amount += Number(d.price) || 0;
        item.owners[owner] = (item.owners[owner] || 0) + 1;
        item.deals.push({ id: d.id, name: d.name, owner, price: Number(d.price) || 0, lost_at: r.lostAt });
      } else {
        lostPrevCount++;
        item.prev++;
      }
    }
  }

  // Несколько входящих подряд ждут одного ответа. Указатель по ответам только идёт вперёд:
  // после найденного ответа более ранние входящие уже пропускаются.
  function replyTimes(x) {
    const replies = [];
    if (x.firstTouch == null || !x.incoming.length) return replies;
    const outs = [...x.outgoing, ...x.notes]
      .filter(o => human(o.user))
      .map(o => o.at)
      .sort((a, b) => a - b);
    let answered = -Infinity,
      i = 0;
    for (const inc of x.incoming) {
      if (inc < x.firstTouch || inc < answered) continue;
      while (i < outs.length && !(outs[i] > inc)) i++;
      if (i === outs.length) break;
      answered = outs[i];
      replies.push(answered - inc);
    }
    return replies;
  }

  const drillRows = [];
  const [kind, a, b] = String(drill).split('.');
  const target = stageById.get(Number(b));
  const cohortStart = kind === 'coh' ? Date.parse(a + 'T00:00:00Z') - MSK : null;
  const matchesOwner = r => a === 'all' || r.d.owner_id === Number(a);
  const T = k => translate(lang, k);
  // Для раскрытия цифры храним только строки этой цифры. Индекс источника зависит от числа
  // лидов, поэтому его определяем после сортировки источников.
  const managerMetrics = {
    leads: ['новые лиды периода', r => r.current],
    worked: ['сделки в работе за период', r => r.acted],
    first_touches: ['первое касание за период', r => r.touchedIn],
    steps: ['дошли до встречи или КП за период', r => r.stepIn],
    replied: allMode
      ? ['откликнулись за период', r => r.acted && r.repliedIn]
      : ['ответили', r => r.current && r.firstTouch != null && r.replied],
    followup: allMode
      ? ['пинговали за период', r => r.acted && r.pingsIn > 0]
      : ['пинговали', r => r.current && r.firstTouch != null && r.followups > 0],
    won: allMode
      ? ['закрыты за период', r => r.wonPeriod || r.lostPeriod]
      : ['успешные из лидов периода', r => r.current && r.won],
    lost: ['закрытые из лидов периода', r => r.current && r.lost],
    open: ['в работе из лидов периода', r => r.current && !r.won && !r.lost],
    won_period: ['успешные за период', r => r.wonPeriod],
    abandoned: ['брошенные сейчас', r => r.abandoned],
    late: ['в работе на этапе КП и дальше', r => r.late],
  };
  const controlMetrics = {
    overdue: ['просроченные задачи', r => r.overdue.length],
    no_task: ['без задачи после касания', r => r.noTask],
    abandoned: ['брошенные', r => r.abandoned],
    open: ['открытые сделки', () => true],
  };
  const metric = kind === 'ctl' ? controlMetrics[b] : managerMetrics[b];
  function recordDrill(r, moves) {
    const row = (enter, source) => drillRows.push({ d: r.d, stage: r.stage, created: r.created, enter, source });
    if (kind === 'm' || kind === 'ctl') {
      if (matchesOwner(r) && Array.isArray(metric) && (kind === 'm' || (!r.won && !r.lost)) && metric[1](r)) row();
    } else if (kind === 'ceo' && a === 'check' && r.wonPeriod && Number(r.d.price) > 0) row();
    else if (kind === 'src' && r.current) {
      recordSource(r);
      if (b === 'leads' || (b === 'won' && r.won) || (b === 'replied' && r.replied)) row(null, sourceOf(r));
    } else if (
      kind === 'coh' &&
      r.firstTouch != null &&
      r.firstTouch >= cohortStart &&
      r.firstTouch < cohortStart + 7 * DAY &&
      (b === 'touched' || r[b])
    )
      row();
    else if (kind === 'st') {
      const id = Number(a);
      for (let i = 0; i < Math.max(1, moves.length); i++) {
        const stage = moves.length ? moves[i].stage : r.stage.id;
        const enter = moves.length ? moves[i].at : r.created,
          leave = moves[i + 1]?.at;
        if (stage !== id || enter == null) continue;
        if (b === 'now' && leave == null && stage === r.stage.id && !r.won && !r.lost) row(enter);
        if (b === 'passed' && current(leave)) row();
      }
    } else if (kind === 'funnel' && target && (allMode || r.current)) {
      if (a === 'now' && r.stage.id === target.id) row();
      if (a === 'reached') {
        if (allMode) {
          if (moves.some(m => m.stage === target.id && current(m.at))) row();
        } else if (
          r.stage.pipeline_id === target.pipeline_id &&
          [r.stage, ...moves.map(m => stageById.get(m.stage))].some(
            s => s && s.pipeline_id === target.pipeline_id && s.kind !== 'lost' && s.sort_order >= target.sort_order,
          )
        )
          row();
      }
    }
  }
  function drillResult() {
    let title,
      list = drillRows;
    if ((kind === 'm' || kind === 'ctl') && Array.isArray(metric)) {
      title = `${a === 'all' ? T('Все менеджеры') : userName.get(Number(a)) || '—'} · ${T(metric[0])}`;
    } else if (kind === 'ceo' && a === 'check') title = T('успешные за период с бюджетом');
    else if (kind === 'funnel' && target && ['now', 'reached'].includes(a)) {
      title = `${target.name} · ${T(a === 'now' ? 'сейчас на этапе' : allMode ? 'пришли на этап за период' : 'дошли до этапа')}`;
    } else if (kind === 'src') {
      const x = sourceList[Number(a)];
      if (!x || !['leads', 'replied', 'won'].includes(b)) return null;
      list = list.filter(r => r.source === x.source);
      title = `${x.source === NO_SOURCE ? T('без источника') : x.source} · ${T({ leads: 'новые лиды периода', replied: 'ответили', won: 'успешные' }[b])}`;
    } else if (kind === 'st') {
      const st = stageById.get(Number(a));
      if (!st || !['now', 'passed'].includes(b)) return null;
      if (b === 'now') list.sort((x, y) => x.enter - y.enter);
      title = `${st.name} · ${T(b === 'now' ? 'сейчас на этапе, дольше всех сверху' : 'ушли с этапа за период')}`;
    } else if (kind === 'coh' && /^\d{4}-\d{2}-\d{2}$/.test(a) && COHORT_STEPS.includes(b)) {
      title = `${translate(lang, 'неделя с {date}', { date: a.split('-').reverse().join('.') })} · ${T({ touched: 'первое касание', replied: 'ответили', proposal: 'дошли до КП', meeting: 'дошли до встречи', won: 'успешные' }[b])}`;
    } else return null;
    return dealsOf(drill, title, list, kind !== 'st');
  }

  for (const x of reportDeals(db, {
    pipelineIds,
    stages,
    ownerIds,
    tab,
    drill,
    stageById,
    ftOrders: firstTouchOrder,
    roles,
    human,
  })) {
    const { d, stage, created, firstTouch, moves, lastActivity } = x;
    const isOutbound = outboundPipelines.has(stage.pipeline_id),
      openTask = !!x.openTasks.length;
    const idleMs = now - lastActivity,
      inBase = base.has(stage.id),
      won = stage.kind === 'won',
      lost = stage.kind === 'lost';
    const r = {
      d,
      stage,
      created,
      firstTouch,
      openTask,
      won,
      lost,
      inBase,
      outbound: isOutbound,
      idleDays: Math.floor(idleMs / DAY),
      overdue: x.openTasks.filter(t => t.due_at && ts(t.due_at) < now).sort((a, b) => ts(a.due_at) - ts(b.due_at)),
      abandoned: stage.kind === 'active' && !openTask && !inBase && idleMs > abandon * DAY,
      noTask: noTaskProblem({ firstTouch, openTask, outbound: isOutbound, idleMs, abandonMs: abandon * DAY }),
    };
    if (needControl && !won && !lost) recordControl(r);
    if (controlOnly) continue;
    const closedAt = won || lost ? (x.closedAt ?? ts(d.updated_at)) : null;
    r.wonAt = won ? closedAt : null;
    r.lostAt = lost ? closedAt : null;
    r.wonPeriod = won && current(closedAt);
    r.wonPrev = won && previous(closedAt);
    r.lostPeriod = lost && current(closedAt);
    r.lostPrev = lost && previous(closedAt);
    r.current = current(created);
    r.previous = previous(created);
    r.working = r.current && isWorking(created);
    r.late = isLate(r);
    r.replied = x.replied.ever;
    r.proposal = x.proposal.ever;
    r.meeting = x.meeting.ever;
    r.touchedIn = current(firstTouch);
    r.stepIn = current(x.proposal.at) || current(x.meeting.at);
    r.acted = [moves, x.outgoing, x.done, x.notes].some(list => list.some(e => human(e.user) && current(e.at)));
    r.repliedIn =
      x.incoming.some(at => firstTouch != null && at > firstTouch && current(at)) ||
      moves.some(
        m =>
          current(m.at) &&
          (['replied', 'proposal', 'meeting'].includes(roles[m.stage]) || stageById.get(m.stage)?.kind === 'won'),
      );
    r.followups = x.pings.length;
    r.pingsIn = x.pings.filter(p => current(p.at)).length;
    if (drill) {
      recordDrill(r, moves);
      continue;
    }
    r.replyTimes = r.current && tab !== 'ceo' ? replyTimes(x) : [];
    if (details && r.current) deals.push(dealDetail(r));
    if (r.current) {
      const date = new Date(created + MSK);
      const month = date.getUTCFullYear() + '-' + String(date.getUTCMonth() + 1).padStart(2, '0');
      if (!byMonth.has(month)) byMonth.set(month, { month, leads: 0, won: 0 });
      const entry = byMonth.get(month);
      entry.leads++;
      if (won) entry.won++;
    }
    addSummary(overall, r, allMode);
    const id = d.owner_id;
    if (id) {
      if (r.current) owners.add(id);
      if (r.wonPeriod || (allMode && r.acted)) otherOwners.add(id);
      if (!byOwner.has(id)) byOwner.set(id, newSummary());
      addSummary(byOwner.get(id), r, allMode);
    }
    if (needRop) recordRop(r, moves);
  }
  const sourceList = [...sourceMap.values()].sort(
    (a, b) =>
      (a.source === NO_SOURCE) - (b.source === NO_SOURCE) ||
      b.leads - a.leads ||
      a.source.localeCompare(b.source, 'ru'),
  );
  if (drill) return { drill: drillResult() };
  const finish = s => summary(s, workingDays, outbound, allMode, lateFrom.size > 0);
  const total = finish(overall);
  // При равенстве показателей первыми шли владельцы лидов периода, затем — остальных сделок с активностью.
  for (const id of otherOwners) owners.add(id);
  const managers = [...owners]
    .map(id => {
      const s = finish(byOwner.get(id));
      return {
        id,
        name: userName.get(id) || '—',
        ...s,
        leads_per_week: Math.round((s.leads / Math.max(1, workingDays / 5)) * 10) / 10,
        leads_per_month: Math.round((s.leads / Math.max(1, workingDays / 21)) * 10) / 10,
      };
    })
    .sort((a, b) => (allMode ? b.worked - a.worked : 0) || b.leads - a.leads);
  const reactionByPipeline = pipelineIds
    .filter(pid => byPipe.has(pid))
    .map(pid => {
      const g = byPipe.get(pid),
        out = outboundPipelines.has(pid);
      return {
        pipeline_id: pid,
        name: pipelineNames.get(pid),
        outbound: out,
        all: reaction(g.all, out),
        working: reaction(g.working),
        off: reaction(g.off),
      };
    });
  const funnel = [];
  if (needRop)
    for (const pid of pipelineIds) {
      const all = funnelStages.get(pid);
      const list = allMode ? all : all.filter(s => s.kind !== 'lost');
      const size = inPipeline.get(pid) || 0;
      let prev = null;
      for (const s of list) {
        const reached = arrived.get(s.id) || 0,
          nowOn = onStage.get(s.id) || 0;
        funnel.push({
          pipeline_id: pid,
          stage_id: s.id,
          name: s.name,
          color: s.color,
          kind: s.kind,
          role: roles[s.id] || null,
          reached,
          reached_pct: pct(reached, allMode ? moved.get(pid) : size),
          conversion: !allMode && prev ? pct(reached, prev) : null,
          now: nowOn,
          now_pct: pct(nowOn, size),
        });
        prev = reached;
      }
      const lost = all.find(s => s.kind === 'lost');
      if (!allMode && lost) {
        const n = onStage.get(lost.id) || 0;
        funnel.push({
          pipeline_id: pid,
          stage_id: lost.id,
          name: lost.name,
          color: lost.color,
          kind: 'lost',
          reached: n,
          reached_pct: pct(n, size),
          conversion: null,
          now: n,
          now_pct: pct(n, size),
        });
      }
    }
  const sources = sourceList.map((x, i) => ({
    i,
    source: x.source,
    leads: x.leads,
    replied: x.replied,
    won: x.won,
    won_pct: pct(x.won, x.leads),
    revenue: x.revenue,
  }));
  const days1 = ms => (ms == null ? null : Math.round((ms / DAY) * 10) / 10);
  const stageTimes = needRop
    ? stages
        .filter(s => s.kind === 'active')
        .map(st => {
          const { ages, stuck } = nowSpans.get(st.id) || { ages: new Intervals(), stuck: [] };
          const passed = passedSpans.get(st.id) || new Intervals();
          return {
            id: st.id,
            name: st.name,
            pipeline_id: st.pipeline_id,
            median_days: days1(middle(passed.sorted())),
            passed: passed.length,
            now: ages.length,
            now_median_days: days1(middle(ages.sorted())),
            stuck: stuck.map(sp => ({
              id: sp.id,
              name: sp.name,
              owner: sp.owner,
              days: Math.floor((now - sp.enter) / DAY),
            })),
          };
        })
    : [];
  control.sort((a, b) => b.problem_days - a.problem_days);
  abandonedList.sort((a, b) => b.idle_days - a.idle_days);
  const controlPeople = [...peopleMap.values()].sort(
    (a, b) => b.overdue + b.no_task + b.abandoned - (a.overdue + a.no_task + a.abandoned) || b.open - a.open,
  );
  const lostReasons = {
    total: lostCount,
    prev_total: lostPrevCount,
    items: [...reasonMap.values()]
      .map(x => ({
        ...x,
        share: pct(x.count, lostCount),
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
    pipeline_names: Object.fromEntries(pipelineNames),
    cohort_weeks: cohortWeeks,
    control_people: controlPeople,
    control_open: controlOpen,
    outbound,
    ceo:
      tab && tab !== 'ceo' ? undefined : ceoView(total, managers, abandon, outbound, allMode, lang, reportCurrency(db)),
    ...(details ? { deals } : {}),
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
