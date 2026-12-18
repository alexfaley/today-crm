#!/usr/bin/env node
// today CRM: разовая склейка накопленных дублей (склеивает все найденные дубли).
//
// Группы — по правилу защиты: у контактов общий телефон или почта (общий номер офиса — одна компания, разные имена —
// не дубль), у компаний общий ИНН, телефон, почта или сайт; совпадение только названия не склеивается, пары с отметкой
// «это разные» тоже. Сначала компании, потом контакты: после склейки компаний общий номер офиса виден точнее.
// Главная запись — с наибольшим числом сделок, при равенстве старшая. Её значения остаются, пустые поля и пустые
// дополнительные поля дополняются из вторых; телефоны вторых — в «Рабочий» (если пуст) или через запятую, почты —
// в пустые «Почту 2» и «Почту 3» (четвёртая и дальше через запятую в «Почте 3»). Склейка идёт тем же слиянием, что кнопка «Объединить»: вторые записи в корзину,
// сделки, задачи, файлы к главной, откат — «История объединений» (30 дней).
//
// Запуск: сначала копия базы (deploy/backup.sh), потом
//   node scripts/merge-duplicates.mjs                     — только отчёт: всё делается и откатывается, база не меняется
//   node scripts/merge-duplicates.mjs --apply --user <id> — склеить; id — сотрудник, от чьего имени запись в карточках
// В контейнере: docker compose -f compose.today.yaml exec -T app node scripts/merge-duplicates.mjs --apply --user 2
// База — DATABASE_PATH (как у сервера). Пробный отчёт гонять на копии: он держит запись в базе, пока считает.
import { pathToFileURL } from 'node:url';
import { createDb } from '../server/db.js';
import {
  createDuplicates,
  appendEmails,
  phoneKeys,
  emailKeys,
  emailsOf,
  innKey,
  siteKey,
  personKey,
  isInnField,
} from '../server/duplicates.js';
import { mergeDuplicate } from '../server/duplicate-guard.js';

const TABLE = { contact: 'contacts', company: 'companies' };

// ИНН записей: entity_id → [ключи]
function innsOf(db, kind) {
  const fields = db
    .prepare('SELECT id,name FROM custom_fields WHERE entity_type=?')
    .all(kind)
    .filter(field => isInnField(field.name))
    .map(field => field.id);
  const map = new Map();
  if (!fields.length) return map;
  for (const row of db
    .prepare('SELECT entity_id,value FROM custom_field_values WHERE field_id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(fields))) {
    const key = innKey(row.value);
    if (key) map.set(row.entity_id, [...new Set([...(map.get(row.entity_id) || []), key])]);
  }
  return map;
}

// группы дублей одного вида: [{ ids, reasons }]
export function cleanupGroups(db, kind) {
  const rows = db.prepare(`SELECT * FROM ${TABLE[kind]} WHERE deleted_at IS NULL ORDER BY id`).all();
  const byId = new Map(rows.map(row => [row.id, row]));
  const inns = innsOf(db, kind);
  const dismissed = new Set(
    db
      .prepare('SELECT a_id,b_id FROM duplicate_dismissals WHERE kind=?')
      .all(kind)
      .map(row => `${row.a_id}:${row.b_id}`),
  );
  const buckets = new Map();
  const add = (type, key, id) => {
    const bucket = buckets.get(`${type}:${key}`) || { type, ids: new Set() };
    bucket.ids.add(id);
    buckets.set(`${type}:${key}`, bucket);
  };
  for (const row of rows) {
    for (const key of [row.phone, kind === 'contact' ? row.work_phone : null].flatMap(phoneKeys))
      add('phone', key, row.id);
    for (const key of emailKeys(emailsOf(row))) add('email', key, row.id);
    for (const key of inns.get(row.id) || []) add('inn', key, row.id);
    if (kind === 'company' && siteKey(row.website)) add('site', siteKey(row.website), row.id);
  }
  const parent = new Map(rows.map(row => [row.id, row.id]));
  const find = id => {
    while (parent.get(id) !== id) {
      parent.set(id, parent.get(parent.get(id)));
      id = parent.get(id);
    }
    return id;
  };
  const pairs = [];
  for (const { type, ids } of buckets.values()) {
    const list = [...ids];
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const [a, b] = list[i] < list[j] ? [list[i], list[j]] : [list[j], list[i]];
        const [ra, rb] = [byId.get(a), byId.get(b)];
        const office =
          kind === 'contact' &&
          ra.company_id != null &&
          ra.company_id === rb.company_id &&
          personKey(ra.name) !== personKey(rb.name);
        if (office || dismissed.has(`${a}:${b}`)) continue;
        parent.set(find(a), find(b));
        pairs.push([a, type]);
      }
  }
  const groups = new Map();
  for (const row of rows) groups.set(find(row.id), [...(groups.get(find(row.id)) || []), row.id]);
  const why = new Map();
  for (const [id, type] of pairs) why.set(find(id), new Set([...(why.get(find(id)) || []), type]));
  return [...groups.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([root, ids]) => ({ ids, reasons: [...(why.get(root) || [])].sort() }));
}

