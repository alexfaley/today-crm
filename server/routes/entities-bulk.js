// Маршруты: массовые действия с контактами и компаниями
import {
  int,
  fail,
  can,
  customTables,
  db,
  logEntityChanges,
  parseTags,
  customValueError,
  entityEvent,
  entityFieldValue,
  required,
  value,
  undo,
  API_ONLY_FIELD,
  activeUserExists,
} from '../core.js';
import { counted, langOf, ofCount } from '../undo.js';
import { translate } from '../../src/i18n.js';
import { need, needAny } from '../access/route-access.js';
import {
  entityOwnerDeniedText,
  entityScopeSql,
  mayAssignTask,
  mayPlaceEntityOwner,
  taskDeniedText,
} from '../access/policy.js';

// выбранные записи: живые и видимые; невидимая — как несуществующая (число найденных не сходится — 404)
const visibleRows = (req, kind, ids, columns) => {
  const scope = entityScopeSql(req, kind, 'e');
  return db
    .prepare(
      `SELECT ${columns} FROM ${customTables[kind]} e WHERE e.deleted_at IS NULL AND ${scope.sql} AND e.id IN (SELECT value FROM json_each(@ids))`,
    )
    .all({ ...scope.params, ids: JSON.stringify(ids.map(Number)) });
};
const lowerRu = text => text.toLocaleLowerCase('ru');
// выбор для массового действия: от 1 до 500 разных номеров
const validBulkIds = ids =>
  Array.isArray(ids) &&
  ids.length >= 1 &&
  ids.length <= 500 &&
  ids.every(id => int(id)) &&
  new Set(ids.map(Number)).size === ids.length;
