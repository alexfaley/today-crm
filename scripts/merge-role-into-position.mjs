#!/usr/bin/env node
// today CRM: «Роль ЛПР» сделки сливается в «Должность» контакта (выводится только «Должность» — свободное текстовое поле). Правило слияния: у основного контакта сделки
// должность пустая — становится ролью; совпадает (без учёта регистра) — остаётся; другая — «должность / роль».
// Несколько разных ролей у одного контакта — все через « / ». Сделка с ролью без контакта — роль уходит примечанием
// в сделку, чтобы не потерялась. Потом поле «Роль ЛПР» удаляется вместе со значениями и из порядка полей.
// Перед запуском на боевой — копия базы (/opt/today-crm/backup.sh). Сначала без --apply: только подсчёт.
//   node scripts/merge-role-into-position.mjs <путь к базе> [--apply] [--order owner,company,position,contact,field:N]
//   [--shown field:N,price] — какие поля сделки, кроме четырёх постоянных, видны всегда (остальные — под «ещё»)
// --order — какие поля поставить первыми в «Порядке полей» сделки (остальные — за ними в прежнем порядке).
import { createDb } from '../server/db.js';

const [dbPath, ...flags] = process.argv.slice(2);
if (!dbPath) {
  console.error('Укажите путь к базе');
  process.exit(1);
}
const apply = flags.includes('--apply');
const orderFlag = flags[flags.indexOf('--order') + 1];
const firstKeys = flags.includes('--order') && orderFlag ? orderFlag.split(',').filter(Boolean) : [];
const shownFlag = flags.includes('--shown')
  ? (flags[flags.indexOf('--shown') + 1] || '').split(',').filter(Boolean)
  : null;

// createDb — та же база, что у сервера: таблицы и служебные функции триггеров
const db = createDb(dbPath);
const fields = db.prepare("SELECT id FROM custom_fields WHERE entity_type='deal' AND name='Роль ЛПР'").all();
const same = (a, b) => a.trim().toLocaleLowerCase('ru-RU') === b.trim().toLocaleLowerCase('ru-RU');
const stats = { deals: 0, contacts: 0, filled: 0, kept: 0, joined: 0, notes: 0, fields: fields.length };
const plan = [];
const notes = [];

if (fields.length) {
  const marks = fields.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT d.id deal_id,d.contact_id,trim(v.value) role FROM deals d
       JOIN custom_field_values v ON v.entity_id=d.id AND v.field_id IN (${marks})
       WHERE trim(v.value)<>''`,
    )
    .all(...fields.map(f => f.id));
  stats.deals = rows.length;
  const byContact = new Map();
  for (const row of rows) {
    if (!row.contact_id) {
      notes.push(row);
      continue;
    }
    const roles = byContact.get(row.contact_id) || [];
    if (!roles.some(role => same(role, row.role))) roles.push(row.role);
    byContact.set(row.contact_id, roles);
  }
  const contact = db.prepare('SELECT id,position FROM contacts WHERE id=?');
  for (const [id, roles] of byContact) {
    const current = (contact.get(id)?.position || '').trim();
    const parts = current ? [current] : [];
    for (const role of roles) if (!parts.some(part => same(part, role))) parts.push(role);
    const next = parts.join(' / ').substring(0, 255);
    stats.contacts++;
    if (!current) stats.filled++;
    else if (next === current) stats.kept++;
    else stats.joined++;
    if (next !== current) plan.push([next, id]);
  }
  stats.notes = notes.length;
}

const readKeys = key => {
  try {
    const value = JSON.parse(db.prepare('SELECT value FROM app_settings WHERE key=?').get(key)?.value || 'null');
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};
const dropped = new Set(fields.map(f => `field:${f.id}`));
const order = readKeys('deal_field_order') || [];
const nextOrder = [...firstKeys, ...order.filter(key => !firstKeys.includes(key))].filter(key => !dropped.has(key));
const shown = shownFlag || readKeys('deal_fields_shown');

console.log(
  JSON.stringify({ ...stats, order: nextOrder, shown: shown && shown.filter(key => !dropped.has(key)) }, null, 1),
);
for (const [next, id] of plan.slice(0, 5)) console.log(`  контакт ${id}: ${next}`);
if (!apply) {
  console.log('Пробный прогон: ничего не записано. Записать — с --apply.');
  process.exit(0);
}

db.transaction(() => {
  const update = db.prepare('UPDATE contacts SET position=? WHERE id=?');
  for (const [next, id] of plan) update.run(next, id);
  const note = db.prepare('INSERT INTO notes (deal_id,user_id,body) VALUES (?,NULL,?)');
  for (const row of notes) note.run(row.deal_id, `Роль ЛПР: ${row.role}`);
  for (const field of fields) {
    db.prepare('DELETE FROM custom_field_values WHERE field_id=?').run(field.id);
    db.prepare('DELETE FROM custom_fields WHERE id=?').run(field.id);
  }
  const save = (key, keys) =>
    db
      .prepare('INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(keys));
  if (nextOrder.length) save('deal_field_order', nextOrder);
  if (shown)
    save(
      'deal_fields_shown',
      shown.filter(key => !dropped.has(key)),
    );
})();
console.log('Записано.');
