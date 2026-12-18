// today CRM: отчёт «Мой день» — что менеджеру сделать сегодня: просроченные задачи и задачи
// на сегодня, новые заявки в воронках, свои открытые сделки без задач и что изменилось в его сделках за сутки
// чужими руками (клиент ответил, коллега сдвинул этап, сработал триггер). День — московский, как во всех отчётах.
import { dealSqlFor, entitySqlFor, historySqlFor, leadSqlFor, taskSqlFor } from './access/policy.js';
import { presentAllWith } from './access/present.js';
import { readSettings } from './reports.js';
import { baseStages, outboundPipelines, rolesFor, serviceUsers } from './report-rules.js';
import { translate } from '../src/i18n.js';

const MSK = 3 * 3600000,
  DAY = 86400000;
const iso = ms => new Date(ms).toISOString();
// время в формате CURRENT_TIMESTAMP (история пишется им): сравнение строкой идёт по индексу activity(user_id, created_at)
const sqlTime = ms => iso(ms).slice(0, 19).replace('T', ' ');

// vis — видимость того, кто смотрит (visibilityOf из server/access/policy.js), посчитанная в основном потоке: поток её
// только применяет чистыми функциями политики. Видны задачи этого дня, видимые смотрящему; у задачи невидимой
// или удалённой сделки нет ни номера, ни названия сделки, у невидимых или удалённых контакта и компании — ни номера,
// ни имени. Сделки без задач и изменения за сутки (история) — только с правом see.notes (historySqlFor), заявки —
// по видимости «Входящих». Строки — без того, что роли не видно (present.js): телефоны и почты в названии задачи,
// заявки и в истории — «скрыто», имя-телефон контакта и заявителя — тоже. Без vis не видно ничего (закрыто
// по умолчанию); полная видимость для API и тестов — INTEGRATION_VISIBILITY
// Период: period — day | week | month, anchor — день «ГГГГ-ММ-ДД» по Москве внутри
// периода (по умолчанию сегодня). Просроченное, важные, заявки, без задач и изменения — всегда на «сейчас»; период
// задаёт «На сегодня / неделю / месяц», итог, часы (дни) и следующий период
// range — свой период «с anchor по to» включительно («в календаре нужна возможность выбрать
// период»), не длиннее RANGE_DAYS дней; следующего периода у него нет (nextEnd = end)
export const RANGE_DAYS = 93;
const isDay = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '');
export function periodBounds(now, period = 'day', anchor = '', to = '') {
  if (period === 'range' && isDay(anchor) && isDay(to)) {
    const [a, b] = [Date.parse(anchor + 'T00:00:00Z') - MSK, Date.parse(to + 'T00:00:00Z') - MSK].sort((x, y) => x - y);
    const end = Math.min(b, a + (RANGE_DAYS - 1) * DAY) + DAY;
    return { period, start: a, end, nextEnd: end };
  }
  if (period === 'range') period = 'day';
  const d = isDay(anchor) ? new Date(anchor + 'T00:00:00Z') : new Date(now + MSK);
  const y = d.getUTCFullYear(),
    m = d.getUTCMonth(),
    day = d.getUTCDate();
  if (period === 'month') {
    const start = Date.UTC(y, m, 1) - MSK;
    return { period, start, end: Date.UTC(y, m + 1, 1) - MSK, nextEnd: Date.UTC(y, m + 2, 1) - MSK };
  }
  if (period === 'week') {
    const back = (d.getUTCDay() + 6) % 7,
      start = Date.UTC(y, m, day - back) - MSK;
    return { period, start, end: start + 7 * DAY, nextEnd: start + 14 * DAY };
  }
  const start = Date.UTC(y, m, day) - MSK;
  return { period: 'day', start, end: start + DAY, nextEnd: start + 2 * DAY };
}

// задача на записи из корзины (сделка, контакт, компания) не правится никем (taskLinksLive в server/core.js) и в
// списке задач скрыта (server/task-query.js): в «Моём дне» её тоже нет, иначе «Выполнить» отвечает «Задача не найдена»
// (боевой). Проверка без видимости: своя задача на невидимой сделке остаётся
// задачи — только из сделок отмеченных воронок («показываются задачи из других воронок»);
// задача без сделки (на контакте, компании) — только когда отмечены все видимые воронки. @pipes — номера воронок JSON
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

