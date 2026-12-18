// today CRM: постраничная выдача списков. Ни один список не обрезается молча: в ответе всегда есть общее число
// (заголовок X-Total-Count), а клиент просит следующую страницу, пока не получит всё. Предел страницы защищает
// браузер и сервер, но записи за ним доступны: следующей страницей или поиском.
export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 500;

export function paging(query, { fallback = PAGE_DEFAULT, max = PAGE_MAX } = {}) {
  const limit = Math.min(max, Math.max(1, Number.parseInt(query.limit, 10) || fallback));
  const offset = Math.max(0, Number.parseInt(query.offset, 10) || 0);
  return { limit, offset };
}

// число записей и следующая страница — в заголовках; тело остаётся массивом, как было
export function sendPage(res, items, total, { offset }) {
  res.set('X-Total-Count', String(total));
  res.set('Access-Control-Expose-Headers', 'X-Total-Count');
  if (offset + items.length < total) res.set('X-Next-Offset', String(offset + items.length));
  res.json(items);
}

// список id из строки «1,2,3»: только целые больше нуля, не больше max штук
export function idList(raw, max = PAGE_MAX) {
  return [
    ...new Set(
      String(raw || '')
        .split(',')
        .map(v => Number.parseInt(v, 10))
        .filter(v => Number.isInteger(v) && v > 0),
    ),
  ].slice(0, max);
}
