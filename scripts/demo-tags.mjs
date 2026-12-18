#!/usr/bin/env node
// today CRM: теги и их цвета в публичном демо. Пять тегов с цветами из палитры,
// по сделкам: 30% без тегов, 30% — один, 20% — два, 10% — четыре, 10% — пять. Раскладка повторяется
// от запуска к запуску (случайность с постоянным зерном), даты и события сделок не трогаются.
//   node scripts/demo-tags.mjs <путь к базе>
import { createDb } from '../server/db.js';

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('Укажите путь к демо-базе');
  process.exit(1);
}
// createDb — та же база, что у сервера: таблицы, служебные функции триггеров (crm_quiet и др.)
const db = createDb(dbPath);
const TAGS = [
  ['горячий', '#f08c2e'],
  ['E-commerce', '#3d7be0'],
  ['повторный', '#26a69a'],
  ['партнёр', '#8e6ad8'],
  ['сверка', '#c9ccd1'], // серый — «неактуальный»
];
// доли сделок по числу тегов: сумма 100
const SHARES = [
  [0, 30],
  [1, 30],
  [2, 20],
  [4, 10],
  [5, 10],
];
let seed = 20261126;
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const shuffle = list => {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

const ids = shuffle(db.prepare('SELECT id FROM deals WHERE deleted_at IS NULL ORDER BY id').pluck().all());
const update = db.prepare('UPDATE deals SET tags=? WHERE id=?');
db.transaction(() => {
  let at = 0;
  SHARES.forEach(([count, share], index) => {
    const n = index === SHARES.length - 1 ? ids.length - at : Math.round((ids.length * share) / 100);
    for (const id of ids.slice(at, at + n))
      update.run(
        shuffle(TAGS)
          .slice(0, count)
          .map(([name]) => name)
          .join(', '),
        id,
      );
    at += n;
  });
  const color = db.prepare(
    'INSERT INTO tag_colors (tag_key,color) VALUES (?,?) ON CONFLICT(tag_key) DO UPDATE SET color=excluded.color',
  );
  for (const [name, hex] of TAGS) color.run(name.toLocaleLowerCase('ru-RU'), hex);
})();
const stats = db
  .prepare(
    "SELECT (CASE WHEN tags='' THEN 0 ELSE length(tags)-length(replace(tags,',',''))+1 END) n, COUNT(*) c FROM deals WHERE deleted_at IS NULL GROUP BY n",
  )
  .all();
console.log('Теги демо:', stats.map(r => `${r.n} тег. — ${r.c}`).join(', '));
// порядок полей сделки в демо: Ответственный, Компания, Должность, Контакт, Бюджет, Источник,
// Теги — всё на виду; остальные поля — под «ещё»
const setting = db.prepare(
  'INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
);
setting.run('deal_field_order', JSON.stringify(['owner', 'company', 'position', 'contact', 'price', 'source', 'tags']));
setting.run('deal_fields_shown', JSON.stringify(['price', 'source', 'tags']));
// должности контактам без должности — по кругу из пяти: «Должность» в сделке на виду всегда
const POSITIONS = [
  'Генеральный директор',
  'Маркетинг-директор',
  'Руководитель продаж',
  'Коммерческий директор',
  'Бренд-менеджер',
];
const position = db.prepare('UPDATE contacts SET position=? WHERE id=?');
db.transaction(() =>
  db
    .prepare("SELECT id FROM contacts WHERE coalesce(trim(position),'')='' ORDER BY id")
    .all()
    .forEach((row, i) => position.run(POSITIONS[i % POSITIONS.length], row.id)),
)();
db.close();
