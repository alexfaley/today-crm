// Ссылки на экраны с фильтрами (отчёты, задачи, сделки: уникальные
// ссылки, чтобы пересылать их коллегам). Адрес обновляется на лету: в f — только изменённые условия
// фильтра (JSON), в q — строка поиска; открыв адрес, CRM ставит тот же фильтр.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function encodeFilter(filter, empty) {
  const changed = Object.fromEntries(
    Object.entries(filter || {}).filter(([key, value]) => key in empty && !same(value, empty[key])),
  );
  return Object.keys(changed).length ? JSON.stringify(changed) : '';
}

// null — в ссылке нет фильтра или он испорчен; незнакомые ключи отбрасываются
export function decodeFilter(text, empty) {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return { ...empty, ...Object.fromEntries(Object.entries(value).filter(([key]) => key in empty)) };
  } catch {
    return null;
  }
}

export function withQuery(path, params) {
  const query = new URLSearchParams(
    Object.entries(params).filter(([, value]) => value !== '' && value !== null && value !== undefined),
  ).toString();
  return query ? `${path}?${query}` : path;
}
