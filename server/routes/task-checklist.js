// Маршруты: чек-лист задачи. Ответ — всегда весь чек-лист { items }: двое отмечают разные
// пункты и каждый получает обе отметки. Невидимая задача и пункт чужой задачи — 404, выполненная задача — 409
import { db, int, fail } from '../core.js';
import { need, signedIn } from '../access/route-access.js';
import { HIDDEN_TEXT_ERROR, keepHiddenText, mayWriteChecklist } from '../access/present.js';
import {
  CHECKLIST_MAX_ITEMS,
  addChecklistItems,
  checklistItemText,
  checklistFor,
  visibleTask,
} from '../task-checklist.js';

// задача для правки пунктов: видимая и не выполненная; иначе ответ уже отправлен и null
function editableTask(req, res) {
  const task = visibleTask(req, int(req.params.id));
  if (!task) fail(res, 404, 'Задача не найдена');
  else if (task.completed_at) fail(res, 409, 'Задача выполнена');
  else return task;
  return null;
}

// пункт этой задачи; пункт, которого роль не видит (без see.notes), — как несуществующий
const itemOf = (req, task, itemId) =>
  mayWriteChecklist(req)
    ? db.prepare('SELECT id,text FROM task_checklist_items WHERE id=? AND task_id=?').get(int(itemId), task.id)
    : undefined;

export default function registerTaskChecklistRoutes(app) {
  app.get('/api/tasks/:id/checklist', signedIn, (req, res) => {
    const task = visibleTask(req, int(req.params.id));
    if (!task) return fail(res, 404, 'Задача не найдена');
    res.json({ items: checklistFor(req, task.id) });
  });
  // новый пункт — в конец
  app.post('/api/tasks/:id/checklist', need('tasks.edit'), (req, res) => {
    const task = editableTask(req, res);
    if (!task) return;
    if (!mayWriteChecklist(req)) return fail(res, 403, 'Нет прав на это действие');
    const text = checklistItemText(req.body.text);
    if (!text) return fail(res, 400, 'Проверьте пункт чек-листа');
    const count = db.prepare('SELECT COUNT(*) n FROM task_checklist_items WHERE task_id=?').pluck().get(task.id);
    if (count >= CHECKLIST_MAX_ITEMS) return fail(res, 400, `В чек-листе не больше ${CHECKLIST_MAX_ITEMS} пунктов`);
    addChecklistItems(task.id, [text], req.user.id);
    res.status(201).json({ items: checklistFor(req, task.id) });
  });
  // переименовать пункт, отметить сделанным или снять отметку
  app.patch('/api/tasks/:id/checklist/:itemId', need('tasks.edit'), (req, res) => {
    const task = editableTask(req, res);
    if (!task) return;
    const item = itemOf(req, task, req.params.itemId);
    if (!item) return fail(res, 404, 'Пункт не найден');
    const { text: rawText, done } = req.body;
    const asked = rawText === undefined ? undefined : checklistItemText(rawText);
    if (
      (rawText === undefined && done === undefined) ||
      asked === null ||
      (done !== undefined && typeof done !== 'boolean')
    )
      return fail(res, 400, 'Проверьте пункт чек-листа');
    // текст со скрытыми от роли телефонами и почтами (present.js): тот же показанный текст — прежний
    const kept = asked === undefined ? null : keepHiddenText(req, item.text, asked);
    if (kept && !kept.ok) return fail(res, 409, HIDDEN_TEXT_ERROR);
    const text = kept ? kept.text : undefined;
    if (text !== undefined) db.prepare('UPDATE task_checklist_items SET text=? WHERE id=?').run(text, item.id);
    if (done !== undefined)
      db.prepare('UPDATE task_checklist_items SET done_at=?,done_by=? WHERE id=?').run(
        done ? new Date().toISOString() : null,
        done ? req.user.id : null,
        item.id,
      );
    res.json({ items: checklistFor(req, task.id) });
  });
  app.delete('/api/tasks/:id/checklist/:itemId', need('tasks.edit'), (req, res) => {
    const task = editableTask(req, res);
    if (!task) return;
    const item = itemOf(req, task, req.params.itemId);
    if (!item) return fail(res, 404, 'Пункт не найден');
    db.prepare('DELETE FROM task_checklist_items WHERE id=?').run(item.id);
    res.json({ items: checklistFor(req, task.id) });
  });
}