export function computeDay(
  db,
  {
    ownerId,
    pipelineIds,
    allPipelines = true,
    now = Date.now(),
    drill = '',
    vis = null,
    lang = 'ru',
    period = 'day',
    anchor = '',
    to = '',
  },
) {
  const dealScope = dealSqlFor(vis, 'd'),
    taskScope = taskSqlFor(vis, 't'),
    contactScope = entitySqlFor(vis, 'contact', 'c'),
    companyScope = entitySqlFor(vis, 'company', 'co'),
    // главный контакт и компания сделки задачи — колонки «Имя» и подсказка у названия сделки
    dealContactScope = entitySqlFor(vis, 'contact', 'dc'),
    dealCompanyScope = entitySqlFor(vis, 'company', 'dco'),
    history = historySqlFor(vis),
    leads = leadSqlFor(vis, 'i');
  const pIn = pipelineIds.map(() => '?').join(',');
  const dayStart = (() => {
    const d = new Date(now + MSK);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - MSK;
  })();
  const span = periodBounds(now, period, anchor, to);
  const owner = db.prepare('SELECT id,name FROM users WHERE id=?').get(ownerId);
  const view = {
    ...dealScope.params,
    ...taskScope.params,
    ...contactScope.params,
    ...companyScope.params,
    ...dealContactScope.params,
    ...dealCompanyScope.params,
    pipes: JSON.stringify(pipelineIds),
  };
  // телефон для трубки на телефоне — контакта задачи или главного контакта сделки, как в списке задач
  // (server/task-query.js); без see.contact_details present.js его стирает
  // номер сделки — только у живой видимой сделки (d из соединения); у сделки в корзине или невидимой — пусто, у всех.
  // Номера контакта и компании — тоже из соединений с видимостью: у невидимых — пусто, как и название
  const taskSql = `SELECT t.id,t.title,t.task_type,t.due_at,t.all_day,t.important,t.owner_id,t.duration_minutes,t.completed_at,d.id deal_id,
      (SELECT MIN(x.due_at) FROM tasks x WHERE x.deal_id=d.id AND x.id<>t.id AND x.deleted_at IS NULL AND x.completed_at IS NULL) deal_next_due,c.id contact_id,co.id company_id,
      d.name deal_name,c.name contact_name,co.name company_name,dc.name deal_contact_name,dco.name deal_company_name,
      COALESCE(NULLIF(c.phone,''),NULLIF(dc.phone,'')) contact_phone
    FROM tasks t LEFT JOIN deals d ON d.id=t.deal_id AND d.deleted_at IS NULL AND ${dealScope.sql}
      LEFT JOIN contacts c ON c.id=t.contact_id AND c.deleted_at IS NULL AND ${contactScope.sql}
      LEFT JOIN companies co ON co.id=t.company_id AND co.deleted_at IS NULL AND ${companyScope.sql}
      LEFT JOIN contacts dc ON dc.id=d.contact_id AND dc.deleted_at IS NULL AND ${dealContactScope.sql}
      LEFT JOIN companies dco ON dco.id=d.company_id AND dco.deleted_at IS NULL AND ${dealCompanyScope.sql}
    WHERE t.owner_id=? AND t.deleted_at IS NULL AND t.completed_at IS NULL AND t.due_at IS NOT NULL AND ${taskScope.sql}
      AND ${LIVE_LINKS} AND ${pipeTasks(allPipelines)}`;
  const overdue = db
    .prepare(`${taskSql} AND julianday(t.due_at) < julianday(?) ORDER BY julianday(t.due_at) DESC`)
    .all(view, ownerId, iso(now));
  // прошедший период (вчера, день из календаря): «План» — все задачи со сроком в периоде,
  // выполненные и нет; иначе «На сегодня / неделю / месяц» — открытые задачи периода, ещё не просроченные
  const past = span.end <= dayStart;
  const today = past
    ? db
        .prepare(
          `${taskSql.replace('AND t.completed_at IS NULL ', '')} AND julianday(t.due_at) >= julianday(?) AND julianday(t.due_at) < julianday(?) ORDER BY t.completed_at IS NOT NULL,julianday(t.due_at),t.all_day`,
        )
        .all(view, ownerId, iso(span.start), iso(span.end))
    : db
        .prepare(
          `${taskSql} AND julianday(t.due_at) >= julianday(?) AND julianday(t.due_at) < julianday(?) ORDER BY t.important DESC,julianday(t.due_at),t.all_day`,
        )
        .all(view, ownerId, iso(Math.max(now, span.start)), iso(span.end));
  // важные — отдельный блок: все открытые важные задачи, со сроком и без, ближайшие сверху
  const important = db
    .prepare(
      taskSql.replace('AND t.due_at IS NOT NULL ', '') +
        ' AND t.important=1 ORDER BY t.due_at IS NULL,julianday(t.due_at)',
    )
    .all(view, ownerId);
  // следующий период: завтра, следующая неделя или месяц
  // у прошедшего периода «Завтра» нет
  const next = past
    ? []
    : db
        .prepare(
          `${taskSql} AND julianday(t.due_at) >= julianday(?) AND julianday(t.due_at) < julianday(?) ORDER BY julianday(t.due_at),t.all_day`,
        )
        .all(view, ownerId, iso(span.end), iso(span.nextEnd));
  // выполнено за период — задачи, закрытые в периоде, срок любой; те же условия, что у списка «Сделано»
  // (без задач на записях из корзины): цифра в итоге, «Сделано» и столбики «По дням» сходятся
  const doneSql = `SELECT COUNT(*) n FROM tasks t WHERE t.owner_id=? AND t.deleted_at IS NULL AND t.completed_at>=? AND t.completed_at<? AND ${taskScope.sql} AND ${LIVE_LINKS} AND ${pipeTasks(allPipelines)}`;
  const doneCount = (from, to) =>
    db.prepare(doneSql).get(ownerId, iso(from), iso(to), { ...taskScope.params, pipes: view.pipes }).n;
  const done = doneCount(span.start, span.end);
  // «Сделано»: выполненные за период задачи списком, последние сверху
  const doneTasks = db
    .prepare(
      `${taskSql.replace('AND t.completed_at IS NULL AND t.due_at IS NOT NULL ', '')} AND t.completed_at>=? AND t.completed_at<? ORDER BY t.completed_at DESC,t.id DESC`,
    )
    .all(view, ownerId, iso(span.start), iso(span.end));
  const planTasks = db
    .prepare(
      `SELECT t.id,t.title,t.task_type,t.due_at,t.all_day,t.duration_minutes,t.important,t.completed_at,d.id deal_id,d.name deal_name
      FROM tasks t LEFT JOIN deals d ON d.id=t.deal_id AND d.deleted_at IS NULL AND ${dealScope.sql}
      WHERE t.owner_id=? AND t.deleted_at IS NULL AND t.due_at IS NOT NULL AND julianday(t.due_at) >= julianday(?)
        AND julianday(t.due_at) < julianday(?) AND ${taskScope.sql} AND ${LIVE_LINKS} AND ${pipeTasks(allPipelines)}
        ORDER BY julianday(t.due_at)`,
    )
    .all({ ...dealScope.params, ...taskScope.params, pipes: view.pipes }, ownerId, iso(span.start), iso(span.end));
  // действий в сделках за период — записи истории его руками (как «Журнал действий», без новых правил касаний)
  const actionsIn = (from, to) =>
    db
      .prepare(
        `SELECT COUNT(*) n FROM activity WHERE user_id=? AND created_at>=? AND created_at<? AND ${pipeActs(allPipelines)}`,
      )
      .get({ pipes: view.pipes }, ownerId, sqlTime(from), sqlTime(to)).n;
  // сравнение для дня: выполнено вчера к этому же часу
  const sameTimeYesterday =
    span.period === 'day' && now >= span.start && now < span.end ? doneCount(span.start - DAY, now - DAY) : null;
  // свои открытые сделки без открытой задачи: дольше всех без движения — сверху. Правила отчётов
  // (server/report-rules.js): контакты базы до первого касания ещё не начаты и сюда не идут; в исходящей воронке
  // после холодного сообщения задачу не ставят — там сделка попадает сюда, когда без движения дольше порога брошенных
  const stages = db
    .prepare(`SELECT id,pipeline_id,name,kind,sort_order FROM stages WHERE pipeline_id IN (${pIn})`)
    .all(...pipelineIds);
  const roles = rolesFor(db, pipelineIds, stages),
    outbound = outboundPipelines(pipelineIds, stages, roles),
    base = baseStages(stages, roles, outbound);
  const outStages = stages.filter(st => outbound.has(st.pipeline_id) && !base.has(st.id)).map(st => st.id);
  const abandonDays = readSettings(db).abandon_days;
  const noTask = db
    .prepare(
      `SELECT d.id,d.name,d.price,d.created_at,d.updated_at,s.name stage,dc.name contact_name FROM deals d JOIN stages s ON s.id=d.stage_id
        LEFT JOIN contacts dc ON dc.id=d.contact_id AND dc.deleted_at IS NULL AND ${dealContactScope.sql}
      WHERE d.deleted_at IS NULL AND d.owner_id=@owner AND s.kind='active' AND s.pipeline_id IN (${pIn}) AND ${history.sql}
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL)
        AND d.stage_id NOT IN (SELECT value FROM json_each(@base))
        AND (d.stage_id NOT IN (SELECT value FROM json_each(@outbound)) OR julianday(@now)-julianday(d.updated_at)>@abandon)
      ORDER BY julianday(d.updated_at),d.id`,
    )
    .all(
      {
        ...dealContactScope.params,
        owner: ownerId,
        base: JSON.stringify([...base]),
        outbound: JSON.stringify(outStages),
        now: iso(now),
        abandon: abandonDays,
      },
      ...pipelineIds,
    );
  const requests = db
    .prepare(
      `SELECT i.id,i.title,i.contact_name,i.company_name,i.source,i.created_at,i.pipeline_id,p.name pipeline FROM inbox_leads i
      JOIN pipelines p ON p.id=i.pipeline_id WHERE i.status='pending' AND i.pipeline_id IN (${pIn}) AND ${leads.sql}
      ORDER BY julianday(i.created_at) DESC,i.id DESC`,
    )
    .all(leads.params, ...pipelineIds);
  // в моих сделках — не моими руками и не служебными учётками (загрузчики, переезд; «Изменилось»
  // всегда 0 и за месяц): сегодня — за последние сутки, у другого дня и периода — за сам период
  const service = [...serviceUsers(db, readSettings(db))];
  const changesFrom = span.period === 'day' && !past && span.start <= now ? now - DAY : span.start,
    changesTo = Math.min(span.end, now + 1000);
  const changes = db
    .prepare(
      `SELECT a.id,a.deal_id,a.event,a.created_at,d.name deal_name,u.name author FROM activity a
      JOIN deals d ON d.id=a.deal_id AND d.deleted_at IS NULL JOIN stages s ON s.id=d.stage_id
      LEFT JOIN users u ON u.id=a.user_id
      WHERE d.owner_id=? AND s.pipeline_id IN (${pIn}) AND ${history.sql}
        AND (a.user_id IS NULL OR (a.user_id<>? AND a.user_id NOT IN (SELECT value FROM json_each(?))))
        AND julianday(a.created_at) >= julianday(?) AND julianday(a.created_at) < julianday(?)
      ORDER BY julianday(a.created_at) DESC,a.id DESC`,
    )
    .all(ownerId, ...pipelineIds, ownerId, JSON.stringify(service), iso(changesFrom), iso(changesTo));

  // слепок дня («руководитель может тыкнуть в любой день и посмотреть, чем занимался сотрудник»):
  // его действия за день списком и работа по часам — первое и последнее действие, действия в каждом часе (Москва).
  // Только у одного дня: у недели и месяца это журнал действий. Счёт по часам — как «действий в сделках» и «Команда»
  // (все записи истории его руками); список — записи по видимым сделкам с правом see.notes
  const workTo = Math.min(span.end, now + 1000);
  const ownActions =
    span.period === 'day'
      ? db
          .prepare(
            `SELECT a.id,a.deal_id,a.event,a.created_at,d.name deal_name FROM activity a
            JOIN deals d ON d.id=a.deal_id AND d.deleted_at IS NULL AND ${dealScope.sql}
            WHERE a.user_id=? AND ${history.sql} AND a.created_at>=? AND a.created_at<? AND ${pipeActs(allPipelines, 'a')}
            ORDER BY a.created_at DESC,a.id DESC`,
          )
          .all({ ...dealScope.params, pipes: view.pipes }, ownerId, sqlTime(span.start), sqlTime(workTo))
      : [];
  let work = null;
  if (span.period === 'day') {
    const hours = Array.from({ length: 24 }, () => 0);
    for (const row of db
      .prepare(
        `SELECT CAST(strftime('%H', created_at, '+3 hours') AS INTEGER) h,COUNT(*) n FROM activity
        WHERE user_id=? AND created_at>=? AND created_at<? AND ${pipeActs(allPipelines)} GROUP BY h`,
      )
      .all({ pipes: view.pipes }, ownerId, sqlTime(span.start), sqlTime(workTo)))
      hours[row.h] = row.n;
    const edge = db
      .prepare(
        `SELECT MIN(created_at) first,MAX(created_at) last FROM activity WHERE user_id=? AND created_at>=? AND created_at<?
          AND ${pipeActs(allPipelines)}`,
      )
      .get({ pipes: view.pipes }, ownerId, sqlTime(span.start), sqlTime(workTo));
    const at = value => (value ? value.replace(' ', 'T') + 'Z' : null);
    work = { first: at(edge.first), last: at(edge.last), hours };
  }

  if (drill) {
    const [kind, , what] = String(drill).split('.');
    if (kind !== 'day') return { drill: null };
    const dealIds = list => [...new Set(list.map(t => t.deal_id).filter(Boolean))];
    const sets = {
      overdue: ['сделки с просроченными задачами', dealIds(overdue)],
      today: ['сделки с задачами на сегодня', dealIds(today)],
      no_task: ['открытые сделки без задач', noTask.map(d => d.id)],
      changes: ['сделки, где за сутки что-то изменилось', [...new Set(changes.map(c => c.deal_id))]],
    };
    if (!sets[what]) return { drill: null };
    const [title, ids] = sets[what];
    const deals = ids.length
      ? db
          .prepare(
            `SELECT d.id,d.name,d.price,d.created_at,s.name stage,u.name owner FROM deals d JOIN stages s ON s.id=d.stage_id
            LEFT JOIN users u ON u.id=d.owner_id WHERE d.id IN (${ids.map(() => '?').join(',')}) AND d.deleted_at IS NULL`,
          )
          .all(...ids)
      : [];
    const order = new Map(ids.map((id, i) => [id, i]));
    return {
      drill: {
        key: drill,
        title: `${owner?.name || '—'} · ${translate(lang, title)}`,
        deals: deals
          .map(d => ({ ...d, price: Number(d.price) || 0, owner: d.owner || '—' }))
          .sort((a, b) => order.get(a.id) - order.get(b.id)),
      },
    };
  }

  const LIMIT = 50;
  // показываются только первые LIMIT строк — их и проводим через present
  const shown = (kind, rows) => presentAllWith(vis, kind, rows.slice(0, LIMIT));
  // давность просроченного: сегодня (срок уже прошёл), вчера, за неделю (7 дней), давно.
  // просроченное сегодня стояло под «Вчера» — теперь своя группа
  const ageOf = t => {
    const due = Date.parse(t.due_at);
    return due >= dayStart
      ? 'today'
      : due >= dayStart - DAY
        ? 'yesterday'
        : due >= dayStart - 7 * DAY
          ? 'week'
          : 'older';
  };
  const buckets = { today: 0, yesterday: 0, week: 0, older: 0 };
  for (const t of overdue) buckets[ageOf(t)]++;
  // часы дня (день) или дни периода (неделя, месяц)
  let timeline;
  if (span.period === 'day')
    timeline = {
      kind: 'hours',
      items: presentAllWith(vis, 'task', planTasks.filter(t => !t.all_day).slice(0, 60)).map(t => ({
        ...t,
        done: !!t.completed_at,
      })),
      untimed: planTasks.filter(t => t.all_day && !t.completed_at).length,
    };
  else {
    const days = [];
    for (let at = span.start; at < span.end; at += DAY)
      days.push({ day: iso(at + MSK).slice(0, 10), done: 0, open: 0 });
    // выполнено — по дню выполнения, срок любой: сумма столбиков сходится с «выполнено» в итоге; не выполнено —
    // по дню срока, сумма — «осталось»
    const dayOf = at => Math.floor((Date.parse(at) - span.start) / DAY);
    for (const t of doneTasks) if (days[dayOf(t.completed_at)]) days[dayOf(t.completed_at)].done++;
    for (const t of planTasks) if (!t.completed_at && days[dayOf(t.due_at)]) days[dayOf(t.due_at)].open++;
    timeline = { kind: 'days', days };
  }
  return {
    owner,
    day: new Date(dayStart + MSK).toISOString().slice(0, 10),
    period: {
      kind: span.period,
      from: iso(span.start + MSK).slice(0, 10),
      to: iso(span.end - DAY + MSK).slice(0, 10),
      past,
    },
    summary: {
      done,
      // осталось (у прошедшего — не выполнено): невыполненные задачи со сроком в периоде, и просроченные в нём тоже —
      // как в «По дням» («осталось 2» при 20 открытых задачах недели)
      left: planTasks.filter(t => !t.completed_at).length,
      actions: actionsIn(span.start, Math.min(span.end, now + 1000)),
      yesterday: sameTimeYesterday,
    },
    important: { total: important.length, items: shown('task', important) },
    overdue: {
      total: overdue.length,
      buckets,
      items: shown('task', overdue).map(t => ({ ...t, age: ageOf(t) })),
      // все номера — для «Перенести все на сегодня» (пакетная правка берёт до 1000)
      ids: overdue.slice(0, 1000).map(t => t.id),
    },
    today: { total: today.length, items: shown('task', today) },
    done: { total: doneTasks.length, items: shown('task', doneTasks) },
    next: { total: next.length, items: shown('task', next) },
    timeline,
    // до 500 строк: щелчок по часу в «Работе по часам» показывает действия этого часа из этого списка
    actions: { total: ownActions.length, items: presentAllWith(vis, 'activity', ownActions.slice(0, 500)) },
    work,
    // имя контакта без имени — его телефон: present.js прячет его, как в списках сделок
    no_task: { total: noTask.length, items: shown('deal', noTask) },
    requests: { total: requests.length, items: shown('lead', requests) },
    changes: {
      // сутки (сегодня) или период — для подписи на экране
      span: changesFrom === span.start ? 'period' : 'day',
      total: changes.length,
      deals: new Set(changes.map(c => c.deal_id)).size,
      items: shown('activity', changes),
    },
  };
}

