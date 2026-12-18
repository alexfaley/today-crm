// Переезд из ОМА, перенос воронки, часть 1: сотрудники, свои поля, компании, контакты.
// Порт части tools/import/amo_load.py (там же правила полей и «дописать пустое»):
//   - сотрудники по settings.users: { <id в ОМА>: { mode: 'user'|'create'|'me', userId?, roleId? } }. 'create' — учётка
//     с именем и почтой из ОМА, ролью roleId, иначе встроенной ролью менеджера (builtin='manager'), в старых базах —
//     «Сотрудник»; случайным паролем (войти нельзя, пока администратор не задаст
//     пароль) и строкой в журнале действий; почта уже есть в CRM — берётся тот сотрудник. Сотрудник ОМА без выбора —
//     ответственным ставится ownerId;
//   - компания и контакт: уже перенесён (migration_map) и жив → взять, дописать пустое; иначе совпал по ключам защиты
//     от дублей (ctx.index, тот же KeyIndex, что у плана) → склейка; иначе новая запись. Контакт без телефона и почты
//     ключей не имеет и склеивается только через карту;
//   - склейка: пустые поля карточки заполняются, новые телефоны — в пустые phone/work_phone, остальные через «, »
//     в work_phone (у компании — в phone), почты — appendEmails; своё поле: пустое заполняется, разное — остаётся у
//     карточки, значение ОМА уходит в added.fields. Примечаний перенос не пишет;
//   - телефон, почта, сайт или ИНН из ОМА, которые база уже держит за другой записью (совпало несколько карточек), не
//     дописываются: иначе триггер защиты от дублей отменил бы перенос воронки. Проверка — та же, что у триггера
//     (entity_keys, исключение «общий офис»). Молча они не теряются: идут в added.skipped { phones, emails, website,
//     inn } записи склейки (у уже перенесённой записи — только если у неё есть запись склейки в этом задании).
//     Разрешённых дублей (allowingDuplicates, duplicate_ok) перенос не ставит.
// Пишет migration_map (user, field, company, contact) и migration_merges: одна строка на карточку CRM, которая в этом
// задании приняла хотя бы одну запись ОМА; src_ids — все записи ОМА этого задания, ставшие этой карточкой (и та, из
// которой она заведена), копятся между воронками задания.
// Работает внутри транзакции вызывающего (поток записи). server/core.js не импортирует: он открывает основную
// базу при загрузке.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { NOT_GUEST_SQL, roleAssignError } from '../access/policy.js';
import { hashPassword } from '../password.js';
import { appendEmails, emailKeys, emailsOf, personKey, phoneKeys, siteKey } from '../duplicates.js';
import { dupInn, isInnField } from '../duplicate-guard.js';
import { mapGet, mapSet } from './jobs.js';
import { amoCompanyKeys, amoContactKeys } from './match.js';
import { contactPhones } from './phones.js';

// записи ОМА одной склеенной карточки в задании; по индексу idx_migration_map_crm (jobs.js, tests/query-plans.test.js)
export const MERGE_SRC_SQL =
  'SELECT src_id FROM migration_map WHERE kind=? AND crm_id=? AND job_id=? ORDER BY CAST(src_id AS INTEGER),src_id';

export const DEFAULT_MEMBER_ROLE = 'Сотрудник';
const TRACKING = 'tracking_data';
// встроенные поля ОМА: у CRM для них свои колонки, своих полей не заводим
const BUILTIN = { contacts: ['POSITION', 'PHONE', 'EMAIL'], companies: ['PHONE', 'EMAIL', 'WEB', 'ADDRESS'] };
const ENTITY = { leads: 'deal', contacts: 'contact', companies: 'company' };
export const TYPE_MAP = {
  text: 'text',
  textarea: 'text',
  multitext: 'text',
  numeric: 'number',
  date: 'date',
  birthday: 'date',
  date_time: 'date',
  url: 'url',
  select: 'select',
  multiselect: 'select',
  radiobutton: 'select',
  checkbox: 'select',
  streetaddress: 'text',
  smart_address: 'text',
  legal_entity: 'text',
};
const TABLE = { contact: 'contacts', company: 'companies' };

