// today CRM: шаг пинга сотрудника — через сколько рабочих дней «Пинганул» ставит следующий пинг.
// Хранится у сотрудника на сервере (users.ping_days), меняется в панели сделки и в «Настройки → Общие».
import { useSyncExternalStore } from 'react';
import { api } from './api.js';
import { DEFAULT_PING_DAYS } from './quick-tasks.js';

let current = DEFAULT_PING_DAYS;
const listeners = new Set();
export const adoptPingDays = days => {
  if (Number.isInteger(days) && days !== current) {
    current = days;
    listeners.forEach(fn => fn());
  }
};
// новое значение видно сразу; сервер не сохранил — прежнее возвращается, ошибка уходит вызвавшему
export async function setPingDays(days) {
  const before = current;
  adoptPingDays(days);
  try {
    await api('/me/ping-days', { method: 'PUT', body: { days } });
  } catch (error) {
    adoptPingDays(before);
    throw error;
  }
}
const subscribe = fn => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const usePingDays = () => useSyncExternalStore(subscribe, () => current);
