// Переезд из ОМА: сопоставление дублей. Одна функция на план (счёт склеек заранее) и на перенос (склейка при записи):
// план и перенос дают одно и то же, потому что ищут одним кодом.
//
// Правило — защита от дублей в базе (server/duplicate-guard.js): ключи те же
// (dupKeys, dupInn), исключение то же (sameOffice: общий телефон или почта офиса у разных людей одной компании). Что
// находит KeyIndex, то отменил бы триггер при записи, поэтому перенос склеивает такую запись и не ловит «DUPLICATE …».
// ИНН проверяет отдельный триггер (dup_inn_*), исключения «общий офис» у него нет — у ключей inn: его нет и здесь.
import { dupInn, dupKeys, isInnField } from '../duplicate-guard.js';
import { personKey } from '../duplicates.js';
import { formatPhone } from '../../src/phone-mask.js';
import { contactPhones, parts } from './phones.js';

// причины совпадения по порядку: при нескольких ключах одной записи причина — первая из списка
const REASONS = ['phone', 'email', 'inn', 'site'];
const reasonOf = key => key.slice(0, key.indexOf(':'));
const companyIdOf = value => (value === null || value === undefined || value === '' ? null : Number(value));

// ключи живых записей CRM: { kind → { key → { id → { companyId, person } } } }
export class KeyIndex {
  constructor() {
    this.kinds = new Map();
  }

  // запись id с ключами keys; повторный вызов для той же записи и ключа обновляет компанию и имя (как пересчёт ключей
  // триггером при правке записи)
  add(kind, id, { keys = [], companyId = null, person = '' } = {}) {
    if (!this.kinds.has(kind)) this.kinds.set(kind, new Map());
    const byKey = this.kinds.get(kind);
    for (const key of keys) {
      if (!REASONS.includes(reasonOf(key))) continue;
      if (!byKey.has(key)) byKey.set(key, new Map());
      byKey.get(key).set(Number(id), { companyId: companyIdOf(companyId), person: person || '' });
    }
  }

  // запись, с которой совпадает черновик: { id, reason } или null. Совпало несколько — меньший номер записи
  find(kind, { keys = [], companyId = null, person = '' } = {}) {
    const byKey = this.kinds.get(kind);
    if (!byKey) return null;
    const company = companyIdOf(companyId);
    const own = person || '';
    const hits = new Map(); // id → причины
    for (const key of keys) {
      const reason = reasonOf(key);
      for (const [id, entry] of byKey.get(key) ?? []) {
        // общий номер или почта офиса: оба в одной компании, имена разные — не дубль (триггер, sameOffice)
        if (
          kind === 'contact' &&
          reason !== 'inn' &&
          company !== null &&
          entry.companyId === company &&
          entry.person !== own
        )
          continue;
        if (!hits.has(id)) hits.set(id, new Set());
        hits.get(id).add(reason);
      }
    }
    if (!hits.size) return null;
    const id = Math.min(...hits.keys());
    return { id, reason: REASONS.find(reason => hits.get(id).has(reason)) };
  }
}

// индекс по базе: ключи живых контактов и компаний из entity_keys (их ведут триггеры защиты). Ключи названий компании
// (name:…) — только предупреждение, записи они не останавливают: в индекс не идут. Запись в корзине — не дубль
export function loadKeyIndex(db) {
  const index = new KeyIndex();
  const rows = db
    .prepare(
      `SELECT k.kind, k.key, k.entity_id id, k.company_id companyId, k.person FROM entity_keys k
        WHERE (k.key LIKE 'phone:%' OR k.key LIKE 'email:%' OR k.key LIKE 'inn:%' OR k.key LIKE 'site:%')
          AND CASE k.kind
            WHEN 'contact' THEN EXISTS (SELECT 1 FROM contacts c WHERE c.id=k.entity_id AND c.deleted_at IS NULL)
            WHEN 'company' THEN EXISTS (SELECT 1 FROM companies c WHERE c.id=k.entity_id AND c.deleted_at IS NULL)
          END`,
    )
    .iterate();
  for (const row of rows)
    index.add(row.kind, row.id, { keys: [row.key], companyId: row.companyId, person: row.person });
  return index;
}

// значения поля выгрузки ОМА строками, пустые — мимо
const valuesOf = item => (item?.values ?? []).map(v => v?.value).filter(v => v !== null && v !== undefined && v !== '');
const fieldsOf = item => item?.custom_fields_values ?? [];
const codeValues = (item, code) =>
  fieldsOf(item)
    .filter(f => (f.field_code ?? '') === code)
    .flatMap(valuesOf)
    .map(String);
// ИНН из своих полей с «ИНН» в названии (isInnField — то же правило, что у триггера ИНН)
const innsOf = (item, fieldNames) =>
  fieldsOf(item)
    .filter(f => !f.field_code && isInnField(fieldNames?.get(f.field_id) || f.field_name || ''))
    .flatMap(valuesOf)
    .map(value => dupInn(value))
    .filter(Boolean);

// ключи телефонов: как в выгрузке и по маске (перенос пишет номера по маске: «4951234567» станет «+7 (495) 123-45-67», а это
// другой ключ). Лишний ключ даст склейку того же номера, пропущенный — отказ базы при записи
const phoneText = phones => phones.flatMap(raw => [raw, ...parts(raw).map(formatPhone)]).join('\n');
const uniq = list => [...new Set(list)];

// контакт ОМА: ключи (телефоны из всех значений PHONE, из своих полей «Телефон…» и из имени — их запишет перенос, почты
// из всех EMAIL, ИНН из своих полей), имя для правила «общий офис», телефоны и почты как в выгрузке — для записи
export function amoContactKeys(contact, fieldNames) {
  const phones = codeValues(contact, 'PHONE');
  const emails = codeValues(contact, 'EMAIL');
  const found = contactPhones(contact, fieldNames);
  const written = [found.phone, found.work, ...found.extra].filter(Boolean);
  const keys = uniq([
    ...dupKeys('contact', phoneText([...phones, ...written]), null, emails.join(','), null),
    ...innsOf(contact, fieldNames).map(inn => 'inn:' + inn),
  ]);
  return { keys, person: personKey(contact?.name), phones, emails };
}

// компания ОМА: ключи (телефоны из всех PHONE, почты из всех EMAIL, сайт из WEB, ИНН из полей с «ИНН» в названии),
// первый ИНН, телефоны, почты и сайт как в выгрузке — для записи
export function amoCompanyKeys(company, fieldNames) {
  const phones = codeValues(company, 'PHONE');
  const emails = codeValues(company, 'EMAIL');
  const site = codeValues(company, 'WEB')[0] ?? '';
  const inns = innsOf(company, fieldNames);
  const keys = uniq([
    ...dupKeys('company', phoneText(phones), null, emails.join(','), site),
    ...inns.map(inn => 'inn:' + inn),
  ]);
  return { keys, inn: inns[0] ?? '', phones, emails, site };
}
