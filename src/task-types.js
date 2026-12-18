import { t } from './i18n.js';
// today CRM: типы задач в порядке, удобном менеджеру
export const taskTypes = ['Связаться', 'пинг', 'Встреча', 'КП', 'Письмо', 'обучение', 'Другое'];
// «Пинг», «КП» и «Встреча» ставятся без текста: сам тип и есть задача.
// У остальных текст обязателен.
// Общий модуль браузера и сервера: сервер проверяет то же правило (server/routes/tasks.js).
export const textOptionalTypes = ['пинг', 'Встреча', 'КП'];
export const taskTextOk = (title, type) =>
  typeof title === 'string' &&
  title.trim().length <= 500 &&
  (title.trim().length > 0 || textOptionalTypes.includes(type));
// подпись задачи: «КП — текст» или просто «КП», когда текста нет
export const taskLabel = task => {
  // тип в базе по-русски, подпись — на языке интерфейса
  const type = t(task.task_type || 'Связаться');
  return task.title ? `${type} — ${task.title}` : type;
};
