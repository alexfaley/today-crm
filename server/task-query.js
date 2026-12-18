// today CRM: выборка задач — вкладка, фильтр и поиск считает сервер; правило проверяет
// tests/task-query.test.js. Один двигатель для экрана задач и API v4 (/api/v4/tasks, server/api-v4.js).
//
// Параметры запроса (все необязательные):
//   state     open | overdue | today | done | all | deleted (по умолчанию open)
//   today     интервал «сегодня» по часам пользователя: «2026-11-23T21:00:00.000Z~2026-11-24T20:59:59.999Z»
//   due       интервалы срока через «;» — «Сегодня», «Эта неделя», свои даты; браузер переводит их в UTC сам
//   owners, authors, types, pipelines — списки через запятую; owner, type, pipeline, stage — по одному
//   important=1, preset=mine|overdue, q — поиск по задаче, сделке, контакту, компании, ответственному
//   window    видимый период календаря «от~до» (UTC)
//   ids, deal_ids, contact_ids, company_ids — номера через запятую; entity=deal|contact|company — задачи этих записей
//   created_range, completed_range — «от~до» в UTC по дате постановки и выполнения
import { db, searchIndex, value } from './core.js';
import { dealScopeSql, entityScopeSql, taskListSql } from './access/policy.js';
import { searchHits, searchParams, searchQuery } from './search-index.js';
import { searchNameSql, searchNothing, searchTerms, searchTypes } from './access/present.js';
import { checklistCountsSql } from './task-checklist.js';

