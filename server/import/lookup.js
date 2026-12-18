// Поиск записей для загрузки: карты строятся один раз на план пачками, а не запросом на строку.
// Всё находится только среди записей, видимых сотруднику (допуск, grant.vis): совпадение с невидимой записью —
// «не найдено», существование чужой записи ничем не выдаётся. Видимость решают чистые функции политики
// (dealSqlFor, entitySqlFor) по допуску, потоку права считать не нужно.
//
// Подключение должно знать функции ru_lower и match_key (server/import/db-functions.js). Планы запросов:
//  - телефон, рабочий телефон, почта — SEARCH по idx_contacts_phone, idx_contacts_work_phone, idx_contacts_email_lower;
//  - ИНН и значения поля — SEARCH по idx_custom_values_value (field_id, value); поле для match_key — SEARCH по field_id
//    и функция на значениях только этого поля;
//  - сделки воронки по названию — SEARCH по idx_deals_stage и функция на сделках только этой воронки;
//  - компании по названию без ИНН — перебор companies с функцией (индекса на регистр без учёта юникода нет), один раз
//    на план;
//  - сделки по внешнему номеру (настройка external_id) — SEARCH по ключу migration_map (kind, src_id) и номеру сделки.
//    Это та же карта, куда переезд из ОМА пишет номера сделок ОМА: сделка, перенесённая переездом, тоже «уже есть».
//    Видимость здесь не проверяется намеренно: невидимая загружающему сделка с тем же номером — всё равно повтор,
//    иначе загрузка завела бы копию. Ответ про неё — только «пропущено», без её названия и номера в CRM.
import { dealSqlFor, entitySqlFor } from '../access/policy.js';

const json = list => JSON.stringify([...list]);

// тексты запросов поиска без условия видимости: тест проверяет их планы (SEARCH, а не SCAN)
export const LOOKUP_SQL = Object.freeze({
  byPhone:
    'SELECT c.id,c.phone value FROM contacts c WHERE c.deleted_at IS NULL AND c.phone IN (SELECT value FROM json_each(@keys))',
  byWork:
    'SELECT c.id,c.work_phone value FROM contacts c WHERE c.deleted_at IS NULL AND c.work_phone IN (SELECT value FROM json_each(@keys))',
  byEmail:
    'SELECT c.id,lower(c.email) value FROM contacts c WHERE c.deleted_at IS NULL AND lower(c.email) IN (SELECT value FROM json_each(@keys))',
  byValue:
    'SELECT v.entity_id id,v.value value FROM custom_field_values v WHERE v.field_id=@field AND v.value IN (SELECT value FROM json_each(@keys))',
  byMatchKey:
    'SELECT v.entity_id id,match_key(v.value) key FROM custom_field_values v WHERE v.field_id=@field AND match_key(v.value) IN (SELECT value FROM json_each(@keys))',
  dealNames:
    'SELECT d.id,ru_lower(d.name) key FROM deals d WHERE d.stage_id IN (SELECT id FROM stages WHERE pipeline_id IN (SELECT value FROM json_each(@pipelines))) AND d.deleted_at IS NULL AND ru_lower(d.name) IN (SELECT value FROM json_each(@keys))',
  dealsByExternal:
    "SELECT m.src_id key,d.id FROM migration_map m JOIN deals d ON d.id=m.crm_id AND d.deleted_at IS NULL WHERE m.kind='deal' AND m.src_id IN (SELECT value FROM json_each(@keys))",
});

