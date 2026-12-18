// today CRM: разовый перевод телефонов контактов к маске.
//
// Что делает: у каждого контакта разбирает «Телефон» (phone) и «Рабочий» (work_phone) функцией splitPhones
// из src/phone-mask.js. Российский мобильный — в «Мобильный» как +7 (9__) ___-__-__, городской — в «Рабочий»
// (если «Рабочий» пуст или там тот же номер). Нераспознанное (буквы, чужая длина, два мобильных в одной строке)
// не трогает и показывает в отчёте. Номера других стран остаются как есть.
//
// Запуск: сначала копия базы (deploy/backup.sh), потом
//   node scripts/contact-phones.mjs            — только отчёт, база не меняется
//   node scripts/contact-phones.mjs --apply    — записать
// В контейнере: docker compose -f compose.today.yaml exec -T app node scripts/contact-phones.mjs --apply
// База — DATABASE_PATH (как у сервера). Колонку work_phone добавляет сервер при старте: сначала выпуск, потом скрипт.
import Database from 'better-sqlite3';
import { join, resolve } from 'node:path';
import { isMobile, splitPhones } from '../src/phone-mask.js';
import { registerDuplicateFunctions } from '../server/duplicate-guard.js';

const root = resolve(import.meta.dirname, '..');
const apply = process.argv.includes('--apply');
const path = resolve(process.env.DATABASE_PATH || join(root, 'data/today-crm.db'));
const db = new Database(path, { fileMustExist: true });
// триггеры истории зовут эти функции (server/db.js); правка не от сотрудника
db.function('crm_actor', { deterministic: false }, () => null);
db.function('crm_quiet', { deterministic: false }, () => 1);
registerDuplicateFunctions(db); // триггеры защиты от дублей (server/duplicate-guard.js)
db.pragma('busy_timeout = 10000');

if (
  !db
    .prepare('PRAGMA table_info(contacts)')
    .all()
    .some(c => c.name === 'work_phone')
) {
  console.error('В базе нет колонки work_phone: сначала выпустите новую версию сервера, он её добавит.');
  process.exit(1);
}

// разбор одного контакта → новые значения или null (оставить как есть)
function plan({ phone, work_phone: work }) {
  const a = splitPhones(phone),
    b = splitPhones(work);
  if (!a || !b) return null;
  // splitPhones кладёт нераспознанную одиночную строку в phone: у «Рабочего» оставляем её на месте
  const workRaw = b.work_phone || (isMobile(b.phone) ? '' : b.phone);
  const mobileFromWork = isMobile(b.phone) ? b.phone : '';
  if (mobileFromWork && a.phone && a.phone !== mobileFromWork) return null;
  if (a.work_phone && workRaw && a.work_phone !== workRaw) return null;
  return { phone: a.phone || mobileFromWork, work_phone: workRaw || a.work_phone };
}

const rows = db.prepare("SELECT id,phone,work_phone FROM contacts WHERE phone<>'' OR work_phone<>''").all();
const update = db.prepare('UPDATE contacts SET phone=?,work_phone=? WHERE id=?');
const stats = { total: rows.length, same: 0, masked: 0, moved: 0, left: 0 };
const left = [];
const changes = [];
for (const row of rows) {
  const next = plan(row);
  if (!next) {
    stats.left++;
    if (left.length < 15) left.push(`#${row.id}: ${row.phone} | ${row.work_phone}`);
    continue;
  }
  if (next.phone === row.phone && next.work_phone === row.work_phone) {
    stats.same++;
    continue;
  }
  if (next.work_phone && next.work_phone !== row.work_phone && !row.work_phone) stats.moved++;
  else stats.masked++;
  changes.push([next.phone, next.work_phone, row.id]);
}
if (apply) db.transaction(() => changes.forEach(c => update.run(...c)))();

console.log(`Контактов с телефоном: ${stats.total}`);
console.log(`Без изменений (уже по маске, другая страна, текст): ${stats.same}`);
console.log(`Приведены к маске: ${stats.masked}`);
console.log(`Городской номер перенесён в «Рабочий»: ${stats.moved}`);
console.log(`Не распознаны, оставлены как есть: ${stats.left}`);
if (left.length) console.log('Примеры нераспознанных (id: телефон | рабочий):\n' + left.join('\n'));
console.log(apply ? `Записано: ${changes.length}` : 'Это отчёт: база не менялась. Записать — с --apply.');
db.close();