// «Команда»: по каждому сотруднику — последнее действие, действия по часам
// сегодня, задачи дня (сделано из запланированных), просрочено, на сегодня, сделки без задач. Сводные запросы
// с GROUP BY по исполнителю, а не «Мой день» на каждого: на 50 сотрудниках это десятки запросов вместо сотен.
// userIds — те, кого смотрящий видит (mayViewPerson считает основной поток); видимость задач и сделок — vis
// Период — как у «Моего дня» («на вкладке Команда тоже нужны фильтры по периоду»): выполнено,
// план и действия по часам — за период; просрочено и без задач — на «сейчас»
export function computeTeam(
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
  // Закрытые сделки и этапы базы сразу исключаем из поиска. У входящих воронок достаточно
  // индекса этапа с ответственным: время изменения нужно только для порога исходящей воронки.
  const active = stages.filter(st => st.kind === 'active' && !base.has(st.id));
  const outStages = active.filter(st => outbound.has(st.pipeline_id)).map(st => st.id);
  const idle = outStages.length
    ? 'AND (d.stage_id NOT IN (SELECT value FROM json_each(@outbound)) OR julianday(@now)-julianday(d.updated_at)>@abandon)'
    : '';
  const noTask = active.length
    ? byOwner(
        `SELECT d.owner_id,COUNT(*) n FROM deals d INDEXED BY idx_deals_stage_live
        WHERE d.stage_id IN (SELECT value FROM json_each(@stages)) AND d.deleted_at IS NULL
          AND d.owner_id IN (SELECT value FROM json_each(@users)) AND ${history.sql} ${idle}
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL)
        GROUP BY d.owner_id`,
        {
          ...history.params,
          users,
          stages: JSON.stringify(active.map(st => st.id)),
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
