// today CRM: выборка сделок — фильтр доски, поиск и сортировку списка считает сервер; правило проверяет
// tests/deal-query.test.js. Один двигатель для экранов (/api/deals, доска) и API v4 (/api/v4/leads, server/api-v4.js):
// одинаковый фильтр даёт одинаковые сделки.
//
// Параметры запроса (все необязательные, кроме воронки):
//   pipeline_id  номер воронки или «all» — все воронки, кроме архивных; в API v4 — списком «1,2» или «any» (с архивными)
//   filter       фильтр доски одним JSON (как сохранённые фильтры: owners, tags, fields, sources, stageIds, preset…)
//   range        интервал дат фильтра «от~до» в UTC: браузер переводит «с 1 по 5 ноября» по своим часам
//   q            поиск: сделка и её поля, контакты, компания, примечания, письма и звонки
//   stage_id     одна колонка доски
//   sort, dir    сортировка списка: name, contact, company, stage, loss_reason, price, owner, source, tags, created,
//                updated, pipeline, field:<номер>; dir — asc | desc. Без sort — порядок доски или «свежие сверху»
//   ids          номера сделок через запятую
//   created_range, updated_range, closed_range  «от~до» в UTC по дате создания, изменения и закрытия
//   deleted=1    сделки в корзине вместо живых
import { parseJsonObject } from '../src/json.js';
import { db, int, value, searchIndex } from './core.js';
import { dealScopeSql, hiddenPipeline, taskScopeSql, visibilityOf } from './access/policy.js';
import { searchHits, searchParams, searchQuery, searchTable } from './search-index.js';
import { maskedNameSql, searchNothing, searchTerms, searchTypes } from './access/present.js';
import { mskDayEndIso, mskDayStartIso } from './msk-day.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const iso = v => (ISO.test(String(v || '')) ? String(v) : '');
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PRESETS = ['open', 'mine', 'won', 'lost', 'noTasks', 'overdue'];
const lower = v => String(v ?? '').toLocaleLowerCase('ru-RU');

// фильтр из строки JSON; что не разобрать — как пустой фильтр (браузер шлёт только свой emptyDealFilter с правками)
export function parseDealFilter(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (!raw || String(raw).length > 20000) return {};
  return parseJsonObject(String(raw));
}

const strings = (raw, max = 200) => (Array.isArray(raw) ? raw.slice(0, max).map(v => String(v ?? '')) : []);

