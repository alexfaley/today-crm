import { customValuesOf } from './json.js';

const ruCollator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

// столбец таблицы → поле сделки, если они называются по-разному
const COLUMN_TO_PROPERTY = {
  contact: 'contact_name',
  company: 'company_name',
  stage: 'stage_name',
  owner: 'owner_name',
  pipeline: 'pipeline_name',
  loss_reason: 'loss_reason',
};
const CUSTOM_PREFIX = 'field:';

export function dealSortValue(deal, key) {
  switch (key) {
    case 'price':
      return Number(deal.price) || 0;
    case 'created':
    case 'updated':
      return deal[`${key}_at`] || '';
    default:
  }
  if (key.startsWith(CUSTOM_PREFIX)) return customValuesOf(deal)[key.slice(CUSTOM_PREFIX.length)] ?? '';
  return deal[COLUMN_TO_PROPERTY[key] || key] ?? '';
}

const isBlank = value => value === '' || value === null;

export function sortDeals(deals, key, direction = 'asc', customFields = []) {
  if (!key) return deals;
  const customId = key.startsWith(CUSTOM_PREFIX) ? key.slice(CUSTOM_PREFIX.length) : null;
  const customField = customId === null ? undefined : customFields.find(item => String(item.id) === customId);
  const byNumber = key === 'price' || customField?.field_type === 'number';
  const factor = direction === 'desc' ? -1 : 1;
  const compareValues = (left, right) =>
    byNumber ? (Number(left) || 0) - (Number(right) || 0) : ruCollator.compare(String(left), String(right));
  const decorated = deals.map((deal, position) => ({ deal, position, value: dealSortValue(deal, key) }));
  decorated.sort((x, y) => {
    // пустые значения всегда внизу, в любом направлении
    if (isBlank(x.value) !== isBlank(y.value)) return isBlank(x.value) ? 1 : -1;
    return compareValues(x.value, y.value) * factor || x.position - y.position;
  });
  return decorated.map(row => row.deal);
}
