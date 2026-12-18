#!/usr/bin/env node
// Сухой прогон переноса прав: node scripts/roles-dry-run.mjs <путь к копии базы>
// Копия открывается только на чтение и переносится в память; файл не меняется. Имена и почты не печатаются.
import Database from 'better-sqlite3';
import { migrateRoles, oldToRights } from '../server/access/migrate.js';

const path = process.argv[2];
if (!path) {
  console.error('Укажите путь к копии базы: node scripts/roles-dry-run.mjs copy.db');
  process.exit(1);
}
const src = new Database(path, { readonly: true, fileMustExist: true });
const bytes = src.serialize();
bytes[18] = bytes[19] = 1; // база в режиме WAL: в памяти журнала-файла нет, ставим обычный формат
const db = new Database(bytes);
src.close();
const hasRoles = db.prepare("SELECT 1 FROM sqlite_master WHERE name='roles'").get();
// этап 4: после переноса прежних столбцов прав нет — печатаем только роль
const hasLegacy = db
  .prepare('PRAGMA table_info(users)')
  .all()
  .some(c => c.name === 'role');
migrateRoles(db);
const users = db
  .prepare('SELECT u.*, r.name AS role_name FROM users u JOIN roles r ON r.id=u.role_id ORDER BY u.id')
  .all();
for (const u of users) {
  if (!hasLegacy) {
    console.log(`#${u.id}  →  ${u.role_name}`);
    continue;
  }
  let perms = {};
  try {
    perms = JSON.parse(u.permissions_json || '{}');
  } catch {}
  const denies = Object.entries(perms).flatMap(([e, a]) =>
    Object.entries(a || {})
      .filter(([, v]) => v === false)
      .map(([k]) => `${e}.${k}`),
  );
  const { diffs } = oldToRights(u);
  console.log(
    `#${u.id}  ${u.role}/${u.deal_access}/${u.task_access}/${u.contact_access}/${u.company_access}/${denies.join(',') || '-'}  →  ${u.role_name}  ${diffs.join('; ') || 'без различий'}`,
  );
}
if (!hasRoles) console.log(`(таблицы ролей в копии не было: создана в памяти, файл не тронут)`);
if (!hasLegacy) console.log('(прежних столбцов прав нет: перенос уже прошёл, сравнивать не с чем)');