// условия фильтра доски (как matchDealFilter) → кусок WHERE и параметры
function filterWhere(filter, req, p, where, range) {
  const f = filter;
  const inList = (column, values, key) => {
    p[key] = JSON.stringify(values);
    where.push(`${column} IN (SELECT value FROM json_each(@${key}))`);
  };
  const owners = strings(f.owners);
  if (owners.length) inList('CAST(d.owner_id AS TEXT)', owners, 'fOwners');
  // «Из отчёта»: список сделок за цифрой отчёта, «Открыть списком»
  const ids = strings(f.ids, 5000).filter(v => /^\d+$/.test(v));
  if (Array.isArray(f.ids)) inList('CAST(d.id AS TEXT)', ids, 'fIds');
  const tags = strings(f.tags);
  if (tags.length) {
    p.fTags = JSON.stringify(tags);
    where.push('EXISTS (SELECT 1 FROM json_each(@fTags) t WHERE has_entity_tag(d.tags, t.value))');
  }
  // свои поля: строка — «содержит», список — значение из списка
  let n = 0;
  if (f.fields && typeof f.fields === 'object' && !Array.isArray(f.fields))
    for (const [id, q] of Object.entries(f.fields).slice(0, 50)) {
      const cell = /^\d+$/.test(id)
        ? `COALESCE((SELECT v.value FROM custom_field_values v JOIN custom_fields cf ON cf.id=v.field_id AND cf.entity_type='deal' WHERE v.entity_id=d.id AND v.field_id=${Number(id)}),'')`
        : "''";
      const key = 'fField' + n++;
      if (Array.isArray(q)) {
        if (!q.length) continue;
        p[key] = JSON.stringify(q.slice(0, 200).map(v => (typeof v === 'string' ? v : null)));
        where.push(`${cell} IN (SELECT value FROM json_each(@${key}) WHERE value IS NOT NULL)`);
      } else {
        const text = lower(q).trim();
        if (!String(q || '').trim()) continue;
        p[key] = text;
        where.push(`instr(ru_lower(${cell}), @${key})>0`);
      }
    }
  const sources = strings(f.sources);
  if (sources.length) inList("TRIM(COALESCE(d.source,''))", sources, 'fSources');
  // «Кем создана» / «Кем изменена»: '0' — автор не указан
  const createdBy = strings(f.createdBy);
  if (createdBy.length) inList('CAST(COALESCE(NULLIF(d.created_by,0),0) AS TEXT)', createdBy, 'fCreatedBy');
  const updatedBy = strings(f.updatedBy);
  if (updatedBy.length) inList('CAST(COALESCE(NULLIF(d.updated_by,0),0) AS TEXT)', updatedBy, 'fUpdatedBy');
  for (const [key, column] of [
    ['name', 'd.name'],
    ['source', 'd.source'],
    ['tag', 'd.tags'],
  ]) {
    const text = lower(f[key]).trim();
    if (!f[key] || !text) continue;
    p['fText' + key] = text;
    where.push(`instr(ru_lower(${column}), @fText${key})>0`);
  }
  if (f.owner) {
    p.fOwner = String(f.owner);
    where.push('CAST(d.owner_id AS TEXT)=@fOwner');
  }
  if (Array.isArray(f.stageIds) && f.stageIds.length) {
    const ids = f.stageIds.filter(v => typeof v === 'number' && Number.isInteger(v));
    if (!ids.length) where.push('0');
    else inList('d.stage_id', ids, 'fStages');
  }
  // воронки (в «Все сделки» не хватало фильтра по воронкам)
  if (Array.isArray(f.pipelineIds) && f.pipelineIds.length) {
    const ids = f.pipelineIds.filter(v => typeof v === 'number' && Number.isInteger(v));
    if (!ids.length) where.push('0');
    else inList('s.pipeline_id', ids, 'fPipes');
  }
  for (const [key, op] of [
    ['priceFrom', '>='],
    ['priceTo', '<='],
  ]) {
    if (f[key] === '' || f[key] === undefined) continue;
    const num = Number(f[key]);
    if (!Number.isFinite(num)) continue;
    p['f' + key] = num;
    where.push(`COALESCE(d.price,0) ${op} @f${key}`);
  }
  // даты: интервал от браузера (по его часам); без него — дни фильтра как московские сутки (server/msk-day.js)
  const column = f.dateField === 'updated' ? 'd.updated_at' : 'd.created_at';
  let [from, to] = range || ['', ''];
  if (!range) {
    if (DAY.test(String(f.createdFrom || ''))) from = mskDayStartIso(f.createdFrom);
    if (DAY.test(String(f.createdTo || ''))) to = mskDayEndIso(f.createdTo);
  }
  if (from) {
    p.fFrom = from;
    where.push(`julianday(${column}) >= julianday(@fFrom)`);
  }
  if (to) {
    p.fTo = to;
    where.push(`julianday(${column}) <= julianday(@fTo)`);
  }
  if (f.preset === 'open') where.push("s.kind='active'");
  if (f.preset === 'mine') where.push("s.kind='active' AND d.owner_id=@me");
  if (f.preset === 'won') where.push("s.kind='won'");
  if (f.preset === 'lost') where.push("s.kind='lost'");
  // задачи — те же счётчики, что у карточки (open_tasks_count, overdue_tasks_count в dealSelect)
  const taskScope = taskScopeSql(req, 't');
  Object.assign(p, taskScope.params);
  const openTasks = `(SELECT COUNT(*) FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL AND ${taskScope.sql})`;
  const overdueTasks = `(SELECT COUNT(*) FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL AND datetime(t.due_at)<datetime('now') AND ${taskScope.sql})`;
  if (f.tasks === 'none' || f.preset === 'noTasks') where.push(`${openTasks}=0`);
  if (f.tasks === 'open') where.push(`${openTasks}>0`);
  if (f.tasks === 'overdue' || f.preset === 'overdue') where.push(`${overdueTasks}>0`);
}

