// today CRM: запись своих полей через API в формате amo. Ключу нужно право «fields:write».
//   PATCH /api/v4/leads/:id      { "custom_fields_values": [{ "field_id": 12, "values": [{ "value": "…" }] }] }
//   PATCH /api/v4/leads          [{ "id": 1, "custom_fields_values": [...] }, …] — до 50 записей, всё или ничего
//   то же для /api/v4/contacts и /api/v4/companies
// Пишутся любые свои поля этой сущности, в том числе «Только из API» (личный ключ его пропускает молча). Пустой values (или null) — значение стирается.
// Проверки — как в интерфейсе: число, дата ГГГГ-ММ-ДД, ссылка с http(s)://, вариант из списка. Каждая правка — в журнале
// записи с именем ключа: «Поле «…» изменено через API («ключ»)».
// Личный ключ сотрудника пишет от имени владельца: право роли (сделки — deals.edit, контакты и
// компании — contacts.edit), только видимые записи (чужая — 404, как несуществующая), скрытое от роли поле с
// прежним значением и поле «Только из API» пропускаются. Общий ключ — как раньше, по области fields:write.
import { db, idExists, customValueError, entityEvent, event, entityFieldValue } from './core.js';
import { keyRequest, mayWriteApiOnly, seeRecord } from './access/policy.js';
import { mayWriteField } from './access/present.js';
import { keyRule } from './access/route-access.js';

const ENTITIES = {
  leads: ['deal', 'deals', 'deals.edit'],
  contacts: ['contact', 'contacts', 'contacts.edit'],
  companies: ['company', 'companies', 'contacts.edit'],
};
const DENIED = { title: 'Forbidden', status: 403, detail: 'Нет прав на это действие' };
const MAX_BATCH = 50;

class WriteError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// одно изменение → [{ field, value }] или WriteError
function parseChanges(type, body, where = '') {
  const list = body?.custom_fields_values;
  if (!Array.isArray(list) || !list.length)
    throw new WriteError(400, `${where}Нужен custom_fields_values: [{ field_id, values: [{ value }] }]`);
  if (list.length > 100) throw new WriteError(400, `${where}Не больше 100 полей за раз`);
  return list.map((item, i) => {
    const field = db.prepare('SELECT * FROM custom_fields WHERE id=?').get(Number(item?.field_id));
    if (!field || field.entity_type !== type)
      throw new WriteError(400, `${where}custom_fields_values[${i}]: поля ${item?.field_id} у этой сущности нет`);
    const values = item.values == null ? [] : item.values;
    if (!Array.isArray(values)) throw new WriteError(400, `${where}custom_fields_values[${i}].values — массив`);
    const raw = values.length ? values[0]?.value : '';
    if (raw != null && !['string', 'number', 'boolean'].includes(typeof raw))
      throw new WriteError(400, `${where}custom_fields_values[${i}]: значение — строка или число`);
    const value = String(raw ?? '').trim();
    if (value.length > 1000) throw new WriteError(400, `${where}«${field.name}»: значение длиннее 1000 знаков`);
    const error = customValueError(field, value);
    if (error) throw new WriteError(400, `${where}«${field.name}»: ${error}`);
    return { field, value };
  });
}

// запись есть: общему ключу — как раньше (сделка — не в корзине), личному — живая и видимая владельцу ключа
const writable = (req, type, table, id) =>
  keyRequest(req)
    ? seeRecord(req, type, id)
    : idExists(table, id) &&
      !(type === 'deal' && db.prepare('SELECT deleted_at FROM deals WHERE id=?').get(id)?.deleted_at);

function apply(req, type, table, id, changes, keyName) {
  if (!writable(req, type, table, id)) throw new WriteError(404, `Запись ${id} не найдена`);
  for (const { field, value } of changes) {
    const previous =
      db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').get(field.id, id)?.value ||
      '';
    if (previous === value || !mayWriteField(req, field.id, previous) || !mayWriteApiOnly(req, field)) continue;
    if (value)
      db.prepare(
        'INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?) ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value',
      ).run(field.id, id, value);
    else db.prepare('DELETE FROM custom_field_values WHERE field_id=? AND entity_id=?').run(field.id, id);
    // личный ключ: автор — владелец, источник — в строке журнала (via); общий — «Система» с именем ключа, как прежде
    const personal = keyRequest(req),
      author = personal ? req.user.id : null,
      via = personal ? req.via : null,
      by = personal ? '' : ` через API («${keyName}»)`;
    if (type === 'deal') {
      event(id, author, `Поле «${field.name}» изменено${by}`, via);
      db.prepare('UPDATE deals SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(id);
    } else
      entityEvent(
        type,
        id,
        author,
        `Поле «${field.name}»${personal ? '' : ' ' + by.trim()}: ${entityFieldValue('custom', previous)} → ${entityFieldValue('custom', value)}`,
        via,
      );
  }
  return { id, updated_at: Math.floor(Date.now() / 1000) };
}

const send = (res, run) => {
  try {
    res.json(run());
  } catch (error) {
    if (!(error instanceof WriteError)) throw error;
    res
      .status(error.status)
      .json({ title: error.status === 404 ? 'Not Found' : 'Bad Request', status: error.status, detail: error.message });
  }
};

export function registerApiV4Write(app, guard) {
  for (const [path, [type, table, right]] of Object.entries(ENTITIES)) {
    const rule = keyRule({ rights: [right] }, res => res.status(403).json(DENIED));
    app.patch(`/api/v4/${path}/:id`, guard, rule, (req, res) =>
      send(res, () => {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) throw new WriteError(404, 'Запись не найдена');
        const changes = parseChanges(type, req.body);
        return db.transaction(() => apply(req, type, table, id, changes, req.apiKey.name))();
      }),
    );
    app.patch(`/api/v4/${path}`, guard, rule, (req, res) =>
      send(res, () => {
        const list = req.body;
        if (!Array.isArray(list) || !list.length)
          throw new WriteError(400, 'Нужен массив записей [{ id, custom_fields_values }]');
        if (list.length > MAX_BATCH) throw new WriteError(400, `Не больше ${MAX_BATCH} записей за раз`);
        const parsed = list.map((item, i) => {
          const id = Number(item?.id);
          if (!Number.isInteger(id) || id <= 0) throw new WriteError(400, `[${i}]: нужен id`);
          return [id, parseChanges(type, item, `[${i}] `)];
        });
        const done = db.transaction(() =>
          parsed.map(([id, changes]) => apply(req, type, table, id, changes, req.apiKey.name)),
        )();
        return { _embedded: { [path]: done } };
      }),
    );
  }
}