const STATES = ['open', 'overdue', 'today', 'done', 'all', 'deleted'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const iso = v => (ISO.test(String(v || '')) ? String(v) : '');
const list = raw =>
  [
    ...new Set(
      String(raw ?? '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean),
    ),
  ].slice(0, 200);
const ints = raw => list(raw).filter(v => /^\d+$/.test(v));
const range = raw => {
  const [from, to] = String(raw || '').split('~');
  return iso(from) || iso(to) ? [iso(from), iso(to)] : null;
};
const ranges = raw =>
  String(raw || '')
    .split(';')
    .map(range)
    .filter(Boolean)
    .slice(0, 20);

export function taskQuery(req) {
  const q = req.query;
  const state = STATES.includes(q.state) ? q.state : 'open';
  const me = req.user.id;
  const p = { me, now: new Date().toISOString() };
  // видимость задач — политика; сделка задачи в ответе — только видимая (dv): своя задача на невидимой сделке
  // идёт без номера, названия, этапа и воронки. Сделка в корзине скрывает свои задачи, как раньше (d)
  const scope = taskListSql(req, 't');
  Object.assign(p, scope.params);
  const where = [
    state === 'deleted' ? 't.deleted_at IS NOT NULL' : 't.deleted_at IS NULL',
    scope.sql,
    '(t.deal_id IS NULL OR d.deleted_at IS NULL)',
    // контакт и компания в корзине (или стёрты) скрывают задачу, как раньше; видимость контакта и компании строкой
    // не отбирает (задача, назначенная мне, видна и при чужом контакте), она влияет только на имя и номер в ответе
    '(t.contact_id IS NULL OR (cx.id IS NOT NULL AND cx.deleted_at IS NULL))',
    '(t.company_id IS NULL OR (cox.id IS NOT NULL AND cox.deleted_at IS NULL))',
  ];
  const overdue = 't.completed_at IS NULL AND t.due_at IS NOT NULL AND julianday(t.due_at) < julianday(@now)';
  if (state === 'done') where.push('t.completed_at IS NOT NULL');
  if (['open', 'overdue', 'today'].includes(state)) where.push('t.completed_at IS NULL');
  if (state === 'overdue') where.push(overdue);
  const today = range(q.today);
  if (today) {
    p.todayFrom = today[0] || '0000-01-01T00:00:00.000Z';
    p.todayTo = today[1] || '9999-12-31T23:59:59.999Z';
  }
  const dueToday = 't.due_at IS NOT NULL AND julianday(t.due_at) BETWEEN julianday(@todayFrom) AND julianday(@todayTo)';
  if (state === 'today' && today) where.push(dueToday);
  // мультивыбор: пусто — фильтра нет; «снять всё» (['∅'] или только негодные значения) — не подходит ничего
  const inList = (column, values, key, raw) => {
    if (!list(raw).length) return;
    if (!values.length) return where.push('0');
    p[key] = JSON.stringify(values);
    where.push(`${column} IN (SELECT value FROM json_each(@${key}))`);
  };
  inList('CAST(t.owner_id AS TEXT)', ints(q.owners), 'owners', q.owners);
  inList('CAST(t.created_by AS TEXT)', ints(q.authors), 'authors', q.authors);
  inList("COALESCE(NULLIF(t.task_type,''),'Связаться')", list(q.types), 'types', q.types);
  inList('CAST(s.pipeline_id AS TEXT)', ints(q.pipelines), 'pipelines', q.pipelines);
  if (/^\d+$/.test(String(q.owner || ''))) {
    p.owner = Number(q.owner);
    where.push('t.owner_id=@owner');
  }
  if (q.type) {
    p.type = value(q.type, 120);
    where.push('t.task_type=@type');
  }
  if (/^\d+$/.test(String(q.pipeline || ''))) {
    p.pipeline = Number(q.pipeline);
    where.push('s.pipeline_id=@pipeline');
  }
  if (/^\d+$/.test(String(q.stage || ''))) {
    p.stage = Number(q.stage);
    where.push('s.id=@stage');
  }
  if (q.important === '1') where.push('t.important');
  for (const [key, column] of [
    ['ids', 't.id'],
    ['deal_ids', 'dv.id'],
    ['contact_ids', 'c.id'],
    ['company_ids', 'co.id'],
  ])
    inList(column, ints(q[key]).map(Number), key, q[key]);
  const entity = { deal: 'dv.id', contact: 'c.id', company: 'co.id' }[q.entity];
  if (entity) where.push(`${entity} IS NOT NULL`);
  for (const [key, column] of [
    ['created_range', 't.created_at'],
    ['completed_range', 't.completed_at'],
  ]) {
    const r = range(q[key]);
    if (!r) continue;
    if (r[0]) {
      p[key + 'From'] = r[0];
      where.push(`julianday(${column}) >= julianday(@${key}From)`);
    }
    if (r[1]) {
      p[key + 'To'] = r[1];
      where.push(`julianday(${column}) <= julianday(@${key}To)`);
    }
  }
  const due = ranges(q.due);
  if (due.length) {
    where.push(
      `(t.due_at IS NOT NULL AND (${due
        .map((_, i) => `julianday(t.due_at) BETWEEN julianday(@dueFrom${i}) AND julianday(@dueTo${i})`)
        .join(' OR ')}))`,
    );
    due.forEach(([from, to], i) => {
      p['dueFrom' + i] = from || '0000-01-01T00:00:00.000Z';
      p['dueTo' + i] = to || '9999-12-31T23:59:59.999Z';
    });
  }
  // окно календаря: только задачи со сроком в видимом периоде
  const win = range(q.window);
  if (win) {
    p.winFrom = win[0] || '0000-01-01T00:00:00.000Z';
    p.winTo = win[1] || '9999-12-31T23:59:59.999Z';
    where.push('t.due_at IS NOT NULL AND julianday(t.due_at) BETWEEN julianday(@winFrom) AND julianday(@winTo)');
  }
  if (q.preset === 'mine') where.push('t.owner_id=@me');
  if (q.preset === 'overdue') where.push(overdue);
  // без see.contact_details слова с цифрами и почты из запроса выброшены (решение 15, present.js);
  // запрос только из них — пусто
  const asked = value(q.q, 120).trim(),
    text = searchTerms(req, asked);
  if (searchNothing(asked, text)) where.push('0');
  else if (text) {
    // поиск по задаче, сделке, контакту, компании, ответственному. Индекс (server/search-index.js)
    // быстро отбирает кандидатов, точная проверка по названию — только у них, а не у каждой задачи базы
    searchIndex.refresh();
    // опечатки — по тем же строкам задач, сделок, контактов и компаний (searchTypes 'task')
    const sq = searchIndex.withTypos(searchQuery(text), searchTypes(req, 'task'));
    Object.assign(p, { q: text, ...searchParams(sq), sqj: JSON.stringify(sq.words) });
    // совпадения каждого типа считаются один раз (а не на каждую связь задачи) и уходят в запрос готовыми списками
    // контакт и компания — по строкам, которые видит роль (searchTypes): с правом — строка данных с именем как есть
    const hits = type =>
      searchHits(type === 'task' || type === 'deal' ? [type] : searchTypes(req, type, { texts: false }), sq);
    const named = (type, table) =>
      JSON.stringify(
        db
          .prepare(
            `SELECT x.id FROM ${table} x WHERE x.id IN (${hits(type)}) AND words_match(${type === 'deal' ? 'x.name' : searchNameSql(req, 'x.name')},@sqj)`,
          )
          .pluck()
          .all(p),
      );
    Object.assign(p, {
      taskHits: JSON.stringify(db.prepare(hits('task')).pluck().all(p)),
      dealHits: named('deal', 'deals'),
      contactHits: named('contact', 'contacts'),
      companyHits: named('company', 'companies'),
      ownerHits: JSON.stringify(db.prepare('SELECT id FROM users WHERE contains_search(name,@q)').pluck().all(p)),
    });
    const isIn = (column, key) => `${column} IN (SELECT value FROM json_each(@${key}))`;
    where.push(`(
      ${isIn('t.id', 'taskHits')}
      OR ${isIn('dv.id', 'dealHits')}
      OR ${isIn('c.id', 'contactHits')}
      OR ${isIn('dc.id', 'contactHits')}
      OR ${isIn('COALESCE(co.id,dco.id,cco.id)', 'companyHits')}
      OR ${isIn('t.owner_id', 'ownerHits')}
    )`);
  }
  // контакты и компании в ответе — только видимые (entityScopeSql); контакт и компания сделки — через видимую сделку dv
  const seen = (kind, alias) => {
    const part = entityScopeSql(req, kind, alias);
    Object.assign(p, part.params);
    return part.sql;
  };
  const dealPart = dealScopeSql(req, 'dv');
  Object.assign(p, dealPart.params);
  const from = `FROM tasks t LEFT JOIN deals d ON d.id=t.deal_id
    LEFT JOIN deals dv ON dv.id=t.deal_id AND dv.deleted_at IS NULL AND ${dealPart.sql}
    LEFT JOIN contacts cx ON cx.id=t.contact_id
    LEFT JOIN companies cox ON cox.id=t.company_id
    LEFT JOIN contacts c ON c.id=t.contact_id AND c.deleted_at IS NULL AND ${seen('contact', 'c')}
    LEFT JOIN contacts dc ON dc.id=dv.contact_id AND dc.deleted_at IS NULL AND ${seen('contact', 'dc')}
    LEFT JOIN companies co ON co.id=t.company_id AND co.deleted_at IS NULL AND ${seen('company', 'co')}
    LEFT JOIN companies dco ON dco.id=dv.company_id AND dco.deleted_at IS NULL AND ${seen('company', 'dco')}
    LEFT JOIN companies cco ON cco.id=c.company_id AND cco.deleted_at IS NULL AND ${seen('company', 'cco')}
    LEFT JOIN stages s ON s.id=dv.stage_id LEFT JOIN pipelines p ON p.id=s.pipeline_id
    LEFT JOIN users u ON u.id=t.owner_id LEFT JOIN users cu ON cu.id=t.created_by LEFT JOIN users du ON du.id=t.deleted_by
    WHERE ${where.join(' AND ')}`;
  return {
    // t.* первым, а deal_id, contact_id и company_id затем переопределены видимыми: невидимая сделка, контакт или компания
    // идут без номера и названия; в объекте строки побеждает последний столбец с этим именем
    select: `SELECT t.*,dv.id deal_id,c.id contact_id,co.id company_id,dv.name deal_name,c.name contact_name,dc.name deal_contact_name,COALESCE(NULLIF(c.phone,''),NULLIF(dc.phone,'')) contact_phone,COALESCE(co.name,dco.name,cco.name) company_name,
      s.name stage_name,s.color stage_color,s.id deal_stage_id,s.pipeline_id,p.name pipeline_name,u.name owner_name,
      cu.name author_name,du.name deleted_by_name,${checklistCountsSql('t')} ${from}`,
    count: `SELECT COUNT(*) n ${from}`,
    from,
    // важные открытые на сегодня — первыми (как sortImportantFirst в браузере), дальше открытые по сроку
    order: `ORDER BY ${today ? `(t.important AND t.completed_at IS NULL AND ${dueToday}) DESC,` : ''}t.completed_at IS NOT NULL,t.due_at IS NULL,julianday(t.due_at),t.id DESC`,
    params: p,
    state,
  };
}

// счётчики четырёх вкладок одним запросом: те же фильтры и поиск, что у списка (state не учитывается)
export function taskCounts(req) {
  const query = taskQuery({ ...req, query: { ...req.query, state: 'all' } });
  const open = 't.completed_at IS NULL';
  const overdue = `${open} AND t.due_at IS NOT NULL AND julianday(t.due_at) < julianday(@now)`;
  const today =
    'todayFrom' in query.params
      ? `${open} AND t.due_at IS NOT NULL AND julianday(t.due_at) BETWEEN julianday(@todayFrom) AND julianday(@todayTo)`
      : open;
  const sum = cond => `COALESCE(SUM(${cond}),0)`;
  const row = db
    .prepare(
      `SELECT ${sum(open)} open,${sum(overdue)} overdue,${sum(today)} today,${sum('t.completed_at IS NOT NULL')} done ${query.from}`,
    )
    .get(query.params);
  return row;
}