// поиск строки «Поиск и фильтр»: индекс (сделка с описанием, контакты и компания со своими полями и примечаниями)
// + примечания и переписка сделки. Без see.contact_details слова с цифрами и почты из запроса выброшены
// (present.js), а телефоны, почты и мессенджеры контакта и компании не ищутся; без see.notes —
// примечания и переписка (searchTypes); номер сделки ищется всегда — контактных данных он не раскрывает
function searchWhere(raw, p, where, req) {
  const asked = value(raw, 120).trim();
  if (!asked) return;
  const text = searchTerms(req, asked);
  if (searchNothing(asked, text)) {
    p.q = asked;
    where.push('d.id IN (SELECT id FROM deals WHERE id=CAST(@q AS INTEGER) AND CAST(id AS TEXT)=@q)');
    return;
  }
  searchIndex.refresh();
  const types = ['deal', 'contact', 'company'].flatMap(kind => searchTypes(req, kind));
  const sq = searchIndex.withTypos(searchQuery(text), types);
  Object.assign(p, { q: text, ...searchParams(sq) });
  // найденные сделки — одним списком id из индекса и связей по индексам (скорость): прежние условия
  // через OR перебирали все сделки воронки с контактами и компаниями. Находки — по таблицам записей (searchTable):
  // строка данных и примечания контакта находят контакт; типа, которого роли не видно, в списке нет — ветки тоже
  const found = (table, sql) => {
    const of = types.filter(type => searchTable(type) === table);
    return of.length ? sql(searchHits(of, sq)) : null;
  };
  const branches = [
    found('deals', hits => hits),
    'SELECT id FROM deals WHERE id=CAST(@q AS INTEGER) AND CAST(id AS TEXT)=@q',
    found('contacts', hits => `SELECT hd.id FROM deals hd WHERE hd.contact_id IN (${hits})`),
    found('contacts', hits => `SELECT dc.deal_id FROM deal_contacts dc WHERE dc.contact_id IN (${hits})`),
    found('companies', hits => `SELECT hd.id FROM deals hd WHERE hd.company_id IN (${hits})`),
    found('notes', hits => `SELECT n.deal_id FROM notes n WHERE n.id IN (${hits})`),
    // переписка заявки «Входящих» без сделки (deal_id NULL) сделку не находит
    found(
      'deal_communications',
      hits => `SELECT m.deal_id FROM deal_communications m WHERE m.id IN (${hits}) AND m.deal_id IS NOT NULL`,
    ),
  ];
  where.push(`d.id IN (
    ${branches.filter(Boolean).join('\n    UNION ')}
  )`);
}

const SORT_COLUMNS = {
  name: 'd.name',
  contact: 'contact_name',
  company: 'company_name',
  stage: 'stage_name',
  loss_reason: 'd.loss_reason',
  owner: 'owner_name',
  source: 'd.source',
  tags: 'd.tags',
  pipeline: 'pipeline_name',
};

// порядок выдачи: сортировка списка (как sortDeals: пустые в конце при любом направлении), иначе — колонка доски
function orderBy(q, p, board, req) {
  const tie = 'd.updated_at DESC, d.id DESC';
  const key = String(q.sort || ''),
    dir = q.dir === 'desc' ? 'DESC' : 'ASC';
  if (key === 'price') return `ORDER BY COALESCE(d.price,0) ${dir}, ${tie}`;
  // телефон: список по порядку этапов воронки, внутри этапа — как на доске
  if (key === 'funnel') return `ORDER BY s.sort_order ASC, s.id ASC, COALESCE(d.board_position, -d.id) ASC, ${tie}`;
  if (key === 'created' || key === 'updated') {
    const col = `d.${key}_at`;
    return `ORDER BY (${col} IS NULL OR ${col}='') ASC, ${col} ${dir}, ${tie}`;
  }
  const field = /^field:(\d+)$/.exec(key);
  if (field) {
    const def = db
      .prepare("SELECT field_type FROM custom_fields WHERE id=? AND entity_type='deal'")
      .get(Number(field[1]));
    const cell = `(SELECT v.value FROM custom_field_values v WHERE v.entity_id=d.id AND v.field_id=${Number(field[1])})`;
    if (!def) return `ORDER BY ${tie}`;
    const sortValue = def.field_type === 'number' ? `COALESCE(CAST(${cell} AS REAL),0)` : `ru_sort_key(${cell})`;
    return `ORDER BY (${cell} IS NULL OR ${cell}='') ASC, ${sortValue} ${dir}, ${tie}`;
  }
  if (SORT_COLUMNS[key]) {
    // имя контакта и компании — как его видит роль: без контактных данных имя-почта и имя-телефон «скрыто» (maskedNameSql),
    // иначе место в списке выдавало бы начало скрытого имени
    const col =
      key === 'contact' || key === 'company' ? maskedNameSql(visibilityOf(req), SORT_COLUMNS[key]) : SORT_COLUMNS[key];
    return `ORDER BY (${col} IS NULL OR ${col}='') ASC, ru_sort_key(${col}) ${dir}, ${tie}`;
  }
  void p;
  return board ? `ORDER BY COALESCE(d.board_position, -d.id) ASC, ${tie}` : `ORDER BY ${tie}`;
}

