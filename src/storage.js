// today CRM: память браузера (localStorage). Браузер может её закрыть (приватный режим Safari, запрет для сайта,
// переполнение): тогда чтение даёт «пусто», а запись не запоминает — настройка держится до перезагрузки страницы,
// работе это не мешает. Все обращения к памяти браузера — только через эти функции.
import { parseJson } from './json.js';

// на сервере (общие модули: язык, деньги) памяти браузера нет — и не трогаем её: Node предупреждает при обращении
const store = () => (typeof window === 'undefined' ? null : window.localStorage);

export function readLocal(key) {
  try {
    return store()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
export function writeLocal(key, value) {
  try {
    const local = store();
    local?.setItem(key, String(value));
    return !!local;
  } catch {
    return false;
  }
}
export function removeLocal(key) {
  try {
    store()?.removeItem(key);
  } catch {
    // память закрыта — удалять нечего
  }
}
export const readLocalJson = (key, fallback) => parseJson(readLocal(key), fallback);
export const writeLocalJson = (key, value) => writeLocal(key, JSON.stringify(value));