// обрезка по символам, как срез строки в Python
const cut = (text, n) =>
  Array.from(String(text ?? ''))
    .slice(0, n)
    .join('');
const blank = value => String(value ?? '').trim() === '';
// включённый сотрудник, не гость: только ему переезд отдаёт сделки, контакты и задачи (как mayAssignOwner в CRM)
const ENABLED_STAFF = `SELECT 1 FROM users u WHERE u.id=? AND u.disabled_at IS NULL
  AND (u.access_until IS NULL OR u.access_until>?) AND ${NOT_GUEST_SQL}`;
const enabledStaff = (db, id) => !!db.prepare(ENABLED_STAFF).get(id, Math.floor(Date.now() / 1000));

// время ОМА (unix-секунды) → «ГГГГ-ММ-ДД ЧЧ:ММ:СС» UTC, как ts() в amo_load.py
export function ts(unix) {
  if (unix === null || unix === undefined || unix === 0 || unix === '') return null;
  return new Date(Number(unix) * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

export const tagsOf = item => cut((item?._embedded?.tags ?? []).map(t => t.name).join(','), 1000);

// значение поля ОМА строкой, как field_value() в amo_load.py: дата — по Москве, флажок — «да»/«нет», несколько — через «, »
export function fieldValue(f, type) {
  const values = (f?.values ?? []).filter(v => v?.value !== null && v?.value !== undefined && v?.value !== '');
  if (!values.length) return '';
  if (type === 'date') {
    const v = values[0].value;
    return /^\d+$/.test(String(v).replace(/^-+/, ''))
      ? new Date((Number(v) + 3 * 3600) * 1000).toISOString().slice(0, 10)
      : String(v).slice(0, 10);
  }
  if (f.field_type === 'checkbox') return [true, 1, '1', 'true'].includes(values[0].value) ? 'да' : 'нет';
  return values.map(v => String(v.value).trim()).join(', ');
}

const readExport = (dir, name, fallback) => {
  const file = path.join(dir, `${name}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
};

// ── сотрудники ──
function createUser(db, amo, srcId, roleId, ownerId, source) {
  const email = String(amo?.email ?? '')
    .trim()
    .toLowerCase();
  if (!email.includes('@'))
    throw new Error(`У сотрудника ${source} #${srcId} нет почты: учётку не завести, выберите сотрудника CRM`);
  // почта уже есть в CRM: берётся тот же сотрудник, только включённый и не гость. Гостю или отключённому учётка ОМА
  // не достаётся: иначе сделки ушли бы человеку снаружи команды (или тому, кто не войдёт), а воронка открылась бы гостю
  const found = db.prepare('SELECT id FROM users WHERE lower(email)=?').pluck().get(email);
  if (found) {
    if (!enabledStaff(db, found))
      throw new Error(
        `Почта ${email} (сотрудник ${source} #${srcId}) в CRM у гостя или отключённого сотрудника: выберите сотрудника CRM вручную`,
      );
    return found;
  }
  const chosen = roleId !== null && roleId !== undefined;
  // по умолчанию — встроенная роль менеджера (есть в любой CRM с ролями), в старых базах без неё — «Сотрудник»
  const role = chosen
    ? db.prepare('SELECT * FROM roles WHERE id=?').get(roleId)
    : (db.prepare("SELECT * FROM roles WHERE builtin='manager' ORDER BY id LIMIT 1").get() ??
      db.prepare('SELECT * FROM roles WHERE name=?').get(DEFAULT_MEMBER_ROLE));
  if (!role)
    throw new Error(
      chosen
        ? `Роли #${roleId} нет в CRM (сотрудник ${email})`
        : `Роли «${DEFAULT_MEMBER_ROLE}» нет в CRM, встроенной роли менеджера тоже: выберите роль для новых учёток (сотрудник ${email})`,
    );
  const roleError = roleAssignError(role);
  if (roleError) throw new Error(`Сотрудник ${email}, роль «${role.name}»: ${roleError}`);
  const name = cut(String(amo.name ?? '').trim() || email, 120);
  const id = Number(
    db
      .prepare('INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,?)')
      // случайный пароль: его никто не знает, вход закрыт, пока администратор не задаст свой
      .run(name, email, hashPassword(randomBytes(32).toString('hex')), role.id).lastInsertRowid,
  );
  // как journal() в server/routes/users.js (accessEvent из server/core.js), строкой напрямую: тут нет запроса, а core.js
  // при загрузке открывает основную базу
  db.prepare(
    'INSERT INTO access_activity (target_type,target_id,target_name,user_id,event,via) VALUES (?,?,?,?,?,NULL)',
  ).run('user', id, name, ownerId ?? null, `${name}: добавлен в CRM с ролью «${role.name}» при переезде из ${source}`);
  return id;
}

function loadUsers(db, { jobId, ownerId, settings, amoUsers }) {
  const users = new Map();
  const byId = new Map(amoUsers.map(u => [String(u.id), u]));
  for (const [srcId, choice] of Object.entries(settings?.users ?? {})) {
    const source = srcId.includes(':user:') ? 'Битрикс24' : 'ОМА';
    let id;
    if (choice?.mode === 'me') id = ownerId ?? null;
    else if (choice?.mode === 'user') {
      id = Number(choice.userId);
      if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(id))
        throw new Error(`Сотрудника #${choice.userId} нет в CRM (сотрудник ${source} #${srcId})`);
      if (!enabledStaff(db, id))
        throw new Error(
          `Сотрудник CRM #${id} отключён или гость: сделки ему не переносятся (сотрудник ${source} #${srcId})`,
        );
    } else if (choice?.mode === 'create') id = createUser(db, byId.get(srcId), srcId, choice.roleId, ownerId, source);
    else throw new Error(`Не выбрано, кем стать сотруднику ${source} #${srcId}`);
    users.set(srcId, id);
    if (id !== null) mapSet(db, 'user', srcId, id, { jobId });
  }
  return users;
}

// ── свои поля: по имени без учёта регистра, как в amo_load.py ──
function loadFields(db, jobId, customFields) {
  const fields = new Map(); // id поля ОМА → { id, type, entity, name }
  const insert = db.prepare(
    'INSERT INTO custom_fields (entity_type,name,field_type,options_json,sort_order) VALUES (?,?,?,?,?)',
  );
  for (const [ent, list] of Object.entries(customFields ?? {})) {
    const entity = ENTITY[ent];
    if (!entity) continue;
    const existing = new Map();
    for (const row of db.prepare('SELECT id,name FROM custom_fields WHERE entity_type=? ORDER BY id').all(entity)) {
      const key = row.name.toLowerCase();
      if (!existing.has(key)) existing.set(key, row);
    }
    const sorted = [...(list ?? [])].sort((a, b) => (a.sort || 0) - (b.sort || 0));
    sorted.forEach((f, i) => {
      if (f.type === TRACKING || (BUILTIN[ent] ?? []).includes(f.code ?? '')) return;
      const type = TYPE_MAP[f.type] ?? 'text';
      let options = type === 'select' ? (f.enums ?? []).map(e => e.value) : [];
      if (f.type === 'checkbox') options = ['да', 'нет'];
      const name = cut(String(f.name ?? '').trim(), 120);
      let row = existing.get(name.toLowerCase());
      if (!row) {
        row = { id: Number(insert.run(entity, name, type, JSON.stringify(options), i).lastInsertRowid), name };
        existing.set(name.toLowerCase(), row);
      }
      fields.set(String(f.id), { id: row.id, type, entity, name: row.name });
      mapSet(db, 'field', f.id, row.id, { jobId });
    });
  }
  return fields;
}

// свои поля записи ОМА: [{ field, value }] и встроенные по коду { PHONE: '…', … }
function valuesOf(item, fields) {
  const own = [];
  const builtin = {};
  for (const f of item?.custom_fields_values ?? []) {
    const field = fields.get(String(f.field_id));
    if (field) {
      const value = cut(fieldValue(f, field.type), 2000);
      if (value) own.push({ field, value });
    } else if (f.field_code) builtin[f.field_code] = fieldValue(f, 'text');
  }
  return { own, builtin };
}

export function loadPeople(db, ctx) {
  const { jobId, ownerId = null, exportDir, settings = {}, index } = ctx;
  const read = (name, fallback) => readExport(exportDir, name, fallback);
  const customFields = read('custom_fields', {});
  const users = loadUsers(db, { jobId, ownerId, settings, amoUsers: read('users', []) });
  const fields = loadFields(db, jobId, customFields);
  const fieldNames = ent => new Map((customFields[ent] ?? []).map(f => [f.id, f.name]));
  const holder = src => (src !== null && src !== undefined && users.get(String(src))) || ownerId || null;
  const stats = {
    created: { company: 0, contact: 0 },
    merged: { company: 0, contact: 0 },
    reused: { company: 0, contact: 0 },
  };
  const touched = new Map(); // `${kind}:${crmId}` → { kind, crmId, reason, added }

  const aliveStmt = Object.fromEntries(
    Object.entries(TABLE).map(([kind, table]) => [
      kind,
      db.prepare(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL`),
    ]),
  );
  const aliveRow = (kind, id) => (id === undefined || id === null ? null : (aliveStmt[kind].get(id) ?? null));
  // ключи, которые база держит за другой записью: та же проверка, что у триггера (исключение «общий офис» у контакта)
  const takenStmt = db.prepare(
    `SELECT 1 FROM entity_keys k WHERE k.kind=@kind AND k.key IN (SELECT value FROM json_each(@keys)) AND k.entity_id<>@id
       AND NOT (@company IS NOT NULL AND k.company_id=@company AND k.person<>@person) LIMIT 1`,
  );
  const taken = (kind, keys, row, office = true) =>
    keys.length > 0 &&
    !!takenStmt.get({
      kind,
      keys: JSON.stringify(keys),
      id: row.id,
      company: office && kind === 'contact' ? (row.company_id ?? null) : null,
      person: personKey(row.name),
    });
  const phoneTaken = (kind, row, value) =>
    taken(
      kind,
      phoneKeys(value).map(k => 'phone:' + k),
      row,
    );
  const emailTaken = (kind, row, value) =>
    taken(
      kind,
      emailKeys(value).map(k => 'email:' + k),
      row,
    );

  // что записала склейка: phones, emails, fields — дописанное; skipped — значения ОМА, которые база держит за другой записью
  const newLog = () => ({
    phones: [],
    emails: [],
    fields: [],
    skipped: { phones: [], emails: [], website: [], inn: [] },
  });
  const joinLogs = (into, from) => {
    for (const part of ['phones', 'emails', 'fields']) into[part].push(...(from?.[part] ?? []));
    for (const part of Object.keys(into.skipped)) into.skipped[part].push(...(from?.skipped?.[part] ?? []));
    return into;
  };
  const hasSkipped = log => Object.values(log.skipped).some(list => list.length > 0);

  // своё поле: пустое заполняется (ИНН, который база держит за другой записью, — в log.skipped.inn); разное — в
  // log.fields, если record (склейка; у уже перенесённой записи разное не пишется)
  const current = db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').pluck();
  const fill = db.prepare(
    `INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)
       ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value WHERE trim(custom_field_values.value)=''`,
  );
  const put = db.prepare('INSERT OR REPLACE INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)');
  const fillCustom = (row, kind, own, log, srcId, record) => {
    for (const { field, value } of own) {
      const have = current.get(field.id, row.id);
      const innTaken = isInnField(field.name) && dupInn(value) && taken(kind, ['inn:' + dupInn(value)], row, false);
      if (blank(have) && innTaken) log.skipped.inn.push(value);
      else if (blank(have)) fill.run(field.id, row.id, value);
      else if (record && String(have).trim() !== value.trim())
        log.fields.push({ fieldId: field.id, name: field.name, value, srcId });
    }
  };
  const writeCustom = (id, own) => {
    for (const { field, value } of own) put.run(field.id, id, value);
  };
  const update = (kind, id, set) => {
    const cols = Object.keys(set);
    if (cols.length)
      db.prepare(`UPDATE ${TABLE[kind]} SET ${cols.map(c => `${c}=@${c}`).join(',')} WHERE id=@id`).run({ ...set, id });
  };
  // новые почты карточки (без тех, что база держит за другой записью): поля «Почта», «Почта 2», «Почта 3»
  const mergeEmails = (kind, row, emails, set, log, record) => {
    const have = new Set(emailKeys(emailsOf(row)));
    const fresh = [];
    for (const email of emails) {
      const keys = emailKeys(email);
      if (!keys.length || keys.every(k => have.has(k))) continue;
      if (emailTaken(kind, row, email)) {
        log.skipped.emails.push(email);
        continue;
      }
      keys.forEach(k => have.add(k));
      fresh.push(email);
    }
    if (!fresh.length) return;
    const next = appendEmails(row, fresh);
    for (const col of ['email', 'email2', 'email3']) if (next[col] !== (row[col] ?? '')) set[col] = next[col];
    if (record) log.emails.push(...fresh);
  };
  // номера ОМА, которых у карточки нет: [номер, своё поле]; поле занято — в другое пустое, иначе через «, » в последнее
  const mergePhones = (kind, row, phones, set, log) => {
    const cols = kind === 'contact' ? ['phone', 'work_phone'] : ['phone'];
    const cur = Object.fromEntries(cols.map(c => [c, row[c] ?? '']));
    const have = new Set(cols.flatMap(c => phoneKeys(cur[c])));
    for (const [value, slot] of phones) {
      if (!value) continue;
      const keys = phoneKeys(value);
      const known = keys.length ? keys.every(k => have.has(k)) : cols.some(c => cur[c].includes(value));
      if (known) continue;
      if (phoneTaken(kind, row, value)) {
        log.skipped.phones.push(value);
        continue;
      }
      keys.forEach(k => have.add(k));
      const col = [slot, ...cols].find(c => c && blank(cur[c]));
      const last = cols[cols.length - 1];
      if (col) cur[col] = value;
      else cur[last] = `${cur[last]}, ${value}`;
      log.phones.push(value);
    }
    for (const c of cols) if (cur[c] !== (row[c] ?? '')) set[c] = cur[c];
  };
  // уже перенесённое: только пустые колонки, значениями, которые получила бы новая запись (как --reuse в amo_load.py)
  const siteTaken = (kind, row, value) => !!siteKey(value) && taken(kind, ['site:' + siteKey(value)], row);
  const fillEmpty = (kind, row, incoming, set, log) => {
    for (const [col, value] of Object.entries(incoming.columns)) {
      if (!blank(row[col]) || blank(value)) continue;
      if (col === 'website' && siteTaken(kind, row, value)) {
        log.skipped.website.push(value);
        continue;
      }
      if (col === 'phone' || col === 'work_phone') {
        const parts = value.split(', ');
        const busy = parts.filter(part => phoneTaken(kind, row, part));
        log.skipped.phones.push(...busy);
        const free = parts.filter(part => !busy.includes(part)).join(', ');
        if (free) set[col] = free;
      } else set[col] = value;
    }
    if (blank(emailsOf(row))) mergeEmails(kind, row, incoming.emails, set, log, false);
  };
  const mergeInto = (kind, row, incoming, log) => {
    const set = {};
    for (const [col, value] of Object.entries(incoming.columns))
      if (!['phone', 'work_phone'].includes(col) && blank(row[col]) && !blank(value)) {
        if (col === 'website' && siteTaken(kind, row, value)) log.skipped.website.push(value);
        else set[col] = value;
      }
    mergePhones(kind, row, incoming.phones, set, log);
    mergeEmails(kind, row, incoming.emails, set, log, true);
    return set;
  };

  const noteMerge = (kind, crmId, reason, log) => {
    const key = `${kind}:${crmId}`;
    if (!touched.has(key)) touched.set(key, { kind, crmId, reason, added: newLog() });
    joinLogs(touched.get(key).added, log);
  };

  const existingMerge = db.prepare(
    'SELECT rowid,reason,added_json FROM migration_merges WHERE job_id=? AND kind=? AND crm_id=? LIMIT 1',
  );

  // одна запись ОМА: карта → склейка → новая
  function place(kind, item, { keysInfo, incoming, own, insert, extra = {} }) {
    const srcId = String(item.id);
    const mapped = aliveRow(kind, mapGet(db, kind, srcId));
    if (mapped) {
      const set = {};
      const log = newLog();
      for (const [col, value] of Object.entries(extra)) if (mapped[col] == null && value != null) set[col] = value;
      fillEmpty(kind, { ...mapped, ...set }, incoming, set, log);
      update(kind, mapped.id, set);
      fillCustom(mapped, kind, own, log, srcId, false);
      // пропущенное у уже перенесённой записи — в её запись склейки этого задания, если такая есть
      if (hasSkipped(log) && (touched.has(`${kind}:${mapped.id}`) || existingMerge.get(jobId, kind, mapped.id)))
        noteMerge(kind, mapped.id, null, { skipped: log.skipped });
      index.add(kind, mapped.id, {
        ...keysInfo,
        companyId: set.company_id ?? mapped.company_id ?? null,
        person: personKey(mapped.name),
      });
      stats.reused[kind]++;
      return mapped.id;
    }
    const hit = index.find(kind, keysInfo);
    const target = hit && aliveRow(kind, hit.id);
    if (target) {
      const added = newLog();
      const set = {};
      for (const [col, value] of Object.entries(extra)) if (target[col] == null && value != null) set[col] = value;
      const row = { ...target, ...set }; // компания, если её не было, — уже для проверки «общий офис»
      Object.assign(set, mergeInto(kind, row, incoming, added));
      update(kind, target.id, set);
      fillCustom({ ...target, ...set }, kind, own, added, srcId, true);
      mapSet(db, kind, srcId, target.id, { jobId, merged: 1, reason: hit.reason });
      noteMerge(kind, target.id, hit.reason, added);
      index.add(kind, target.id, { ...keysInfo, companyId: row.company_id ?? null, person: personKey(target.name) });
      stats.merged[kind]++;
      return target.id;
    }
    const id = insert();
    writeCustom(id, own);
    mapSet(db, kind, srcId, id, { jobId });
    index.add(kind, id, keysInfo);
    stats.created[kind]++;
    return id;
  }

  // ── компании ──
  const companies = new Map();
  const companyFields = fieldNames('companies');
  const insertCompany = db.prepare(
    `INSERT INTO companies (name,owner_id,tags,created_at,phone,email,email2,email3,website,address)
     VALUES (@name,@owner,@tags,COALESCE(@created,CURRENT_TIMESTAMP),@phone,@email,@email2,@email3,@website,@address)`,
  );
  for (const c of read('companies', [])) {
    const { own, builtin } = valuesOf(c, fields);
    const keysInfo = amoCompanyKeys(c, companyFields);
    const emails = keysInfo.emails.map(e => cut(e.trim(), 254)).filter(Boolean);
    const columns = {
      phone: cut(builtin.PHONE ?? '', 255),
      website: cut(builtin.WEB ?? '', 255),
      address: cut(builtin.ADDRESS ?? '', 1000),
    };
    const owner = holder(c.responsible_user_id);
    const id = place('company', c, {
      keysInfo,
      own,
      incoming: { columns, emails, phones: keysInfo.phones.map(p => [p.trim(), 'phone']) },
      extra: { owner_id: owner },
      insert: () =>
        Number(
          insertCompany.run({
            name: cut(c.name || 'Без названия', 255),
            owner,
            tags: tagsOf(c),
            created: ts(c.created_at),
            ...columns,
            ...appendEmails({}, emails),
          }).lastInsertRowid,
        ),
    });
    companies.set(String(c.id), id);
  }
  const companyOf = src => {
    if (src === undefined || src === null) return null;
    return companies.get(String(src)) ?? aliveRow('company', mapGet(db, 'company', src))?.id ?? null;
  };

  // ── контакты ──
  const contacts = new Map();
  const contactFields = fieldNames('contacts');
  const mail = value =>
    cut(
      String(value ?? '')
        .replace(/\s+/g, '')
        .toLowerCase(),
      254,
    );
  const insertContact = db.prepare(
    `INSERT INTO contacts (name,company_id,owner_id,tags,created_at,phone,work_phone,email,email2,email3,position)
     VALUES (@name,@company,@owner,@tags,COALESCE(@created,CURRENT_TIMESTAMP),@phone,@work_phone,@email,@email2,@email3,
             @position)`,
  );
  for (const c of read('contacts', [])) {
    const { own, builtin } = valuesOf(c, fields);
    const comps = c._embedded?.companies ?? [];
    const companyId = comps.length ? companyOf(comps[0].id) : null;
    const name = cut(c.name || 'Без имени', 255);
    const keysInfo = { ...amoContactKeys(c, contactFields), companyId };
    const ph = contactPhones(c, contactFields);
    const emails = keysInfo.emails.map(mail).filter(Boolean);
    const columns = {
      phone: ph.phone,
      work_phone: [ph.work, ...ph.extra].filter(Boolean).join(', '),
      position: cut(builtin.POSITION ?? '', 255),
    };
    const owner = holder(c.responsible_user_id);
    const id = place('contact', c, {
      keysInfo,
      own,
      incoming: {
        columns,
        emails,
        phones: [[ph.phone, 'phone'], [ph.work, 'work_phone'], ...ph.extra.map(p => [p, null])],
      },
      extra: { company_id: companyId, owner_id: owner },
      insert: () =>
        Number(
          insertContact.run({
            name,
            company: companyId,
            owner,
            tags: tagsOf(c),
            created: ts(c.created_at),
            ...columns,
            ...appendEmails({}, emails),
          }).lastInsertRowid,
        ),
    });
    contacts.set(String(c.id), id);
  }

  // ── записи склеек: одна строка на карточку в задании ──
  const merges = [];
  const srcIdsOf = db.prepare(MERGE_SRC_SQL).pluck();
  for (const t of touched.values()) {
    const srcIds = srcIdsOf.all(t.kind, t.crmId, jobId);
    const old = existingMerge.get(jobId, t.kind, t.crmId);
    const added = joinLogs(joinLogs(newLog(), old ? JSON.parse(old.added_json) : {}), t.added);
    const reason = old?.reason ?? t.reason;
    if (old)
      db.prepare('UPDATE migration_merges SET src_ids_json=?,added_json=? WHERE rowid=?').run(
        JSON.stringify(srcIds),
        JSON.stringify(added),
        old.rowid,
      );
    else
      db.prepare(
        'INSERT INTO migration_merges (job_id,kind,crm_id,src_ids_json,reason,added_json) VALUES (?,?,?,?,?,?)',
      ).run(jobId, t.kind, t.crmId, JSON.stringify(srcIds), reason, JSON.stringify(added));
    merges.push({ kind: t.kind, crmId: t.crmId, srcIds, reason, added });
  }

  return { users, fields, companies, contacts, merges, stats };
}
