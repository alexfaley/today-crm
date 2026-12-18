// Промежуточный формат совпадает с выгрузкой ОМА. Номера Битрикс24 уникальны только внутри
// портала и вида записи. Для примечаний (они же имена файлов) загрузчик разрешает только цифры.
import { createHash } from 'node:crypto';

export const key = (base, kind, id) => base.slice(8) + ':' + kind + ':' + id;
export const noteId = (...parts) =>
  '0' + BigInt('0x' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32));
export const unix = date => (date && Number.isFinite(Date.parse(date)) ? Math.floor(Date.parse(date) / 1000) : null);
export const person = r => [r.NAME, r.SECOND_NAME, r.LAST_NAME].filter(Boolean).join(' ');
export const userId = (base, id) => (Number(id) > 0 ? key(base, 'user', id) : null);
const list = value => (Array.isArray(value) ? value : value == null ? [] : [value]);
const links = (base, kind, id) => (Number(id) > 0 ? [{ id: key(base, kind, id) }] : []);

export function stage(r) {
  const meaning = r.SEMANTICS || r.EXTRA?.SEMANTICS;
  const kind =
    ['S', 'success'].includes(meaning) || (!meaning && /(^|:)WON$|^CONVERTED$/.test(r.STATUS_ID))
      ? 'won'
      : ['F', 'failure', 'apology'].includes(meaning) || (!meaning && /(^|:)LOSE$|^JUNK$/.test(r.STATUS_ID))
        ? 'lost'
        : 'active';
  return { id: r.STATUS_ID, name: r.NAME, sort: Number(r.SORT), color: r.COLOR || r.EXTRA?.COLOR, kind };
}

const types = new Map(
  Object.entries({
    string: 'text',
    double: 'numeric',
    integer: 'numeric',
    boolean: 'checkbox',
    date: 'date',
    datetime: 'text',
    url: 'url',
    enumeration: 'select',
  }),
);
const extras = {
  CURRENCY_ID: 'Валюта Битрикс24',
  OPPORTUNITY: 'Сумма Битрикс24',
  BEGINDATE: 'Дата начала Битрикс24',
  CLOSEDATE: 'Дата закрытия Битрикс24',
  DATE_CLOSED: 'Дата завершения лида Битрикс24',
};
export function fieldsOf(base, kind, fields) {
  const out = [];
  const names = new Set();
  function add(code, name, type, enums) {
    const title = String(name).slice(0, 120);
    const unique = names.has(title.toLowerCase()) ? title.slice(0, 70) + ' (' + code + ')' : title;
    names.add(unique.toLowerCase());
    out.push({ id: key(base, kind, code), name: unique, code, type, enums });
  }
  if (['deal', 'lead'].includes(kind))
    for (const [code, name] of Object.entries(extras))
      if (fields[code] || ['CURRENCY_ID', 'OPPORTUNITY'].includes(code)) add(code, name, 'text');
  for (const [code, f] of Object.entries(fields)) {
    if (!code.startsWith('UF_')) continue;
    const type = types.get(f.type);
    const many = f.isMultiple === true || f.isMultiple === 'Y';
    add(
      code,
      f.formLabel || f.listLabel || f.title || code,
      f.type === 'file' ? 'file' : !type || (many && type !== 'text') ? 'unsupported' : type,
      f.items?.map(i => ({ id: String(i.ID), value: i.VALUE })),
    );
  }
  return out;
}
export const supported = fields => fields.filter(f => !['file', 'unsupported'].includes(f.type));
const render = value => (typeof value === 'object' ? JSON.stringify(value) : String(value));

function custom(row, fields) {
  const custom_fields_values = [],
    files = [],
    fallback = [];
  const known = new Set();
  for (const f of fields) {
    known.add(f.code);
    const raw = list(row[f.code]).filter(x => x != null && x !== '');
    if (!raw.length) continue;
    if (f.type === 'file') {
      for (const entry of raw) {
        if (!entry || entry === '0') continue;
        const id = entry.id ?? entry.ID ?? entry;
        if (/^\d+$/.test(String(id)))
          files.push({ id, field: f.code, original_name: entry.name || f.name + ' #' + id });
        else fallback.push(f.name + ' — Битрикс24 не указал номер файла');
      }
      continue;
    }
    const values = raw.map(x => {
      if (f.enums?.length) return { value: f.enums?.find(e => e.id === String(x))?.value ?? render(x) };
      if (f.type === 'checkbox') return { value: [true, 1, '1', 'Y', 'true'].includes(x) };
      return { value: render(x) };
    });
    const text = values.map(v => v.value).join(', ');
    if (f.type === 'unsupported' || text.length > 2000) fallback.push(f.name + ' — ' + text);
    else custom_fields_values.push({ field_id: f.id, field_name: f.name, field_type: f.type, values });
  }
  for (const [code, v] of Object.entries(row))
    if (code.startsWith('UF_') && !known.has(code) && v != null && v !== '') fallback.push(code + ' — ' + render(v));
  return { custom_fields_values, files, fallback };
}

