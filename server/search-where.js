// today CRM: «где нашлось» в подсказках поиска. Запись показана в выдаче, но совпало не её название —
// ответ несёт поле и кусок текста с совпавшим словом: found { field, label?, text }. Считается только для записей,
// которые попали в ответ (≤ 8 в быстром окне, до 50 на странице), по их собственным полям, без обращения к индексу.
// Видимость: поля берутся с теми же правилами, что и строки индекса, — телефон, почта, рабочий телефон и свои поля-
// мессенджеры только у роли с see.contact_details, прочий текст проходит maskDetails, как в ответе (present.js).
// Названия полей отдаёт ключ (field): подписи — в словарях интерфейса (src/SearchSuggest.jsx); у своего поля
// (field: 'custom') подпись — его имя, label.
import { MESSENGER_FIELD, maskDetails } from '../src/contact-details.js';
import { anchored, indexText, searchNorm } from './search-index.js';
import { searchTypesFor } from './access/present.js';

// поля записи по порядку предпочтения; details — только с see.contact_details
const FIELDS = {
  contact: [
    { key: 'position' },
    { key: 'tags' },
    { key: 'phone', details: true },
    { key: 'work_phone', details: true },
    { key: 'email', details: true },
    { key: 'email2', details: true },
    { key: 'email3', details: true },
  ],
  company: [
    { key: 'website' },
    { key: 'address' },
    { key: 'tags' },
    { key: 'phone', details: true },
    { key: 'email', details: true },
    { key: 'email2', details: true },
    { key: 'email3', details: true },
  ],
  deal: [{ key: 'source' }, { key: 'tags' }],
};
const TABLE = { contact: 'contacts', company: 'companies', deal: 'deals' };
const SNIPPET_BEFORE = 24,
  SNIPPET_AFTER = 48;

const esc = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const plainWords = text => text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// какие слова запроса есть в тексте и каким вариантом: { count, variant } — вариант первого найденного слова
function score(value, words) {
  const line = indexText([value]);
  let count = 0,
    variant = '';
  for (const variants of words) {
    const hit = variants.find(v => line.includes(anchored(v)));
    if (hit === undefined) continue;
    count++;
    variant ||= hit;
  }
  return { count, variant };
}

// кусок текста вокруг совпавшего слова; нет точного места (слитный вариант «экоферма» у «Эко-Ферма») — начало текста
export function snippet(value, variant) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  const low = searchNorm(text);
  const tokens = plainWords(searchNorm(variant)).split(' ').filter(Boolean);
  let at = 0,
    len = 0;
  if (tokens.length && low.length === text.length) {
    const numeric = /^[\d\s+()\-.]+$/.test(variant);
    const re = new RegExp(`${numeric ? '' : '(?<![\\p{L}\\p{N}])'}${tokens.map(esc).join('[^\\p{L}\\p{N}]+')}`, 'u');
    const m = re.exec(low);
    if (m) ((at = m.index), (len = m[0].length));
  }
  const from = Math.max(0, at - SNIPPET_BEFORE),
    to = Math.min(text.length, at + len + SNIPPET_AFTER);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).trim()}${to < text.length ? '…' : ''}`;
}

// rows — строки выдачи вида kind ('contact' | 'company' | 'deal'); sq — разобранный запрос (с вариантами и опечатками).
// Возвращает Map: id записи → found. Нет записи в Map — совпало в названии (или пояснение уже есть у сделки)
export function describeFound(db, vis, kind, rows, sq) {
  const out = new Map();
  if (!rows.length || !sq.words.length) return out;
  const details = searchTypesFor(vis, kind, { texts: false }).some(type => type.endsWith('_details'));
  const hiddenIds = new Set((Array.isArray(vis.hiddenFields) ? vis.hiddenFields : []).map(String));
  const ids = JSON.stringify(rows.map(row => row.id));
  const fields = FIELDS[kind].filter(f => details || !f.details);
  const records = db
    .prepare(
      `SELECT id,name,${fields.map(f => f.key).join(',')} FROM ${TABLE[kind]} WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(ids);
  const customs = new Map();
  for (const v of db
    .prepare(
      `SELECT v.entity_id,f.id field_id,f.name,v.value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id
       WHERE f.entity_type=? AND v.entity_id IN (SELECT value FROM json_each(?)) AND v.value<>'' ORDER BY f.sort_order,f.id`,
    )
    .all(kind, ids)) {
    if (!details && (MESSENGER_FIELD.test(v.name) || hiddenIds.has(String(v.field_id)))) continue;
    (customs.get(v.entity_id) ?? customs.set(v.entity_id, []).get(v.entity_id)).push(v);
  }
  const rowsById = new Map(rows.map(row => [row.id, row]));
  const shown = text => (details ? text : maskDetails(text));
  for (const record of records) {
    const row = rowsById.get(record.id);
    // сделка, найденная по компании или контакту, уже подписана («по компании: …»)
    if (kind === 'deal' && row?.match_by && row.match_by !== 'deal') continue;
    const name = kind === 'deal' ? record.name : maskDetails(record.name);
    if (name && score(name, sq.words).count === sq.words.length) continue;
    const candidates = [
      ...fields.map(f => ({ field: f.key, value: record[f.key] })),
      ...(customs.get(record.id) ?? []).map(v => ({ field: 'custom', label: v.name, value: v.value })),
      ...(kind === 'contact' && row?.company_name ? [{ field: 'company', value: row.company_name }] : []),
    ];
    let best = null;
    for (const c of candidates) {
      const value = shown(String(c.value ?? ''));
      if (!value.trim()) continue;
      const s = score(value, sq.words);
      if (s.count > (best?.count ?? 0)) best = { ...c, value, ...s };
    }
    if (best)
      out.set(record.id, {
        field: best.field,
        ...(best.label ? { label: best.label } : {}),
        text: snippet(best.value, best.variant),
      });
  }
  return out;
}
