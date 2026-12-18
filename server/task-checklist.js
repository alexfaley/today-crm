// today CRM: чек-лист задачи. Пункты — таблица task_checklist_items
// (server/schema.js), маршруты — server/routes/task-checklist.js, постановка задачи с пунктами — POST /api/tasks
import { db } from './core.js';
import { seeTask } from './access/policy.js';
import { presentAll } from './access/present.js';

export const CHECKLIST_MAX_ITEMS = 50;
export const CHECKLIST_MAX_TEXT = 300;

// текст пункта: обычный текст, 1–300 знаков после обрезки пробелов; иначе null
export const checklistItemText = raw => {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  return text.length >= 1 && text.length <= CHECKLIST_MAX_TEXT ? text : null;
};

// пункты новой задачи (POST /api/tasks, поле checklist): нет поля — пустой список; не список, больше 50 пунктов
// или хоть один пункт пустой или длинный — null
export function checklistItemsValid(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > CHECKLIST_MAX_ITEMS) return null;
  const texts = raw.map(checklistItemText);
  return texts.includes(null) ? null : texts;
}

// пункты в конец чек-листа задачи по порядку; вызывающий держит транзакцию
export function addChecklistItems(taskId, texts, userId) {
  if (!texts.length) return;
  const next = db
    .prepare('SELECT COALESCE(MAX(sort_order),0)+1 n FROM task_checklist_items WHERE task_id=?')
    .pluck()
    .get(taskId);
  const insert = db.prepare('INSERT INTO task_checklist_items (task_id,text,sort_order,created_by) VALUES (?,?,?,?)');
  texts.forEach((text, index) => insert.run(taskId, text, next + index, userId));
}

// весь чек-лист задачи с именами отметивших, по порядку (индекс idx_task_checklist_task)
function checklistOf(taskId) {
  return db
    .prepare(
      `SELECT ci.id,ci.text,ci.sort_order,ci.done_at,ci.done_by,u.name done_by_name
       FROM task_checklist_items ci LEFT JOIN users u ON u.id=ci.done_by
       WHERE ci.task_id=? ORDER BY ci.sort_order,ci.id`,
    )
    .all(taskId);
}

// пункты одной задачи для ответов маршрутов (пункты нескольких задач для списка читает checklistsFor ниже): задача
// уже проверена visibleTask. Что роли не видно (пункты без see.notes, телефоны и почты в тексте без
// see.contact_details), убирает present
export function checklistFor(req, taskId) {
  return presentAll(req, 'checklist', checklistOf(taskId));
}

// пункты страницы задач одним запросом по номерам (json_each, индекс idx_task_checklist_task)
export const CHECKLISTS_OF_TASKS_SQL =
  'SELECT ci.id,ci.task_id,ci.text,ci.sort_order,ci.done_at,ci.done_by FROM task_checklist_items ci ' +
  'WHERE ci.task_id IN (SELECT value FROM json_each(@ids)) ORDER BY ci.task_id,ci.sort_order,ci.id';

// пункты нескольких задач для списка (API v4, with=checklist): Map номер задачи → пункты по порядку. Задачи уже
// отобраны видимостью того же req (taskQuery); что роли не видно, убирает present, как в checklistFor
export function checklistsFor(req, taskIds) {
  const byTask = new Map(taskIds.map(id => [id, []]));
  if (!taskIds.length) return byTask;
  const rows = db.prepare(CHECKLISTS_OF_TASKS_SQL).all({ ids: JSON.stringify(taskIds) });
  for (const item of presentAll(req, 'checklist', rows)) byTask.get(item.task_id)?.push(item);
  return byTask;
}

// счётчик «2/5» для списков задач: фрагмент SELECT, подзапросы по индексу номера задачи
export const checklistCountsSql = (alias = 't') =>
  `(SELECT COUNT(*) FROM task_checklist_items ci WHERE ci.task_id=${alias}.id) checklist_total, ` +
  `(SELECT COUNT(*) FROM task_checklist_items ci WHERE ci.task_id=${alias}.id AND ci.done_at IS NOT NULL) checklist_done`;

// видимая задача: живая и в пределах видимости (seeTask, server/access/policy.js); невидимая и в корзине —
// null, как несуществующая
export function visibleTask(req, id) {
  const task = db.prepare('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL').get(id);
  return task && seeTask(req, task) ? task : null;
}
