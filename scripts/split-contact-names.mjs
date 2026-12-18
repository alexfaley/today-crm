#!/usr/bin/env node
// today CRM: разложить имена старых контактов на «Имя» и «Фамилию».
// Трогает только контакты, у которых строка целиком лежит в «Имени» (как после добавления колонок) и словарь уверен.
// Спорные (пометки в скобках, «наверное», компания, ник, два имени) остаются как есть — их список печатается.
// Словарь — server/person-name.js; им же пользуются импорт CSV, заявки и API. При переносе своей базы его можно
// дополнить именами своей аудитории (см. docs/admin/data.md, «Имя и фамилия при переносе»).
//   node scripts/split-contact-names.mjs                  — только показать, что будет (база — DATABASE_PATH)
//   node scripts/split-contact-names.mjs --apply          — записать (перед этим — резервная копия)
//   node scripts/split-contact-names.mjs <база.db> [--apply] — другая база, например копия для пробы
// Колонки first_name и last_name добавляет сервер при старте: сначала выпуск, потом скрипт.
import Database from 'better-sqlite3';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitName } from '../server/person-name.js';
import { registerDuplicateFunctions } from '../server/duplicate-guard.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const path = resolve(
  args.find(a => !a.startsWith('--')) || process.env.DATABASE_PATH || join(root, 'data/today-crm.db'),
);
const db = new Database(path, { readonly: !apply, fileMustExist: true });
registerDuplicateFunctions(db); // смена имени пересчитывает ключи дублей (server/duplicate-guard.js)
const rows = db
  .prepare("SELECT id,name,first_name,last_name FROM contacts WHERE last_name='' AND first_name=name")
  .all();
const plan = [],
  disputed = [];
for (const r of rows) {
  const s = splitName(r.name);
  if (s.sure && s.last) plan.push({ id: r.id, name: r.name, first: s.first, last: s.last });
  else if (!s.sure && r.name.trim().includes(' ')) disputed.push(r);
}
console.log(`Контактов с именем целиком: ${rows.length}; раскладываем: ${plan.length}; спорных: ${disputed.length}`);
for (const p of plan.slice(0, 15)) console.log(`  ${p.name} → имя «${p.first}», фамилия «${p.last}»`);
if (plan.length > 15) console.log(`  … и ещё ${plan.length - 15}`);
if (disputed.length) {
  console.log('Спорные — остаются целиком в «Имени»:');
  for (const d of disputed) console.log(`  #${d.id} ${d.name}`);
}
if (apply) {
  // строка целиком остаётся, как была («Енютина Анна»), имя и фамилия — отдельно
  const put = db.prepare('UPDATE contacts SET first_name=?,last_name=? WHERE id=?');
  db.transaction(() => {
    for (const p of plan) put.run(p.first, p.last, p.id);
  })();
  console.log(`Записано: ${plan.length}`);
} else console.log('Ничего не записано: добавьте --apply');