// теги записи после действия: replace заменяет набор, add дописывает новые, remove снимает названные
function nextTags(existing, requested, mode) {
  if (mode === 'replace') return requested;
  if (mode === 'add') {
    const have = new Set(existing.map(lowerRu));
    return [...existing, ...requested.filter(tag => !have.has(lowerRu(tag)))];
  }
  const removed = new Set(requested.map(lowerRu));
  return existing.filter(tag => !removed.has(lowerRu(tag)));
}
export default function registerEntitiesBulkRoutes(app) {
  app.post('/api/entities/bulk', needAny('contacts.edit', 'contacts.delete'), (req, res) => {
    const { kind, ids, action } = req.body;
    const known = ['contact', 'company'].includes(kind) && ['owner', 'tags'].includes(action);
    if (!known || !validBulkIds(ids)) return fail(res, 400, 'Проверьте записи и действие');
    if (!can(req, 'contacts.edit')) return fail(res, 403, 'Нет прав на это действие');
    const table = customTables[kind],
      rows = visibleRows(req, kind, ids, 'e.id,e.owner_id,e.tags');
    // невидимая запись — как несуществующая
    if (rows.length !== ids.length) return fail(res, 404, 'Одна из записей не найдена');
    const tracker = undo
      .start(
        translate(langOf(req), action === 'owner' ? 'Ответственный изменён {0}' : 'Теги изменены {0}', {
          0: ofCount(rows.length, kind, langOf(req)),
        }),
      )
      .watch(
        table,
        rows.map(row => row.id),
      );
    if (action === 'owner') {
      const owner = int(req.body.owner_id);
      if (!activeUserExists(owner)) return fail(res, 400, 'Ответственный не найден');
      if (rows.some(row => row.owner_id !== owner) && !mayPlaceEntityOwner(req, owner))
        return fail(res, 403, entityOwnerDeniedText());
      db.transaction(() => {
        const update = db.prepare(`UPDATE ${table} SET owner_id=? WHERE id=?`);
        for (const row of rows) {
          if (row.owner_id === owner) continue;
          update.run(owner, row.id);
          logEntityChanges(kind, row.id, req.user.id, row, { owner_id: owner }, req);
        }
      })();
    } else {
      const { mode, tags: input } = req.body;
      if (!['add', 'remove', 'replace'].includes(mode) || typeof input !== 'string' || input.length > 1000)
        return fail(res, 400, 'Проверьте теги');
      const requested = parseTags(input);
      if (mode !== 'replace' && !requested.length) return fail(res, 400, 'Укажите теги');
      const changes = rows.map(row => ({
        ...row,
        next: nextTags(parseTags(row.tags || ''), requested, mode).join(', '),
      }));
      if (changes.some(row => row.next.length > 1000)) return fail(res, 400, 'Слишком много тегов');
      db.transaction(() => {
        const update = db.prepare(`UPDATE ${table} SET tags=? WHERE id=?`);
        for (const row of changes) {
          if (row.tags === row.next) continue;
          update.run(row.next, row.id);
          logEntityChanges(kind, row.id, req.user.id, row, { tags: row.next }, req);
        }
      })();
    }
    res.json({ ok: true, updated: rows.length, undo: tracker.finish(req.user.id) });
  });
  app.post('/api/entities/bulk-field', need('contacts.edit'), (req, res) => {
    const kind = req.body.kind,
      ids = req.body.ids,
      field = db.prepare('SELECT * FROM custom_fields WHERE id=?').get(int(req.body.field_id));
    if (field?.api_only) return fail(res, 403, API_ONLY_FIELD);
    const fieldFits = ['contact', 'company'].includes(kind) && field && field.entity_type === kind;
    if (!fieldFits || !validBulkIds(ids)) return fail(res, 400, 'Проверьте записи и поле');
    if (typeof req.body.value !== 'string' || req.body.value.length > 1000)
      return fail(res, 400, 'Значение слишком длинное');
    const fieldValue = req.body.value.trim();
    const valueError = customValueError(field, fieldValue);
    if (valueError) return fail(res, 400, valueError);
    const rows = visibleRows(req, kind, ids, 'e.id,e.owner_id');
    // невидимая запись — как несуществующая
    if (rows.length !== ids.length) return fail(res, 404, 'Одна из записей не найдена');
    const tracker = undo
      .start(
        translate(langOf(req), 'Поле «{1}» изменено {0}', {
          0: ofCount(rows.length, kind, langOf(req)),
          1: field.name,
        }),
      )
      .watchValues(
        field.id,
        rows.map(row => row.id),
      );
    db.transaction(() => {
      const update = db.prepare(
        'INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?) ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value',
      );
      const previous = db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?');
      for (const row of rows) {
        const before = previous.get(field.id, row.id)?.value || '';
        update.run(field.id, row.id, fieldValue);
        if (before !== fieldValue)
          entityEvent(
            kind,
            row.id,
            req.user.id,
            `Поле «${field.name}»: ${entityFieldValue('custom', before)} → ${entityFieldValue('custom', fieldValue)}`,
          );
      }
    })();
    res.json({ ok: true, updated: rows.length, undo: tracker.finish(req.user.id) });
  });
  app.post('/api/entities/bulk-task', need('tasks.create'), (req, res) => {
    const { kind, ids } = req.body,
      owner = int(req.body.owner_id) || req.user.id;
    if (
      !['contact', 'company'].includes(kind) ||
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > 500 ||
      ids.some(id => !int(id)) ||
      new Set(ids.map(Number)).size !== ids.length ||
      !required(req.body.title, 500) ||
      !activeUserExists(owner)
    )
      return fail(res, 400, 'Проверьте задачи и выбранные записи');
    if (!mayAssignTask(req, owner)) return fail(res, 403, taskDeniedText(req));
    const rows = visibleRows(req, kind, ids, 'e.id,e.owner_id');
    // невидимая запись — как несуществующая
    if (rows.length !== ids.length) return fail(res, 404, 'Одна из записей не найдена');
    const tracker = undo.start(counted(rows.length, 'task', 'created', langOf(req)));
    db.transaction(() => {
      const insert = db.prepare(
        'INSERT INTO tasks (title,task_type,due_at,contact_id,company_id,owner_id) VALUES (?,?,?,?,?,?)',
      );
      for (const row of rows)
        insert.run(
          req.body.title.trim(),
          value(req.body.task_type, 50) || 'Связаться',
          value(req.body.due_at, 40) || null,
          kind === 'contact' ? row.id : null,
          kind === 'company' ? row.id : null,
          owner,
        );
    })();
    res.status(201).json({ ok: true, created: rows.length, undo: tracker.finish(req.user.id) });
  });
  app.post('/api/entities/bulk-delete', need('contacts.delete'), (req, res) => {
    const { kind, ids } = req.body;
    if (!['contact', 'company'].includes(kind) || !validBulkIds(ids))
      return fail(res, 400, 'Выберите от 1 до 500 записей без повторов');
    const table = customTables[kind],
      rows = visibleRows(req, kind, ids, 'e.id,e.owner_id');
    // невидимая запись — как несуществующая
    if (rows.length !== ids.length) return fail(res, 404, 'Одна из записей не найдена');
    const tracker = undo.start(counted(rows.length, kind, 'deleted', langOf(req))).watch(
      table,
      rows.map(row => row.id),
    );
    db.transaction(() => {
      const update = db.prepare(`UPDATE ${table} SET deleted_at=CURRENT_TIMESTAMP WHERE id=? AND deleted_at IS NULL`);
      for (const row of rows) {
        update.run(row.id);
        entityEvent(kind, row.id, req.user.id, 'Запись перемещена в корзину');
      }
    })();
    res.json({ ok: true, deleted: rows.length, undo: tracker.finish(req.user.id) });
  });
}