// что получит главная запись: { targetId, sourceIds, values, custom }
export function mergePlan(db, kind, ids, fields) {
  const rows = ids.map(id => db.prepare(`SELECT * FROM ${TABLE[kind]} WHERE id=?`).get(id));
  const deals = db.prepare(
    kind === 'contact'
      ? `SELECT COUNT(DISTINCT d.id) FROM deals d LEFT JOIN deal_contacts dc ON dc.deal_id=d.id
         WHERE d.deleted_at IS NULL AND (d.contact_id=@id OR dc.contact_id=@id)`
      : 'SELECT COUNT(*) FROM deals WHERE deleted_at IS NULL AND company_id=@id',
  );
  const count = new Map(rows.map(row => [row.id, deals.pluck().get({ id: row.id })]));
  rows.sort((a, b) => count.get(b.id) - count.get(a.id) || a.id - b.id);
  const [target, ...sources] = rows;
  const empty = value => value == null || value === '';
  const values = Object.fromEntries(fields.map(field => [field, target[field] ?? null]));
  for (const field of fields)
    if (empty(values[field])) values[field] = sources.find(source => !empty(source[field]))?.[field] ?? values[field];

  const phones = new Set([values.phone, values.work_phone].flatMap(phoneKeys));
  for (const source of sources)
    for (const raw of [source.phone, source.work_phone]
      .filter(Boolean)
      .flatMap(text => String(text).split(/[,;/\n]+/))) {
      const keys = phoneKeys(raw);
      if (!keys.length || keys.every(key => phones.has(key))) continue;
      keys.forEach(key => phones.add(key));
      if (kind === 'contact' && empty(values.work_phone)) values.work_phone = raw.trim();
      else values.phone = [values.phone, raw.trim()].filter(Boolean).join(', ');
    }
  // почты: у главной остаются её три поля, почты вторых записей, которых у неё нет, ложатся в пустые «Почта 2» и «Почта 3»
  // (четвёртая и дальше — через запятую в «Почте 3»)
  Object.assign(
    values,
    appendEmails(
      target,
      sources.flatMap(source => [source.email, source.email2, source.email3]),
    ),
  );

  // дополнительные поля: пустые у главной — из первой второй записи, где есть
  const custom = {};
  const stored = db.prepare(
    "SELECT v.field_id,v.entity_id,v.value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id WHERE f.entity_type=? AND v.entity_id IN (SELECT value FROM json_each(?)) AND v.value<>''",
  );
  const all = stored.all(kind, JSON.stringify(ids));
  const has = new Set(all.filter(row => row.entity_id === target.id).map(row => row.field_id));
  for (const source of sources)
    for (const row of all.filter(item => item.entity_id === source.id))
      if (!has.has(row.field_id)) {
        has.add(row.field_id);
        custom[row.field_id] = row.value;
      }
  return { targetId: target.id, sourceIds: sources.map(source => source.id), values, custom };
}

// склейка одного вида; события в карточках пишутся от имени userId
export function mergeAll(db, kind, userId) {
  const duplicates = createDuplicates(db);
  const event = (type, id, user, text) =>
    db
      .prepare('INSERT INTO entity_activity (entity_type,entity_id,user_id,event,via) VALUES (?,?,?,?,NULL)')
      .run(type, id, user, text);
  const report = { kind, groups: 0, removed: 0, clash: [], reasons: {} };
  for (const group of cleanupGroups(db, kind)) {
    const plan = mergePlan(db, kind, group.ids, duplicates.FIELDS[kind]);
    const innFields = db
      .prepare('SELECT id,name FROM custom_fields WHERE entity_type=?')
      .all(kind)
      .filter(field => isInnField(field.name))
      .map(field => field.id);
    const inn = innFields.map(
      id =>
        plan.custom[id] ??
        db
          .prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?')
          .pluck()
          .get(id, plan.targetId) ??
        '',
    );
    const clash = mergeDuplicate(db, kind, [plan.targetId, ...plan.sourceIds], { ...plan.values, inn });
    if (clash) {
      report.clash.push({ ids: group.ids, with: clash.id ?? clash });
      continue;
    }
    duplicates.merge({ kind, ...plan, userId, event });
    report.groups++;
    report.removed += plan.sourceIds.length;
    const key = group.reasons.join('+');
    report.reasons[key] = (report.reasons[key] || 0) + 1;
  }
  return report;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const userId = Number(args[args.indexOf('--user') + 1]) || null;
  const db = createDb();
  db.pragma('busy_timeout = 10000');
  if (apply && !db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) {
    console.error('Укажите сотрудника: --user <id>');
    process.exit(1);
  }
  const live = table => db.prepare(`SELECT COUNT(*) FROM ${table} WHERE deleted_at IS NULL`).pluck().get();
  const before = { contacts: live('contacts'), companies: live('companies'), deals: live('deals') };
  const reports = [];
  const run = db.transaction(() => {
    for (const kind of ['company', 'contact']) reports.push(mergeAll(db, kind, userId));
    const after = { contacts: live('contacts'), companies: live('companies'), deals: live('deals') };
    console.log(JSON.stringify({ apply, before, after, reports }, null, 1));
    if (!apply) throw Object.assign(new Error('rollback'), { rollback: true });
  });
  try {
    run();
  } catch (error) {
    if (!error.rollback) throw error;
    console.log('Только отчёт: база не изменена. Склеить — с --apply --user <id>.');
  }
  db.close();
}
