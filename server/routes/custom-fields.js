// Маршруты: дополнительные поля, порядок полей сделки и поля, которые видны в сделке всегда
import { parseJson } from '../../src/json.js';
import { checkNew, sendDuplicate } from '../duplicate-answer.js';
import { dupInn, forcedWrite, isInnField, rebuildInnKeys } from '../duplicate-guard.js';
import { need, needAny, signedIn } from '../access/route-access.js';
import { fieldHiddenFor, mayWriteField } from '../access/present.js';
import { guestFieldFilter } from '../access/policy.js';
import {
  value,
  customTables,
  fail,
  db,
  fieldOptions,
  int,
  storedOptions,
  readDealFieldOrder,
  DEAL_STD_FIELDS,
  DEAL_FIXED_FIELDS,
  can,
  dealAllowed,
  entityAllowed,
  customValueError,
  event,
  entityEvent,
  entityFieldValue,
  API_ONLY_FIELD,
} from '../core.js';
export default function registerCustomFieldsRoutes(app) {
  // гостю — все поля сделки и поля контакта и компании без скрытых от роли (guestFieldFilter); сотрудникам — все
  app.get('/api/custom-fields', signedIn, (req, res) => {
    const type = value(req.query.entity_type, 20);
    if (type && !customTables[type]) return fail(res, 400, 'Неизвестный тип записи');
    const rows = type
      ? db.prepare('SELECT * FROM custom_fields WHERE entity_type=? ORDER BY sort_order,id').all(type)
      : db.prepare('SELECT * FROM custom_fields ORDER BY entity_type,sort_order,id').all();
    const shown = guestFieldFilter(req);
    res.json(shown ? rows.filter(shown) : rows);
  });
  app.post('/api/custom-fields', need('settings.pipelines'), (req, res) => {
    const { entity_type, field_type } = req.body;
    const name = value(req.body.name, 120),
      options = field_type === 'select' ? fieldOptions(req.body.options) : [];
    if (
      !customTables[entity_type] ||
      !['text', 'number', 'date', 'url', 'select'].includes(field_type) ||
      !name ||
      options === null
    )
      return fail(res, 400, 'Проверьте поле и варианты');
    if (db.prepare('SELECT id FROM custom_fields WHERE entity_type=? AND lower(name)=lower(?)').get(entity_type, name))
      return fail(res, 409, 'Поле с таким названием уже есть');
    const order = db.prepare('SELECT COUNT(*) n FROM custom_fields WHERE entity_type=?').get(entity_type).n;
    const optionsJson = JSON.stringify(options),
      apiOnly = req.body.api_only === true ? 1 : 0;
    const result = db
      .prepare(
        'INSERT INTO custom_fields (entity_type,name,field_type,options_json,sort_order,api_only) VALUES (?,?,?,?,?,?)',
      )
      .run(entity_type, name, field_type, optionsJson, order, apiOnly);
    res.status(201).json({
      id: result.lastInsertRowid,
      entity_type,
      name,
      field_type,
      options_json: optionsJson,
      sort_order: order,
      api_only: apiOnly,
    });
  });
  app.patch('/api/custom-fields/:id', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id),
      old = db.prepare('SELECT * FROM custom_fields WHERE id=?').get(id);
    if (!old) return fail(res, 404, 'Поле не найдено');
    const name = value(req.body.name, 120);
    if (!name) return fail(res, 400, 'Укажите название поля');
    if (
      db
        .prepare('SELECT id FROM custom_fields WHERE entity_type=? AND lower(name)=lower(?) AND id<>?')
        .get(old.entity_type, name, id)
    )
      return fail(res, 409, 'Поле с таким названием уже есть');
    const options =
      old.field_type === 'select' && req.body.options !== undefined
        ? fieldOptions(req.body.options)
        : storedOptions(old);
    if (options === null) return fail(res, 400, 'Проверьте варианты');
    if (
      old.field_type === 'select' &&
      db
        .prepare("SELECT DISTINCT value FROM custom_field_values WHERE field_id=? AND value<>''")
        .all(id)
        .some(row => !options.includes(row.value))
    )
      return fail(res, 400, 'Нельзя удалить вариант, который уже используется');
    const optionsJson = JSON.stringify(options),
      apiOnly = typeof req.body.api_only === 'boolean' ? Number(req.body.api_only) : old.api_only;
    db.transaction(() => {
      db.prepare('UPDATE custom_fields SET name=?,options_json=?,api_only=? WHERE id=?').run(
        name,
        optionsJson,
        apiOnly,
        id,
      );
      // поле стало или перестало быть «ИНН»: ключи защиты от дублей — заново (иначе ложный запрет или пропуск дубля)
      if (isInnField(old.name) !== isInnField(name) && ['contact', 'company'].includes(old.entity_type))
        rebuildInnKeys(db, old.entity_type);
    })();
    res.json({ ...old, name, options_json: optionsJson, api_only: apiOnly });
  });
  // ключи полей сделки: стандартные (price, source, tags, description) и field:<id> дополнительных полей сделки
  const validDealFieldKeys = keys => {
    if (!Array.isArray(keys) || keys.length > 300 || new Set(keys).size !== keys.length) return false;
    const dealFieldIds = new Set(
      db
        .prepare("SELECT id FROM custom_fields WHERE entity_type='deal'")
        .all()
        .map(r => r.id),
    );
    return keys.every(
      k =>
        typeof k === 'string' &&
        (DEAL_STD_FIELDS.includes(k) ||
          DEAL_FIXED_FIELDS.includes(k) ||
          (/^field:[1-9]\d*$/.test(k) && dealFieldIds.has(Number(k.slice(6))))),
    );
  };
  app.get('/api/deal-field-order', signedIn, (_req, res) => res.json(readDealFieldOrder()));
  app.put('/api/deal-field-order', need('settings.pipelines'), (req, res) => {
    const keys = req.body.keys;
    if (!validDealFieldKeys(keys)) return fail(res, 400, 'Неверный порядок полей');
    const update = db.prepare("UPDATE custom_fields SET sort_order=? WHERE id=? AND entity_type='deal'");
    db.transaction(() => {
      db.prepare(
        "INSERT INTO app_settings (key,value) VALUES ('deal_field_order',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(JSON.stringify(keys));
      keys.filter(k => k.startsWith('field:')).forEach((k, i) => update.run(i + 1, Number(k.slice(6))));
    })();
    res.json(keys);
  });
  // поля, которые администратор отметил «показывать всегда»; остальные в сделке под «ещё».
  // null — ещё не настраивали: видны заполненные поля
  app.get('/api/deal-fields-shown', signedIn, (_req, res) => {
    const saved = db.prepare("SELECT value FROM app_settings WHERE key='deal_fields_shown'").get()?.value;
    const keys = parseJson(saved, null);
    res.json(Array.isArray(keys) ? keys : null);
  });
  app.put('/api/deal-fields-shown', need('settings.pipelines'), (req, res) => {
    const keys = req.body.keys;
    if (keys === null) {
      db.prepare("DELETE FROM app_settings WHERE key='deal_fields_shown'").run();
      return res.json(null);
    }
    if (!validDealFieldKeys(keys)) return fail(res, 400, 'Неверный список полей');
    db.prepare(
      "INSERT INTO app_settings (key,value) VALUES ('deal_fields_shown',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(JSON.stringify(keys));
    res.json(keys);
  });
  // право — по виду записи поля: сделка — deals.edit, контакт и компания — contacts.edit
  app.put('/api/custom-fields/:id/values/:entity_id', needAny('deals.edit', 'contacts.edit'), (req, res) => {
    const field = db.prepare('SELECT * FROM custom_fields WHERE id=?').get(int(req.params.id)),
      entityId = int(req.params.entity_id);
    // невидимая запись — как несуществующая
    const visible =
      field &&
      (field.entity_type === 'deal' ? dealAllowed(req, entityId) : entityAllowed(req, field.entity_type, entityId));
    if (!visible) return fail(res, 404, 'Запись или поле не найдены');
    if (!can(req, field.entity_type === 'deal' ? 'deals.edit' : 'contacts.edit'))
      return fail(res, 403, 'Нет прав на это действие');
    if (field.api_only) return fail(res, 403, API_ONLY_FIELD);
    if (typeof req.body.value !== 'string' || req.body.value.length > 1000)
      return fail(res, 400, 'Значение слишком длинное');
    const fieldValue = req.body.value.trim();
    const problem = customValueError(field, fieldValue);
    if (problem) return fail(res, 400, problem);
    const previous =
      db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').get(field.id, entityId)
        ?.value || '';
    // поле, скрытое от роли (мессенджер без контактных данных): заполненное не перезаписывается, пустое заполняется
    // (создание принимается). Ответ в обоих случаях без значения — по нему не узнать, было ли поле заполнено
    const hidden = field.entity_type !== 'deal' && fieldHiddenFor(req, field.id);
    if (hidden && !mayWriteField(req, field.id, previous)) return res.json({ ok: true, value: '' });
    // новый ИНН, который уже у другой записи, — 409 с найденной; прежний не проверяем
    const innDup =
      field.entity_type !== 'deal' && isInnField(field.name) && dupInn(fieldValue) !== dupInn(previous)
        ? checkNew(req, field.entity_type, { inn: fieldValue }, entityId)
        : {};
    if (innDup.hit && !innDup.force) return sendDuplicate(req, res, field.entity_type, innDup.hit);
    forcedWrite(
      innDup.force,
      db.transaction(() => {
        if (innDup.force) {
          db.prepare(
            `UPDATE ${field.entity_type === 'contact' ? 'contacts' : 'companies'} SET duplicate_ok=1 WHERE id=?`,
          ).run(entityId);
          entityEvent(
            field.entity_type,
            entityId,
            req.user.id,
            `Оставлен дублем #${innDup.hit.id} по решению администратора`,
          );
        }
        db.prepare(
          'INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?) ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value',
        ).run(field.id, entityId, fieldValue);
        if (previous !== fieldValue) {
          if (field.entity_type === 'deal') event(entityId, req.user.id, `Поле «${field.name}» изменено`);
          else
            entityEvent(
              field.entity_type,
              entityId,
              req.user.id,
              `Поле «${field.name}»: ${entityFieldValue('custom', previous)} → ${entityFieldValue('custom', fieldValue)}`,
            );
        }
      }),
    );
    res.json({ ok: true, value: hidden ? '' : fieldValue });
  });
}
