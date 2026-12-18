// today CRM: данные заранее («обязательно делай»). Курсор задержался на сделке или по ней нажали —
// её карточка уже грузится и открывается сразу; свежая версия дочитывается после открытия (main.jsx openDeal).
// Запас свежий не дольше PREFETCH_MS, держит не больше PREFETCH_MAX записей; любая запись в CRM (запрос не GET,
// api.js) сбрасывает весь запас — после своей правки человек видит только новые данные.
export const PREFETCH_MS = 20000;
const PREFETCH_MAX = 30;
const stock = new Map(); // путь → { at, promise }

// вернуть — обещание данных (null при ошибке): по ним можно заранее загрузить следующее (этапы воронки сделки)
export function prefetch(path, load, now = Date.now) {
  const hit = stock.get(path);
  if (hit && now() - hit.at < PREFETCH_MS) return hit.promise;
  stock.delete(path);
  const promise = new Promise(resolve => resolve(load(path))).catch(() => null);
  stock.set(path, { at: now(), promise });
  if (stock.size > PREFETCH_MAX) stock.delete(stock.keys().next().value);
  return promise;
}

// заранее загруженное, если оно ещё свежее, иначе null; взятое из запаса уходит из него
export async function takePrefetched(path, now = Date.now) {
  const hit = stock.get(path);
  stock.delete(path);
  if (!hit || now() - hit.at >= PREFETCH_MS) return null;
  return hit.promise;
}

export const forgetPrefetched = () => stock.clear();
