// today CRM: правило фильтра доски сделок в браузере (было в DealFilter.jsx). Сейчас фильтр считает сервер
// (server/deal-query.js), а это правило — эталон для теста равенства tests/deal-query.test.js.
// today CRM: дата создания или изменения, несколько менеджеров и тегов, свои поля сделки (Солдат, ОКВЭД…)
import { customValuesOf } from './json.js';
export const emptyDealFilter = {
  preset: '',
  name: '',
  owner: '',
  source: '',
  tag: '',
  stageIds: [],
  pipelineIds: [],
  priceFrom: '',
  priceTo: '',
  createdFrom: '',
  createdTo: '',
  dateField: 'created',
  owners: [],
  tags: [],
  fields: {},
  sources: [],
  tasks: '',
  createdBy: [],
  updatedBy: [],
  // «Из отчёта»: сделки за цифрой отчёта и подпись плашки; null — отбора нет
  ids: null,
  idsLabel: '',
};
export const filterFieldNames = ['роль лпр', 'солдат', 'осн. оквэд', 'контакт в солдате'];
const parseCustom = customValuesOf;
const dealDay = (deal, field) => {
  const raw = String((field === 'updated' ? deal.updated_at : deal.created_at) || '');
  if (!raw) return '';
  const d = new Date(/[TZ]/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z');
  return Number.isFinite(d.getTime())
    ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    : raw.slice(0, 10);
};

export function matchDealFilter(deal, rawFilter, tasks, currentUserId, now = Date.now()) {
  const filter = { ...emptyDealFilter, ...rawFilter };
  const text = value => String(value || '').toLocaleLowerCase('ru-RU');
  if (Array.isArray(filter.ids) && !filter.ids.map(String).includes(String(deal.id))) return false;
  if (filter.owners.length && !filter.owners.map(String).includes(String(deal.owner_id))) return false;
  if (filter.tags.length) {
    const own = String(deal.tags || '')
      .split(',')
      .map(x => x.trim().toLocaleLowerCase('ru-RU'));
    if (!filter.tags.some(tag => own.includes(String(tag).toLocaleLowerCase('ru-RU')))) return false;
  }
  // свои поля: строка — «содержит», список — значение из списка (поля-списки вроде «Роль ЛПР»)
  const fieldQueries = Object.entries(filter.fields || {}).filter(([, q]) =>
    Array.isArray(q) ? q.length : String(q || '').trim(),
  );
  if (fieldQueries.length) {
    const values = parseCustom(deal);
    for (const [id, q] of fieldQueries) {
      if (Array.isArray(q)) {
        if (!q.includes(String(values[id] ?? ''))) return false;
      } else if (!text(values[id]).includes(text(q).trim())) return false;
    }
  }
  if (filter.sources?.length && !filter.sources.includes(String(deal.source || '').trim())) return false;
  if (filter.createdBy?.length && !filter.createdBy.includes(String(deal.created_by || 0))) return false;
  if (filter.updatedBy?.length && !filter.updatedBy.includes(String(deal.updated_by || 0))) return false;
  const includes = (value, query) => {
    if (!query) return true;
    return text(value).includes(text(query).trim());
  };
  if (!includes(deal.name, filter.name) || !includes(deal.source, filter.source) || !includes(deal.tags, filter.tag))
    return false;
  if (filter.stageIds?.length && !filter.stageIds.includes(Number(deal.stage_id))) return false;
  if (filter.owner && `${deal.owner_id}` !== `${filter.owner}`) return false;
  if (filter.pipelineIds?.length && !filter.pipelineIds.includes(Number(deal.pipeline_id))) return false;
  if (filter.priceFrom !== '' && Number(deal.price) < Number(filter.priceFrom)) return false;
  if (filter.priceTo !== '' && Number(deal.price) > Number(filter.priceTo)) return false;
  const day = dealDay(deal, filter.dateField);
  if ((filter.createdFrom && day < filter.createdFrom) || (filter.createdTo && day > filter.createdTo)) return false;
  if (
    (filter.preset === 'open' && deal.kind !== 'active') ||
    (filter.preset === 'mine' && (deal.kind !== 'active' || Number(deal.owner_id) !== Number(currentUserId))) ||
    (filter.preset === 'won' && deal.kind !== 'won') ||
    (filter.preset === 'lost' && deal.kind !== 'lost')
  )
    return false;
  if (filter.tasks) {
    const openCount =
      deal.open_tasks_count ??
      tasks.filter(task => Number(task.deal_id) === Number(deal.id) && !task.completed_at).length;
    const overdueCount =
      deal.overdue_tasks_count ??
      tasks.filter(
        task =>
          Number(task.deal_id) === Number(deal.id) &&
          !task.completed_at &&
          task.due_at &&
          new Date(task.due_at).getTime() < now,
      ).length;
    if (
      (filter.tasks === 'none' && openCount > 0) ||
      (filter.tasks === 'open' && openCount === 0) ||
      (filter.tasks === 'overdue' && overdueCount === 0)
    )
      return false;
  }
  if (['noTasks', 'overdue'].includes(filter.preset)) {
    const ownTasks = () => tasks.filter(task => Number(task.deal_id) === Number(deal.id) && !task.completed_at);
    const openCount = deal.open_tasks_count ?? ownTasks().length;
    const overdueCount =
      deal.overdue_tasks_count ??
      ownTasks().filter(task => task.due_at && new Date(task.due_at).getTime() < now).length;
    if (filter.preset === 'noTasks' && openCount > 0) return false;
    if (filter.preset === 'overdue' && overdueCount === 0) return false;
  }
  return true;
}
