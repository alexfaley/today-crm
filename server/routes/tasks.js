// Маршруты: задачи
import {
  value,
  db,
  int,
  required,
  fail,
  dealAllowed,
  entityAllowed,
  linkedEntityAllowed,
  taskSchedule,
  attachmentIdsFor,
  event,
  taskAllowed,
  taskLinksLive,
  undo,
  activeUserExists,
} from '../core.js';
import { counted, langOf, ofCount } from '../undo.js';
import { translate } from '../../src/i18n.js';
import { need, needAny, signedIn } from '../access/route-access.js';
import { can, dealScopeSql, mayAssignTask, mayRescheduleTask, taskDeniedText, taskListSql } from '../access/policy.js';
import { HIDDEN_TEXT_ERROR, keepHiddenText, mayWriteChecklist, present, presentAll } from '../access/present.js';
import { paging, sendPage } from '../paging.js';
import { taskCounts, taskQuery } from '../task-query.js';
import { taskTextOk } from '../../src/task-types.js';
import { addChecklistItems, checklistItemsValid } from '../task-checklist.js';
// связи задачи после правки: { deal, contact, company }. Прежняя связь, которую роль не видит (своя задача на чужой
// сделке или контакте), показана ей пустой — окно задачи шлёт её пустой обратно, и такая пустота связь не снимает.
// Снять её можно, только привязав задачу к другой записи (новая связь проверяется видимостью в маршруте)
const LINKS = [
  ['deal_id', 'deal', (req, id) => dealAllowed(req, id)],
  ['contact_id', 'contact', (req, id) => entityAllowed(req, 'contact', id)],
  ['company_id', 'company', (req, id) => entityAllowed(req, 'company', id)],
];
function taskLinks(req, old, body) {
  const x = { ...old, ...body };
  const next = Object.fromEntries(LINKS.map(([key]) => [key, int(x[key])]));
  const relinked = LINKS.some(([key]) => next[key] && next[key] !== old[key]);
  const out = {};
  for (const [key, name, visible] of LINKS)
    out[name] = !relinked && !next[key] && old[key] && !visible(req, old[key]) ? old[key] : next[key];
  return out;
}
export default function registerTasksRoutes(app) {
  // today CRM: вкладка, фильтр и поиск задач считает сервер (server/task-query.js), выдача страницами
  // с общим числом в X-Total-Count. Без limit — до 3 000 задач, как было.
  app.get('/api/tasks', signedIn, (req, res) => {
    const query = taskQuery(req);
    const page = paging(req.query, { fallback: 3000, max: 3000 });
    const total = db.prepare(query.count).get(query.params).n;
    sendPage(
      res,
      presentAll(
        req,
        'task',
        db.prepare(`${query.select} ${query.order} LIMIT @limit OFFSET @offset`).all({ ...query.params, ...page }),
      ),
      total,
      page,
    );
  });
  // сколько задач по тем же фильтрам и поиску в каждой вкладке — подсказки пустого списка и счётчики
  app.get('/api/tasks/counts', signedIn, (req, res) => {
    res.json(taskCounts(req));
  });
  // типы и авторы задач для меню фильтра — по всем задачам, а не по загруженным
  app.get('/api/tasks/facets', signedIn, (req, res) => {
    const task = taskListSql(req, 't'),
      deal = dealScopeSql(req, 'd'),
      params = { ...deal.params, ...task.params };
    res.json({
      types: db
        .prepare(
          `SELECT DISTINCT COALESCE(NULLIF(t.task_type,''),'Связаться') type FROM tasks t WHERE t.deleted_at IS NULL AND ${task.sql} ORDER BY 1`,
        )
        .all(params)
        .map(r => r.type),
      authors: db
        .prepare(
          `SELECT DISTINCT t.created_by id,u.name FROM tasks t LEFT JOIN users u ON u.id=t.created_by WHERE t.deleted_at IS NULL AND t.created_by IS NOT NULL AND ${task.sql} ORDER BY u.name`,
        )
        .all(params),
      // воронки и этапы видимых сделок, к которым есть задачи
      stages: db
        .prepare(
          `SELECT DISTINCT s.id,s.name,s.pipeline_id,p.name pipeline_name FROM tasks t JOIN deals d ON d.id=t.deal_id AND d.deleted_at IS NULL AND ${deal.sql} JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id WHERE t.deleted_at IS NULL AND ${task.sql} ORDER BY p.sort_order,s.sort_order`,
        )
        .all(params),
    });
  });
  // подсказки результата: до трёх своих частых ответов для типа задачи за 90 дней, ответ
  // встречался хотя бы дважды; регистр и пробелы по краям не различаются, показывается последнее написание
  app.get('/api/tasks/result-hints', signedIn, (req, res) => {
    const type = String(req.query.type || 'Связаться').slice(0, 100);
    const rows = db
      .prepare(
        `SELECT lower(trim(completion_result)) k,COUNT(*) n,MAX(completed_at) last,
           (SELECT trim(t2.completion_result) FROM tasks t2 WHERE t2.owner_id=@me AND t2.deleted_at IS NULL
             AND lower(trim(t2.completion_result))=lower(trim(t.completion_result)) ORDER BY t2.completed_at DESC LIMIT 1) text
         FROM tasks t WHERE owner_id=@me AND deleted_at IS NULL AND completed_at IS NOT NULL
           AND julianday(completed_at)>=julianday('now','-90 days') AND trim(completion_result)<>''
           AND COALESCE(NULLIF(task_type,''),'Связаться')=@type
         GROUP BY k HAVING n>=2 ORDER BY n DESC,last DESC LIMIT 3`,
      )
      .all({ me: req.user.id, type });
    res.json({ hints: rows.map(row => row.text) });
  });
  app.post('/api/tasks', need('tasks.create'), (req, res) => {
    const deal = int(req.body.deal_id),
      contact = int(req.body.contact_id),
      company = int(req.body.company_id),
      owner = int(req.body.owner_id) || req.user.id;
    if (
      !taskTextOk(req.body.title ?? '', value(req.body.task_type, 50) || 'Связаться') ||
      // сделка, контакт, компания: невидимая или в корзине — как несуществующая
      (deal && !dealAllowed(req, deal)) ||
      !linkedEntityAllowed(req, contact, company) ||
      (company && (deal || contact)) ||
      !activeUserExists(owner)
    )
      return fail(res, 400, 'Проверьте задачу');
    if (!mayAssignTask(req, owner)) return fail(res, 403, taskDeniedText(req));
    const schedule = taskSchedule(req.body);
    if (!schedule) return fail(res, 400, 'Проверьте срок задачи');
    const files = attachmentIdsFor(req.body.attachment_ids, deal, contact, company);
    if (!files) return fail(res, 400, 'Проверьте файлы задачи');
    if (files.length && !can(req, 'files.upload')) return fail(res, 403, 'Нет прав на это действие');
    // чек-лист: пункты ставятся вместе с задачей, в одной транзакции
    const checklist = checklistItemsValid(req.body.checklist);
    if (!checklist) return fail(res, 400, 'Проверьте чек-лист');
    if (checklist.length && !mayWriteChecklist(req)) return fail(res, 403, 'Нет прав на это действие');
    const r = db.transaction(() => {
      const row = db
        .prepare(
          'INSERT INTO tasks (title,task_type,due_at,duration_minutes,all_day,deal_id,contact_id,company_id,owner_id,attachments_json,created_by,important) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          String(req.body.title ?? '').trim(),
          value(req.body.task_type, 50) || 'Связаться',
          schedule.due_at,
          schedule.duration_minutes,
          schedule.all_day,
          deal,
          contact,
          company,
          owner,
          JSON.stringify(files),
          req.user.id,
          req.body.important === true ? 1 : 0,
        );
      addChecklistItems(row.lastInsertRowid, checklist, req.user.id);
      return row;
    })();
    if (deal) event(deal, req.user.id, 'Задача создана');
    res.status(201).json({ id: r.lastInsertRowid });
  });
  app.post('/api/tasks/bulk', needAny('tasks.edit', 'tasks.delete'), (req, res) => {
    const ids = req.body.ids,
      action = req.body.action;
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 1000 ||
      ids.some(id => !Number.isInteger(id) || id < 1) ||
      new Set(ids).size !== ids.length ||
      !['complete', 'delete', 'owner', 'date', 'type', 'important'].includes(action)
    )
      return fail(res, 400, 'Проверьте выбранные задачи');
    // право — по виду действия, до любого чтения и записи
    if (!can(req, action === 'delete' ? 'tasks.delete' : 'tasks.edit'))
      return fail(res, 403, 'Нет прав на это действие');
    const tasks = db
      .prepare(
        `SELECT id,deal_id,contact_id,company_id,owner_id,completed_at,due_at,duration_minutes,all_day FROM tasks WHERE deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`,
      )
      .all(...ids);
    // невидимая задача — как несуществующая. Видимость — самой задачи: своя задача на невидимой сделке или контакте
    // видна и правится; задача на записи из корзины — как раньше, не найдена
    if (tasks.length !== ids.length || tasks.some(task => !taskAllowed(req, task) || !taskLinksLive(task)))
      return fail(res, 404, 'Одна из задач не найдена');
    if (['owner', 'date'].includes(action) && tasks.some(task => !mayRescheduleTask(req, task)))
      return fail(res, 403, 'Срок и исполнителя меняет администратор или исполнитель задачи');
    const owner = int(req.body.owner_id),
      type = value(req.body.task_type, 50),
      result = value(req.body.result, 5000),
      schedule = action === 'date' ? taskSchedule(req.body) : null;
    if (
      (action === 'owner' && !activeUserExists(owner)) ||
      (action === 'type' && !required(type, 50)) ||
      (action === 'date' && (!schedule || !schedule.due_at)) ||
      (action === 'complete' &&
        ((typeof result === 'string' && result.trim().length > 5000) || tasks.some(task => task.completed_at))) ||
      (action === 'important' && typeof req.body.important !== 'boolean')
    )
      return fail(res, 400, 'Проверьте массовое действие');
    // исполнитель: кого можно назначить; тот, кто уже стоит в задаче, остаётся
    if (action === 'owner' && tasks.some(task => task.owner_id !== owner) && !mayAssignTask(req, owner))
      return fail(res, 403, taskDeniedText(req));
    const n = tasks.length,
      lang = langOf(req),
      of = text => translate(lang, text, { 0: ofCount(n, 'task', lang) });
    const label = {
      delete: counted(n, 'task', 'deleted', lang),
      complete: counted(n, 'task', 'completed', lang),
      owner: of('Исполнитель изменён {0}'),
      date: of('Срок изменён {0}'),
      type: of('Тип изменён {0}'),
      important: of('Важность изменена {0}'),
    }[action];
    const tracker = undo.start(label).watch('tasks', ids);
    const undoAction = db.transaction(() => {
      for (const task of tasks) {
        if (action === 'delete') {
          db.prepare('UPDATE tasks SET deleted_at=CURRENT_TIMESTAMP,deleted_by=? WHERE id=?').run(req.user.id, task.id);
          if (task.deal_id) event(task.deal_id, req.user.id, 'Задача перемещена в корзину');
        }
        if (action === 'complete') {
          db.prepare('UPDATE tasks SET completed_at=?,completion_result=? WHERE id=?').run(
            new Date().toISOString(),
            String(result || '').trim(),
            task.id,
          );
          if (task.deal_id) event(task.deal_id, req.user.id, `Задача выполнена: ${result.trim()}`);
        }
        if (action === 'owner') {
          db.prepare('UPDATE tasks SET owner_id=? WHERE id=?').run(owner, task.id);
        }
        if (action === 'type') {
          db.prepare('UPDATE tasks SET task_type=? WHERE id=?').run(type.trim(), task.id);
        }
        if (action === 'important')
          db.prepare('UPDATE tasks SET important=? WHERE id=?').run(req.body.important ? 1 : 0, task.id);
        if (action === 'date')
          db.prepare('UPDATE tasks SET due_at=?,duration_minutes=?,all_day=? WHERE id=?').run(
            schedule.due_at,
            schedule.duration_minutes,
            schedule.all_day,
            task.id,
          );
      }
      return tracker.finish(req.user.id);
    })();
    res.json({ ok: true, count: tasks.length, undo: undoAction });
  });
  app.patch('/api/tasks/:id', need('tasks.edit'), (req, res) => {
    const id = int(req.params.id),
      old = db.prepare('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL').get(id);
    // невидимая задача — как несуществующая. Видимость — самой задачи: своя задача на невидимой сделке или
    // контакте правится; задача на записи из корзины — как раньше, не найдена
    if (!old || !taskAllowed(req, old) || !taskLinksLive(old)) return fail(res, 404, 'Задача не найдена');
    const links = taskLinks(req, old, req.body);
    // название со скрытыми от роли телефонами и почтами (present.js): тот же показанный текст — прежний
    const title = 'title' in req.body ? keepHiddenText(req, old.title, req.body.title) : { ok: true, text: old.title };
    if (!title.ok) return fail(res, 409, HIDDEN_TEXT_ERROR);
    const x = { ...old, ...req.body, title: title.text },
      owner = int(x.owner_id),
      { deal, contact, company } = links;
    if (
      !taskTextOk(x.title ?? '', value(x.task_type, 50) || 'Связаться') ||
      (owner && !activeUserExists(owner, old.owner_id)) ||
      // новая сделка, контакт, компания: невидимая или в корзине — как несуществующая. Прежняя связь не проверяется
      (deal && deal !== old.deal_id && !dealAllowed(req, deal)) ||
      (contact && contact !== old.contact_id && !entityAllowed(req, 'contact', contact)) ||
      (company && company !== old.company_id && !entityAllowed(req, 'company', company)) ||
      (company && (deal || contact))
    )
      return fail(res, 400, 'Проверьте задачу');
    // исполнитель: кого можно назначить; тот, кто уже стоит в задаче, остаётся
    if ((owner || null) !== old.owner_id && !mayAssignTask(req, owner)) return fail(res, 403, taskDeniedText(req));
    let result =
      req.body.completed === true
        ? value(req.body.result, 5000)
        : req.body.completed === false
          ? ''
          : old.completion_result;
    if (req.body.completed === true && typeof req.body.result === 'string' && req.body.result.trim().length > 5000)
      return fail(res, 400, 'Результат слишком длинный');
    if (req.body.completed === true && typeof result === 'string') {
      const kept = keepHiddenText(req, old.completion_result, result);
      if (!kept.ok) return fail(res, 409, HIDDEN_TEXT_ERROR);
      result = kept.text;
    }
    const completed =
        req.body.completed === true ? new Date().toISOString() : req.body.completed === false ? null : old.completed_at,
      schedule = taskSchedule(x);
    if (!schedule) return fail(res, 400, 'Проверьте срок задачи');
    // срок и исполнителя меняют только администратор и сам исполнитель задачи
    const was = taskSchedule(old) || {},
      dueChanged =
        schedule.due_at !== was.due_at ||
        schedule.all_day !== was.all_day ||
        schedule.duration_minutes !== was.duration_minutes,
      ownerChanged = owner !== old.owner_id;
    if ((dueChanged || ownerChanged) && !mayRescheduleTask(req, old))
      return fail(res, 403, 'Срок и исполнителя меняет администратор или исполнитель задачи');
    if (req.body.completed === false && old.completed_at && !mayRescheduleTask(req, old))
      return fail(res, 403, 'Вернуть задачу в работу может администратор или исполнитель');
    const important = req.body.important === undefined ? old.important : req.body.important === true ? 1 : 0;
    db.prepare(
      'UPDATE tasks SET title=?,task_type=?,due_at=?,duration_minutes=?,all_day=?,owner_id=?,deal_id=?,contact_id=?,company_id=?,completed_at=?,completion_result=?,important=? WHERE id=?',
    ).run(
      String(x.title ?? '').trim(),
      value(x.task_type, 50) || 'Связаться',
      schedule.due_at,
      schedule.duration_minutes,
      schedule.all_day,
      owner,
      deal,
      contact,
      company,
      completed,
      result,
      important,
      id,
    );
    if (deal && important !== old.important)
      event(deal, req.user.id, important ? 'Задача отмечена важной' : 'Задача больше не важная');
    if (deal && ownerChanged)
      event(
        deal,
        req.user.id,
        `Исполнитель задачи: ${db.prepare('SELECT name FROM users WHERE id=?').get(owner)?.name || 'без исполнителя'}`,
      );
    if (deal && dueChanged) event(deal, req.user.id, 'Срок задачи изменён');
    if (deal && req.body.completed !== undefined)
      event(
        deal,
        req.user.id,
        completed ? (result ? `Задача выполнена: ${result}` : 'Задача выполнена') : 'Задача возвращена в работу',
      );
    // результат в ответе — как его видит роль: скрытые телефоны и почты остаются «скрыто»
    res.json({ ok: true, completion_result: present(req, 'task', { completion_result: result }).completion_result });
  });
  app.get('/api/trash/tasks', signedIn, (req, res) => {
    const scope = taskListSql(req, 't'),
      deal = dealScopeSql(req, 'dv'),
      where = `t.deleted_at IS NOT NULL AND ${scope.sql}`,
      page = paging(req.query, { fallback: 500 });
    const total = db.prepare(`SELECT COUNT(*) n FROM tasks t WHERE ${where}`).get(scope.params).n;
    const items = db
      .prepare(
        `SELECT t.id,t.title name,t.deleted_at,t.owner_id,dv.id deal_id,u.name owner_name FROM tasks t LEFT JOIN users u ON u.id=t.owner_id LEFT JOIN deals dv ON dv.id=t.deal_id AND dv.deleted_at IS NULL AND ${deal.sql} WHERE ${where} ORDER BY t.deleted_at DESC,t.id DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...scope.params, ...deal.params, ...page });
    // телефон или почта в названии задачи без контактных данных — «скрыто» (present.js)
    sendPage(res, presentAll(req, 'task', items), total, page);
  });
  app.delete('/api/tasks/:id', need('tasks.delete'), (req, res) => {
    const id = int(req.params.id),
      task = db
        .prepare('SELECT id,owner_id,deal_id,contact_id,company_id FROM tasks WHERE id=? AND deleted_at IS NULL')
        .get(id);
    if (!task || !taskAllowed(req, task) || !taskLinksLive(task)) return fail(res, 404, 'Задача не найдена');
    const tracker = undo.start(counted(1, 'task', 'deleted', langOf(req))).watch('tasks', [id]);
    db.prepare('UPDATE tasks SET deleted_at=CURRENT_TIMESTAMP,deleted_by=? WHERE id=?').run(req.user.id, id);
    if (task.deal_id) event(task.deal_id, req.user.id, 'Задача перемещена в корзину');
    res.json({ ok: true, undo: tracker.finish(req.user.id) });
  });
  app.post('/api/tasks/:id/restore', need('tasks.create'), (req, res) => {
    const id = int(req.params.id),
      task = db
        .prepare('SELECT id,owner_id,deal_id,contact_id,company_id FROM tasks WHERE id=? AND deleted_at IS NOT NULL')
        .get(id);
    // как правка: видимость самой задачи, сделка и контакт живые
    if (!task || !taskAllowed(req, task) || !taskLinksLive(task)) return fail(res, 404, 'Задача не найдена в корзине');
    db.prepare('UPDATE tasks SET deleted_at=NULL,deleted_by=NULL WHERE id=?').run(id);
    if (task.deal_id) event(task.deal_id, req.user.id, 'Задача восстановлена');
    res.json({ ok: true });
  });
}
