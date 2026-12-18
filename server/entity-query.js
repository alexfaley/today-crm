// today CRM: выборка контактов и компаний — один двигатель для списка «Контакты и компании» (/api/entity-list),
// выбора записи (/api/contacts, /api/companies) и API v4 (/api/v4/contacts, /api/v4/companies в server/api-v4.js).
//
// Параметры запроса (все необязательные):
//   q             поиск по индексу: имя, телефон в любом написании, почта, должность, сайт, адрес, теги, свои поля;
//                 контакт находится и по названию своей компании
//   ids           номера через запятую
//   owner         ответственный: номер или «unassigned»; owners — несколько через запятую
//   tag           один тег; tags — несколько через запятую (любой из них)
//   created_from, created_to  дни ГГГГ-ММ-ДД (как в фильтре списка); created_range — «от~до» в UTC
//   preset        no_tasks | overdue | no_deals
//   deleted=1     записи в корзине вместо живых
import { searchIndex, value } from './core.js';
import { dealScopeSql, entityListSql, taskScopeSql } from './access/policy.js';
import { searchMatch, searchParams, searchQuery } from './search-index.js';
import { searchNameSql, searchNothing, searchTerms, searchTypes } from './access/present.js';

export const ENTITY_TABLES = { contact: ['contacts', 'c'], company: ['companies', 'co'] };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const list = raw =>
  [
    ...new Set(
      String(raw ?? '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean),
    ),
  ].slice(0, 200);
const ints = raw =>
  list(raw)
    .filter(v => /^\d+$/.test(v))
    .map(Number);

// kind: contact | company → { where, params } или { error }; where ссылается на c (контакт) или co (компания)
export function entityQuery(kind, req) {
  const q = req.query;
  const [, a] = ENTITY_TABLES[kind];
  const me = req.user.id;
  const p = { me };
  const where = [q.deleted === '1' ? `${a}.deleted_at IS NOT NULL` : `${a}.deleted_at IS NULL`];
  // видимые записи: «База» — все, иначе свои и связанные с видимой сделкой (entityListSql)
  const visible = entityListSql(req, kind, a);
  Object.assign(p, visible.params);
  where.push(visible.sql);
  const ids = ints(q.ids);
  if (ids.length) {
    p.ids = JSON.stringify(ids);
    where.push(`${a}.id IN (SELECT value FROM json_each(@ids))`);
  }
  const owner = String(q.owner ?? '');
  if (owner === 'unassigned') where.push(`${a}.owner_id IS NULL`);
  else if (owner) {
    if (!/^\d+$/.test(owner)) return { error: 'Проверьте ответственного' };
    p.owner = Number(owner);
    where.push(`${a}.owner_id=@owner`);
  }
  if (list(q.owners).length) {
    p.owners = JSON.stringify(ints(q.owners));
    where.push(`${a}.owner_id IN (SELECT value FROM json_each(@owners))`);
  }
  const tags = [...list(q.tags), ...(q.tag ? [value(q.tag, 120)] : [])];
  if (tags.length) {
    p.tags = JSON.stringify(tags);
    where.push(`EXISTS (SELECT 1 FROM json_each(@tags) t WHERE has_entity_tag(${a}.tags, t.value))`);
  }
  const from = String(q.created_from || ''),
    to = String(q.created_to || '');
  if ((from && !DAY.test(from)) || (to && !DAY.test(to)) || (from && to && from > to))
    return { error: 'Проверьте даты' };
  if (from) {
    p.createdFrom = from;
    where.push(`date(${a}.created_at)>=@createdFrom`);
  }
  if (to) {
    p.createdTo = to;
    where.push(`date(${a}.created_at)<=@createdTo`);
  }
  const [rf, rt] = String(q.created_range || '').split('~');
  if (ISO.test(rf || '')) {
    p.rangeFrom = rf;
    where.push(`julianday(${a}.created_at)>=julianday(@rangeFrom)`);
  }
  if (ISO.test(rt || '')) {
    p.rangeTo = rt;
    where.push(`julianday(${a}.created_at)<=julianday(@rangeTo)`);
  }
  const preset = String(q.preset || '');
  if (!['', 'no_tasks', 'overdue', 'no_deals'].includes(preset)) return { error: 'Проверьте фильтр' };
  if (preset) {
    // сделки и задачи в условиях фильтра — только видимые: чужие не выдают, что у записи они есть
    const deal = dealScopeSql(req, 'd'),
      task = taskScopeSql(req, 't');
    Object.assign(p, deal.params, task.params);
    const visibleDeal = ` AND ${deal.sql}`;
    const visibleTask = ` AND ${task.sql}`;
    const due = preset === 'overdue' ? " AND t.due_at IS NOT NULL AND julianday(t.due_at)<julianday('now')" : '';
    const openTask = `t.deleted_at IS NULL AND t.completed_at IS NULL${visibleTask}${due}`;
    const dealOf =
      kind === 'contact'
        ? '(d.contact_id=c.id OR EXISTS(SELECT 1 FROM deal_contacts dc WHERE dc.deal_id=d.id AND dc.contact_id=c.id))'
        : 'd.company_id=co.id';
    const hasDeal = `EXISTS(SELECT 1 FROM deals d WHERE d.deleted_at IS NULL${visibleDeal} AND ${dealOf})`;
    const hasTask = `(EXISTS(SELECT 1 FROM tasks t WHERE t.${kind}_id=${a}.id AND ${openTask}) OR EXISTS(SELECT 1 FROM deals d JOIN tasks t ON t.deal_id=d.id WHERE d.deleted_at IS NULL${visibleDeal} AND ${dealOf} AND ${openTask}))`;
    where.push(preset === 'no_deals' ? `NOT ${hasDeal}` : preset === 'no_tasks' ? `NOT ${hasTask}` : hasTask);
  }
  // без see.contact_details слова с цифрами и почты из запроса выброшены (present.js);
  // запрос только из них — пусто
  const asked = value(q.q, 120).trim(),
    text = searchTerms(req, asked);
  // @q пустой: им сортируют списки выбора (starts_search в routes/contacts.js)
  if (searchNothing(asked, text)) {
    where.push('0');
    p.q = '';
  } else if (text) {
    searchIndex.refresh();
    // строки указателя записи (searchTypes, без примечаний): телефоны, почты и мессенджеры — только с правом их
    // видеть. Опечатки — по тем же строкам и названиям компаний (контакт ищется и по названию своей компании)
    const own = searchTypes(req, kind, { texts: false });
    const typoTypes = kind === 'contact' ? [...own, ...searchTypes(req, 'company', { texts: false })] : own;
    const sq = searchIndex.withTypos(searchQuery(text), typoTypes);
    Object.assign(p, { q: text, ...searchParams(sq), sqj: JSON.stringify(sq.words) });
    // название компании контакта ищет только среди видимых компаний
    const companies = entityListSql(req, 'company', 'sco');
    Object.assign(p, companies.params);
    const coCond = ` AND ${companies.sql}`;
    where.push(
      kind === 'contact'
        ? `(${searchMatch(own, 'c.id', sq)} OR c.company_id IN (SELECT sco.id FROM companies sco WHERE sco.deleted_at IS NULL ${coCond} AND words_match(${searchNameSql(req, 'sco.name')},@sqj)))`
        : searchMatch(own, 'co.id', sq),
    );
  }
  return { where: where.join(' AND '), params: p };
}
