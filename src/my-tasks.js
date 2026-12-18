// today CRM: мои открытые задачи в памяти браузера — для напоминаний и меню «Задачи». Экран задач сам спрашивает
// сервер по вкладке, фильтру и поиску (TasksView). Напоминаниям нужны просроченные и сегодняшние (до конца дня),
// число на значке считает сервер.
import { apiPage } from './api.js';

// значки меню — фича имени Марии Гавриловой, как счётчики на карточке сделки: просроченные и на сегодня, срок которых ещё
// не прошёл — одна задача не попадает в оба числа. «Задачи» — все мои открытые, «Важные» — мои важные
export const myTaskCount = { overdue: 0, today: 0 };
export const myImportantCount = { overdue: 0, today: 0 };
// страница списка — только записи (общее число здесь не нужно)
const loadList = async path => (await apiPage(path)).items;
export const loadMyTasks = async userId => {
  const end = new Date();
  end.setHours(23, 59, 59, 999);
  const rest = `${new Date().toISOString()}~${end.toISOString()}`;
  const late = extra => apiPage(`/tasks?state=overdue&owners=${userId}${extra}&limit=1`);
  const soon = extra =>
    apiPage(`/tasks?state=today&owners=${userId}${extra}&today=${encodeURIComponent(rest)}&limit=1`);
  const [list, overdue, today, importantOverdue, importantToday] = await Promise.all([
    loadList(`/tasks?state=open&owners=${userId}&due=${encodeURIComponent('~' + end.toISOString())}`),
    late(''),
    soon(''),
    late('&important=1'),
    soon('&important=1'),
  ]);
  Object.assign(myTaskCount, { overdue: overdue.total, today: today.total });
  Object.assign(myImportantCount, { overdue: importantOverdue.total, today: importantToday.total });
  return list;
};