// запрос → { where, params, order } или { error, status? } (status 404 — воронка не найдена или не видна). where ссылается только на d, s, p и подзапросы, поэтому
// подходит и к dealSelect (карточки), и к лёгкому FROM (числа и суммы колонок)
export function dealQuery(req, { board = false } = {}) {
  const q = req.query;
  const p = { me: req.user.id };
  const where = [q.deleted === '1' ? 'd.deleted_at IS NOT NULL' : 'd.deleted_at IS NULL'];
  const pipes = String(q.pipeline_id ?? '');
  if (pipes === 'all') where.push('p.archived_at IS NULL');
  else if (pipes !== 'any') {
    const list = pipes.split(',').map(int).filter(Boolean).slice(0, 200);
    if (!list.length) return { error: 'Укажите воронку' };
    // невидимая воронка — как несуществующая (при всех воронках прежнее поведение: чужой номер даёт пустой список)
    if (list.some(id => hiddenPipeline(req, id))) return { error: 'Воронка не найдена', status: 404 };
    if (list.length === 1) p.pipeline = list[0];
    else p.pipelines = JSON.stringify(list);
    where.push(
      list.length === 1 ? 's.pipeline_id=@pipeline' : 's.pipeline_id IN (SELECT value FROM json_each(@pipelines))',
    );
  }
  const idList = String(q.ids ?? '')
    .split(',')
    .map(int)
    .filter(Boolean)
    .slice(0, 1000);
  if (idList.length) {
    p.ids = JSON.stringify(idList);
    where.push('d.id IN (SELECT value FROM json_each(@ids))');
  }
  for (const [key, column] of [
    ['created_range', 'd.created_at'],
    ['updated_range', 'd.updated_at'],
    ['closed_range', DEAL_CLOSED_AT],
  ]) {
    const [rf, rt] = String(q[key] || '').split('~');
    if (iso(rf)) {
      p[key + 'From'] = iso(rf);
      where.push(`julianday(${column}) >= julianday(@${key}From)`);
    }
    if (iso(rt)) {
      p[key + 'To'] = iso(rt);
      where.push(`julianday(${column}) <= julianday(@${key}To)`);
    }
  }
  // охват роли (свои, отдел, назначенные воронки) — условием в тот же запрос
  const scope = dealScopeSql(req, 'd');
  Object.assign(p, scope.params);
  where.push(scope.sql);
  const owner = int(q.owner_id);
  if (owner) {
    p.ownerId = owner;
    where.push('d.owner_id=@ownerId');
  }
  const stage = int(q.stage_id);
  if (stage) {
    p.stage = stage;
    where.push('d.stage_id=@stage');
  }
  const [from, to] = String(q.range || '').split('~');
  const range = iso(from) || iso(to) ? [iso(from), iso(to)] : null;
  const filter = parseDealFilter(q.filter);
  if (filter.preset && !PRESETS.includes(filter.preset)) filter.preset = '';
  filterWhere(filter, req, p, where, range);
  searchWhere(q.q, p, where, req);
  return { where: where.join(' AND '), params: p, order: orderBy(q, p, board || q.order === 'board', req) };
}

// дата закрытия: когда сделка последний раз перешла на этап «Успешно» или «Отказ»; у открытой — NULL
export const DEAL_CLOSED_AT =
  "(CASE WHEN s.kind IN ('won','lost') THEN (SELECT h.created_at FROM deal_stage_history h WHERE h.deal_id=d.id ORDER BY h.id DESC LIMIT 1) END)";

export const DEAL_LIGHT_FROM = 'FROM deals d JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id';