export function record(base, kind, r, fields, sources) {
  const item = {
    id: key(base, kind, r.ID),
    remoteId: r.ID,
    kind,
    created_at: unix(r.DATE_CREATE),
    updated_at: unix(r.DATE_MODIFY),
    responsible_user_id: userId(base, r.ASSIGNED_BY_ID),
    created_by: userId(base, r.CREATED_BY_ID),
    _embedded: { companies: links(base, 'company', r.COMPANY_ID) },
    ...custom(kind === 'leadContact' ? {} : r, fields),
  };
  if (kind === 'deal' || kind === 'lead') {
    item.name = r.TITLE || (kind === 'lead' ? 'Лид ' : 'Сделка ') + r.ID;
    item.status_id = kind === 'deal' ? r.STAGE_ID : r.STATUS_ID;
    item.source = sources.get(r.SOURCE_ID) || r.SOURCE_ID || '';
    item.price = r.OPPORTUNITY;
    item.description = r.COMMENTS || '';
    item._embedded.contacts = links(base, 'contact', r.CONTACT_ID);
    if (kind === 'lead' && !item._embedded.contacts.length && (person(r) || r.PHONE?.length || r.EMAIL?.length)) {
      item.contact = record(base, 'leadContact', r, []);
      item._embedded.contacts = [{ id: item.contact.id }];
    }
  } else {
    item.name = kind === 'company' ? r.TITLE : person(r) || r.TITLE;
    for (const code of ['PHONE', 'EMAIL', 'WEB', 'ADDRESS', 'POSITION']) {
      const values = list(code === 'POSITION' ? r.POST : r[code]).map(v => ({
        value: v.VALUE ?? v,
        enum_code: v.VALUE_TYPE === 'MOBILE' ? 'MOB' : v.VALUE_TYPE,
      }));
      if (values.length) item.custom_fields_values.push({ field_code: code, values });
    }
    if (r.COMMENTS && kind !== 'leadContact') item.fallback.push(r.COMMENTS);
  }
  return item;
}

export function addNotes(notes, item, kind, id, text, by, at, files = []) {
  const common = { entity_id: item.id, created_by: by, created_at: at };
  // Одно примечание в CRM вмещает 10 000 символов. Сохраняем и хвост длинных полей.
  const chars = Array.from(String(text || '').trim());
  for (let i = 0; i < chars.length; i += 10000)
    notes.push({
      ...common,
      id: noteId(item.id, kind, id, i),
      note_type: 'common',
      params: { text: chars.slice(i, i + 10000).join('') },
    });
  for (const f of files)
    notes.push({ ...common, id: noteId(item.id, kind, id, 'file', f.field, f.id), note_type: 'attachment', params: f });
}

export function activity(base, item, a, notes, tasks, taskIds) {
  const at = unix(a.CREATED || a.START_TIME);
  const by = userId(base, a.AUTHOR_ID || a.RESPONSIBLE_ID);
  const text = [a.SUBJECT, a.DESCRIPTION].filter(Boolean).join('\n');
  if ([2, 4].includes(Number(a.TYPE_ID))) {
    const type = Number(a.TYPE_ID) === 2 ? 'call' : 'email';
    notes.push({
      id: noteId(item.id, 'activity', a.ID),
      entity_id: item.id,
      created_at: at,
      created_by: by,
      note_type: type + (Number(a.DIRECTION) === 1 ? '_in' : '_out'),
      params: { text: text || (type === 'call' ? 'Звонок' : 'Письмо') },
    });
    return;
  }
  if ((Number(a.TYPE_ID) === 3 || a.PROVIDER_ID === 'TASKS') && taskIds.has(String(a.ASSOCIATED_ENTITY_ID))) return;
  tasks.push({
    id: key(base, 'activity', a.ID) + ':' + item.id,
    entity_type: 'leads',
    entity_id: item.id,
    text: text || 'Дело',
    task_type_id: 1,
    complete_till: unix(a.DEADLINE || a.END_TIME),
    is_completed: a.COMPLETED === 'Y',
    updated_at: unix(a.LAST_UPDATED || a.END_TIME) || at,
    created_at: at,
    created_by: by,
    responsible_user_id: userId(base, a.RESPONSIBLE_ID),
  });
}
export function task(base, item, t) {
  return {
    id: key(base, 'task', t.id) + ':' + item.id,
    entity_type: 'leads',
    entity_id: item.id,
    task_type_id: 2,
    text: [t.title, t.description].filter(Boolean).join('\n'),
    complete_till: unix(t.deadline),
    is_completed: Number(t.status) === 5,
    updated_at: unix(t.closedDate || t.changedDate || t.createdDate),
    created_at: unix(t.createdDate),
    created_by: userId(base, t.createdBy),
    responsible_user_id: userId(base, t.responsibleId),
  };
}
