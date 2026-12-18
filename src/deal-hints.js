// today CRM: что браузер уже знает о сделке из карточки доски или строки списка (src/deal-data.js). Нужно скелету
// сделки (src/DealSkeleton.jsx): страница открывается сразу с этими данными, пока сервер отдаёт карточку целиком.
// Держит только поля для шапки и не больше HINTS_MAX сделок; самые давние уходят первыми.
const HINTS_MAX = 3000;
const FIELDS = [
  'id',
  'name',
  'price',
  'stage_id',
  'stage_name',
  'pipeline_id',
  'pipeline_name',
  'owner_name',
  'company_name',
  'contact_name',
  'stage_since',
  'created_at',
];
const hints = new Map();

export function rememberDeals(items) {
  for (const deal of items || []) {
    if (!(deal?.id > 0) || deal.name == null) continue;
    hints.delete(deal.id);
    hints.set(deal.id, Object.fromEntries(FIELDS.map(key => [key, deal[key] ?? null])));
  }
  while (hints.size > HINTS_MAX) hints.delete(hints.keys().next().value);
}

export const dealHint = id => hints.get(Number(id)) || null;
export const forgetDealHints = () => hints.clear();
