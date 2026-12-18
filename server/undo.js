// «Отменить» после действия (удаление, перенос сделки, массовые действия).
// Перед изменением запоминаем прежние значения строк и последние номера записей, после — что изменилось и что появилось.
// Ответ действия несёт { undo: { token, label } }; POST /api/undo/:token возвращает всё как было — один раз,
// только тому, кто действовал, и не позже чем через 15 минут. Строку, которую с тех пор изменил кто-то ещё, не трогаем.
// Перед возвратом права и видимость проверяются заново по нынешней роли: роль могли урезать за эти 15 минут.
import { randomBytes } from 'node:crypto';
import { can, seeDeal, seeEntity, seeTasks } from './access/policy.js';
import { isDuplicateError } from './duplicates.js';
import { langCode, pluralFor, translate } from '../src/i18n.js';
import '../src/i18n-dicts.js'; // подписи отмены на языке сотрудника (X-Lang): словари на сервере нужны оба

// какие столбцы возвращаем; updated_at не храним — отмена сама становится последним изменением
const COLUMNS = {
  deals: ['stage_id', 'loss_reason', 'owner_id', 'tags', 'board_position', 'deleted_at'],
  tasks: [
    'completed_at',
    'completion_result',
    'owner_id',
    'task_type',
    'important',
    'due_at',
    'duration_minutes',
    'all_day',
    'deleted_at',
    'deleted_by',
  ],
  contacts: ['owner_id', 'tags', 'deleted_at'],
  companies: ['owner_id', 'tags', 'deleted_at'],
};
// записи, которые действие может создать попутно: задачи (массово и триггерами этапа), отметки триггеров, история
// этапов и полей. История сама по себе не повод предлагать отмену.
const HISTORY = ['deal_stage_history', 'deal_field_history'];
const CREATED = ['tasks', 'stage_trigger_runs', ...HISTORY];
const LIFETIME = '-15 minutes';

const same = (a, b) => Object.keys(a).every(key => a[key] === b[key]);
// право на возврат строки — как у прямого действия: отмена удаления — это восстановление (право создавать),
// отмена восстановления — удаление, прочее — правка
const RIGHTS = {
  deals: { create: 'deals.create', delete: 'deals.delete', edit: 'deals.edit' },
  tasks: { create: 'tasks.create', delete: 'tasks.delete', edit: 'tasks.edit' },
  contacts: { create: 'contacts.create', delete: 'contacts.delete', edit: 'contacts.edit' },
  companies: { create: 'contacts.create', delete: 'contacts.delete', edit: 'contacts.edit' },
};
const undoKind = change =>
  !change.before.deleted_at && change.after.deleted_at
    ? 'create'
    : change.before.deleted_at && !change.after.deleted_at
      ? 'delete'
      : 'edit';
const placeholders = list => list.map(() => '?').join(',');