export function createLookup(db, grant) {
  const vis = grant.vis;
  const dealVis = dealSqlFor(vis, 'd');
  const entity = {
    contact: { table: 'contacts', ...entitySqlFor(vis, 'contact', 'e') },
    company: { table: 'companies', ...entitySqlFor(vis, 'company', 'e') },
  };
  const visibleStmt = {};
  for (const kind of ['contact', 'company'])
    visibleStmt[kind] = db.prepare(
      `SELECT e.id FROM ${entity[kind].table} e WHERE e.id IN (SELECT value FROM json_each(@ids)) AND e.deleted_at IS NULL AND ${entity[kind].sql}`,
    );

  // из номеров оставить видимые живые записи
  const visibleIds = (kind, ids) => {
    const list = [...new Set(ids)];
    if (!list.length) return new Set();
    return new Set(visibleStmt[kind].pluck().all({ ...entity[kind].params, ids: json(list) }));
  };

  // [{ key, id }] → Map key → [видимые id по возрастанию]
  const group = (kind, pairs) => {
    const visible = visibleIds(
      kind,
      pairs.map(p => p.id),
    );
    const out = new Map();
    for (const { key, id } of pairs.sort((a, b) => a.id - b.id)) {
      if (!visible.has(id)) continue;
      if (!out.has(key)) out.set(key, []);
      const list = out.get(key);
      if (!list.includes(id)) list.push(id);
    }
    return out;
  };

  const byPhone = db.prepare(LOOKUP_SQL.byPhone);
  const byWork = db.prepare(LOOKUP_SQL.byWork);
  const byEmail = db.prepare(LOOKUP_SQL.byEmail);
  const byValue = db.prepare(LOOKUP_SQL.byValue);
  const byMatchKey = db.prepare(LOOKUP_SQL.byMatchKey);
  const companyNames = db.prepare(
    'SELECT co.id,ru_lower(co.name) key FROM companies co WHERE co.deleted_at IS NULL AND ru_lower(co.name) IN (SELECT value FROM json_each(@keys))',
  );
  const dealNames = db.prepare(`${LOOKUP_SQL.dealNames} AND ${dealVis.sql}`);

  return {
    visibleIds,
    // телефон (в маске) → [id видимых контактов], искали и по «Мобильному», и по «Рабочему»
    contactsByPhone(phones) {
      const keys = json(new Set(phones));
      const rows = [...byPhone.all({ keys }), ...byWork.all({ keys })].map(r => ({ key: r.value, id: r.id }));
      return group('contact', rows);
    },
    contactsByEmail(emails) {
      return group(
        'contact',
        byEmail.all({ keys: json(new Set(emails)) }).map(r => ({ key: r.value, id: r.id })),
      );
    },
    // значения своего поля контакта, ключ — match_key (ник Telegram без ссылки и @)
    contactsByMatchKey(fieldId, keys) {
      return group(
        'contact',
        byMatchKey.all({ field: fieldId, keys: json(new Set(keys)) }).map(r => ({ key: r.key, id: r.id })),
      );
    },
    // точное значение поля записи (ИНН): значение → [id видимых]
    entitiesByValue(kind, fieldId, values) {
      return group(
        kind,
        byValue.all({ field: fieldId, keys: json(new Set(values)) }).map(r => ({ key: r.value, id: r.id })),
      );
    },
    companiesByName(names) {
      return group(
        'company',
        companyNames.all({ keys: json(new Set(names)) }).map(r => ({ key: r.key, id: r.id })),
      );
    },
    // внешние номера, у которых уже есть живая сделка (любой воронки, видимая или нет): номер → id сделки. Запрос
    // готовится только при external_id: без настройки загрузка не трогает карту переезда
    dealsByExternalId(values) {
      const rows = db.prepare(LOOKUP_SQL.dealsByExternal).all({ keys: json(new Set(values)) });
      return new Map(rows.map(r => [r.key, r.id]));
    },
    // названия видимых живых сделок воронок (ключ — ru_lower): { key → [id] }
    dealsByName(pipelineIds, names) {
      const out = new Map();
      for (const r of dealNames.all({ ...dealVis.params, pipelines: json(pipelineIds), keys: json(new Set(names)) })) {
        if (!out.has(r.key)) out.set(r.key, []);
        out.get(r.key).push(r.id);
      }
      return out;
    },
    dealVis,
  };
}
