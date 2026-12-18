// today CRM: подсказки результата задачи. Сервер отдаёт до трёх самых частых своих ответов
// менеджера для типа задачи (GET /api/tasks/result-hints); в поле серым стоит лучший, начинающийся с набранного.

// лучший ответ для набранного текста: первый (самый частый), начинающийся с него; набрано целиком или
// несколько строк — подсказки нет
export function matchHint(hints, typed) {
  const text = String(typed || '');
  if (text.includes('\n')) return null;
  const head = text.toLocaleLowerCase('ru');
  return (
    (hints || []).find(hint => {
      const low = hint.toLocaleLowerCase('ru');
      return low.startsWith(head) && low.length > head.length;
    }) || null
  );
}

// серый хвост: часть подсказки после набранного
export const ghostTail = (hint, typed) => (hint ? hint.slice(String(typed || '').length) : '');

// ответы с сервера кешируются на время работы страницы; после выполнения задачи кеш этого типа сбрасывается
const cache = new Map();
export function loadHints(api, type) {
  const key = type || 'Связаться';
  if (!cache.has(key))
    cache.set(
      key,
      api('/tasks/result-hints?type=' + encodeURIComponent(key))
        .then(answer => (Array.isArray(answer?.hints) ? answer.hints : []))
        .catch(() => {
          cache.delete(key);
          return [];
        }),
    );
  return cache.get(key);
}
export const forgetHints = type => cache.delete(type || 'Связаться');