export function createUndo(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS undo_actions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      changes_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      used_at TEXT
    );
  `);
  const lastId = table => db.prepare(`SELECT COALESCE(MAX(rowid),0) n FROM ${table}`).get().n;
  const read = (table, ids) =>
    ids.length
      ? db.prepare(`SELECT id,${COLUMNS[table].join(',')} FROM ${table} WHERE id IN (${placeholders(ids)})`).all(...ids)
      : [];
  const readValue = (fieldId, entityId) =>
    db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').get(fieldId, entityId) || null;

  // действия со своим откатом (слияние дублей): отметка в undo_actions ведёт к обработчику register(type, fn)
  const handlers = {},
    checks = {};
  // check(payload, req) — можно ли нынешней роли отменить это действие
  const register = (type, fn, check) => {
    if (typeof check !== 'function') throw new Error('У своего отката нужна проверка прав: ' + type);
    handlers[type] = fn;
    checks[type] = check;
  };
  function custom(type, payload, label, userId) {
    const token = randomBytes(16).toString('hex');
    db.prepare('INSERT INTO undo_actions (token,user_id,label,changes_json) VALUES (?,?,?,?)').run(
      token,
      userId,
      label,
      JSON.stringify([{ custom: type, payload }]),
    );
    return { token, label };
  }

  // начало действия: start(label) → watch(...) → само действие → finish(userId)
  function start(label) {
    const rows = [],
      values = [],
      created = Object.fromEntries(CREATED.map(table => [table, lastId(table)]));
    const tracker = {
      label,
      watch(table, ids) {
        for (const row of read(table, ids)) rows.push({ table, before: row });
        return tracker;
      },
      watchValues(fieldId, entityIds) {
        for (const entityId of entityIds) values.push({ fieldId, entityId, before: readValue(fieldId, entityId) });
        return tracker;
      },
      // сохраняет то, что действительно изменилось; ничего не изменилось — отменять нечего, null
      finish(userId, finalLabel = tracker.label) {
        const changes = [];
        const byTable = Map.groupBy(rows, row => row.table);
        for (const [table, list] of byTable) {
          const now = new Map(
            read(
              table,
              list.map(row => row.before.id),
            ).map(row => [row.id, row]),
          );
          for (const { before } of list) {
            const after = now.get(before.id);
            if (after && !same(before, after)) changes.push({ table, id: before.id, before, after });
          }
        }
        for (const { fieldId, entityId, before } of values) {
          const after = readValue(fieldId, entityId);
          if (before?.value !== after?.value)
            changes.push({ table: 'custom_field_values', fieldId, entityId, before, after });
        }
        for (const table of CREATED) {
          const ids = db
            .prepare(`SELECT rowid id FROM ${table} WHERE rowid>?`)
            .all(created[table])
            .map(row => row.id);
          if (ids.length) changes.push({ table, created: ids });
        }
        if (!changes.some(change => !HISTORY.includes(change.table))) return null;
        const token = randomBytes(16).toString('hex');
        db.prepare("DELETE FROM undo_actions WHERE created_at < datetime('now','-1 day')").run();
        db.prepare('INSERT INTO undo_actions (token,user_id,label,changes_json) VALUES (?,?,?,?)').run(
          token,
          userId,
          finalLabel,
          JSON.stringify(changes),
        );
        return { token, label: finalLabel };
      },
    };
    return tracker;
  }

  // запись видна сейчас — в корзине тоже: удалённое возвращается из корзины
  function visible(req, table, id) {
    if (table === 'deals') return seeDeal(req, id, { withDeleted: true });
    if (table === 'contacts' || table === 'companies')
      return seeEntity(req, table === 'contacts' ? 'contact' : 'company', id, { withDeleted: true });
    // задача — видна сама, и видны её сделка, контакт и компания (в корзине тоже)
    if (table === 'tasks') return read('tasks', [id]).length > 0 && seeTasks(req, [id]);
    return false;
  }
  // все записи действия видны и на каждый возврат есть право; иначе отмена не делает ничего
  function allowedToUndo(req, changes) {
    let rows = 0;
    for (const change of changes) {
      if (change.created) continue;
      rows++;
      if (change.table === 'custom_field_values') {
        const type = db.prepare('SELECT entity_type FROM custom_fields WHERE id=?').get(change.fieldId)?.entity_type;
        if (!type) return false;
        const seen =
          type === 'deal'
            ? seeDeal(req, change.entityId, { withDeleted: true })
            : seeEntity(req, type, change.entityId, { withDeleted: true });
        if (!seen || !can(req, type === 'deal' ? 'deals.edit' : 'contacts.edit')) return false;
        continue;
      }
      // строки уже нет совсем (стёрта из корзины) — возврат её всё равно пропустит
      if (RIGHTS[change.table] && !read(change.table, [change.id]).length) continue;
      if (!RIGHTS[change.table] || !can(req, RIGHTS[change.table][undoKind(change)])) return false;
      if (!visible(req, change.table, change.id)) return false;
    }
    // действие только ставило задачи (массовая постановка): отмена их удаляет — нужно право удалять задачи и видеть
    // каждую из них; задачи, которых уже нет совсем, возврат всё равно пропустит
    if (!rows) {
      const created = changes.filter(change => change.table === 'tasks').flatMap(change => change.created);
      if (created.length && (!can(req, 'tasks.delete') || !seeTasks(req, created))) return false;
    }
    return true;
  }

  // возврат: { label, restored, skipped, dealIds, entities }, null — отменять уже нечего,
  // { denied: true } — нынешней роли отмена не положена (ничего не изменено, отметка не потрачена)
  function apply(token, req) {
    const userId = req.user.id;
    const action = db
      .prepare(
        `SELECT * FROM undo_actions WHERE token=? AND user_id=? AND used_at IS NULL AND created_at >= datetime('now','${LIFETIME}')`,
      )
      .get(String(token), userId);
    if (!action) return null;
    const changes = JSON.parse(action.changes_json);
    if (!changes[0]?.custom && !allowedToUndo(req, changes)) return { denied: true };
    let restored = 0,
      skipped = 0;
    const dealIds = new Set(),
      entities = [];
    const historyBefore = Object.fromEntries(HISTORY.map(table => [table, lastId(table)])),
      skippedDeals = new Set();
    if (changes[0]?.custom) {
      if (!checks[changes[0].custom]?.(changes[0].payload, req)) return { denied: true };
      const result = handlers[changes[0].custom](changes[0].payload, userId);
      db.prepare('UPDATE undo_actions SET used_at=CURRENT_TIMESTAMP WHERE token=?').run(action.token);
      return { label: action.label, restored: result ? 1 : 0, skipped: result ? 0 : 1, dealIds: [], entities: [] };
    }
    for (const change of changes.toReversed()) {
      if (change.created) continue;
      if (change.table === 'custom_field_values') {
        const current = readValue(change.fieldId, change.entityId);
        if (current?.value !== change.after?.value) {
          skipped++;
          continue;
        }
        if (change.before)
          try {
            db.prepare(
              'INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?) ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value',
            ).run(change.fieldId, change.entityId, change.before.value);
          } catch (error) {
            // прежний ИНН уже у другой записи (защита от дублей)
            if (!isDuplicateError(error)) throw error;
            skipped++;
            continue;
          }
        else
          db.prepare('DELETE FROM custom_field_values WHERE field_id=? AND entity_id=?').run(
            change.fieldId,
            change.entityId,
          );
        restored++;
        continue;
      }
      const [current] = read(change.table, [change.id]);
      if (!current || !same(change.after, current)) {
        if (change.table === 'deals') skippedDeals.add(change.id);
        skipped++;
        continue;
      }
      const columns = COLUMNS[change.table];
      try {
        db.prepare(
          `UPDATE ${change.table} SET ${columns.map(column => column + '=?').join(',')}${change.table === 'deals' ? ',updated_at=CURRENT_TIMESTAMP' : ''} WHERE id=?`,
        ).run(...columns.map(column => change.before[column]), change.id);
      } catch (error) {
        // контакт или компанию из корзины не вернуть, если их телефон, почту уже заняла другая запись (защита от дублей)
        if (!isDuplicateError(error)) throw error;
        skipped++;
        continue;
      }
      if (change.table === 'deals') dealIds.add(change.id);
      if (change.table === 'tasks') {
        const dealId = db.prepare('SELECT deal_id FROM tasks WHERE id=?').get(change.id)?.deal_id;
        if (dealId) dealIds.add(dealId);
      }
      if (change.table === 'contacts' || change.table === 'companies')
        entities.push({ kind: change.table === 'contacts' ? 'contact' : 'company', id: change.id });
      restored++;
    }
    // возврат пишет в историю обратный переход или правку; убираем их — для отчётов действия не было вовсе
    for (const table of HISTORY) db.prepare(`DELETE FROM ${table} WHERE id>?`).run(historyBefore[table]);
    // созданное действием (задачи, отметки триггеров, строки истории) убираем, кроме записей сделок, которые не вернули
    for (const change of changes.filter(item => item.created)) {
      const ids = placeholders(change.created),
        keep = [...skippedDeals],
        notSkipped = keep.length ? ` AND (deal_id IS NULL OR deal_id NOT IN (${placeholders(keep)}))` : '';
      if (change.table === 'tasks')
        for (const row of db
          .prepare(`SELECT DISTINCT deal_id FROM tasks WHERE deal_id IS NOT NULL AND id IN (${ids})${notSkipped}`)
          .all(...change.created, ...keep))
          dealIds.add(row.deal_id);
      db.prepare(`DELETE FROM ${change.table} WHERE rowid IN (${ids})${notSkipped}`).run(...change.created, ...keep);
    }
    db.prepare('UPDATE undo_actions SET used_at=CURRENT_TIMESTAMP WHERE token=?').run(action.token);
    return { label: action.label, restored, skipped, dealIds: [...dealIds], entities };
  }

  return { start, apply, custom, register };
}

// подписи для тоста: «Удалено 5 сделок», «Удалён 1 контакт», «у 3 задач». Язык — заголовок X-Lang запроса (langOf):
// русские формы — ключ словаря «одна|две|пять» (src/i18n.js, pluralFor), перевод в src/i18n/en.js и sr.js
export const langOf = req => langCode(req?.get?.('x-lang'));
const NOUNS = {
  deal: { gender: 'f', forms: ['сделка', 'сделки', 'сделок'], of: ['сделки', 'сделок'] },
  task: { gender: 'f', forms: ['задача', 'задачи', 'задач'], of: ['задачи', 'задач'] },
  contact: { gender: 'm', forms: ['контакт', 'контакта', 'контактов'], of: ['контакта', 'контактов'] },
  company: { gender: 'f', forms: ['компания', 'компании', 'компаний'], of: ['компании', 'компаний'] },
};
export const VERBS = {
  deleted: { f: ['Удалена', 'Удалены', 'Удалено'], m: ['Удалён', 'Удалены', 'Удалено'] },
  moved: { f: ['Перенесена', 'Перенесены', 'Перенесено'], m: ['Перенесён', 'Перенесены', 'Перенесено'] },
  completed: { f: ['Выполнена', 'Выполнены', 'Выполнено'], m: ['Выполнен', 'Выполнены', 'Выполнено'] },
  created: { f: ['Поставлена', 'Поставлены', 'Поставлено'], m: ['Поставлен', 'Поставлены', 'Поставлено'] },
};
const pick = (lang, n, [one, few, many]) => translate(lang, pluralFor(lang, n, one, few, many), { 0: n });
// три русские формы подписи: «Удалена {0} сделка», «Удалены {0} сделки», «Удалено {0} сделок»
export const countedForms = (kind, verb) =>
  VERBS[verb][NOUNS[kind].gender].map((v, i) => `${v} {0} ${NOUNS[kind].forms[i]}`);
export const ofCountForms = kind => [
  `у {0} ${NOUNS[kind].of[0]}`,
  `у {0} ${NOUNS[kind].of[1]}`,
  `у {0} ${NOUNS[kind].of[1]}`,
];
export const counted = (n, kind, verb, lang = 'ru') => pick(lang, n, countedForms(kind, verb));
export const ofCount = (n, kind, lang = 'ru') => pick(lang, n, ofCountForms(kind));
