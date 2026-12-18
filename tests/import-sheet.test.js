// Общие функции таблицы: каждый пример снимка Python даёт тот же результат в JS.
// Снимок: python3 -I scripts/import-golden.py > tests/import-sheet-golden.json
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SheetError,
  cell,
  clean,
  cleanEmail,
  formatPhone,
  isEmpty,
  isMaskedPhone,
  isMobile,
  matchKey,
  mergeTags,
  normalize,
  placePhone,
  render,
} from '../server/import/sheet.js';

const golden = JSON.parse(readFileSync(new URL('./import-sheet-golden.json', import.meta.url), 'utf8'));

test('каждый пример снимка Python даёт тот же результат в JS', () => {
  let n = 0;
  for (const c of golden.clean) (assert.equal(clean(c.in), c.out, `clean ${JSON.stringify(c.in)}`), n++);
  for (const c of golden.is_empty) (assert.equal(isEmpty(c.in, c.extra), c.out, `is_empty ${c.in}`), n++);
  for (const c of golden.match_key) (assert.equal(matchKey(c.in), c.out, `match_key ${c.in}`), n++);
  for (const c of golden.merge_tags) (assert.equal(mergeTags(c.old, c.new), c.out, `merge_tags ${c.old}`), n++);
  for (const c of golden.clean_email) (assert.equal(cleanEmail(c.in), c.out, `clean_email ${c.in}`), n++);
  for (const c of golden.normalize)
    (assert.equal(normalize(c.value, c.type, c.name), c.out, `normalize ${c.value}`), n++);
  for (const c of golden.render) {
    if (c.error !== undefined) assert.throws(() => render(c.template, c.row), SheetError, c.template);
    else assert.equal(render(c.template, c.row), c.ok, `render ${c.template}`);
    n++;
  }
  for (const c of golden.phone) {
    const f = formatPhone(c.in);
    assert.equal(f, c.out, `phone ${c.in}`);
    assert.equal(isMaskedPhone(f), c.masked, `masked ${c.in}`);
    assert.equal(isMobile(f), c.mobile, `mobile ${c.in}`);
    n++;
  }
  assert.ok(n >= 60, `примеров ${n}`);
});

test('телефон: мобильный в phone, городской в work_phone, «доб.» сохраняется', () => {
  assert.deepEqual(placePhone('8 900 111 22 33'), { phone: '+7 (900) 111-22-33', work_phone: '' });
  assert.deepEqual(placePhone('+7 495 123-45-67 доб. 12'), { phone: '', work_phone: '+7 (495) 123-45-67 доб. 12' });
  assert.deepEqual(placePhone('+375 29 123-45-67'), { phone: '+375 29 123-45-67', work_phone: '' });
});

test('render: «{Компания} — {Имя}» с пустым именем теряет хвостовое тире', () => {
  assert.equal(render('{Компания} — {Имя}', { Компания: 'Ромашка', Имя: '' }), 'Ромашка');
  assert.equal(render('{Компания} — {Имя}', { Компания: '', Имя: 'Иван' }), 'Иван');
});

test('cell: нет колонки — ошибка плана с перечнем колонок; со списком колонок плана пустая ячейка не ошибка', () => {
  assert.throws(
    () => cell({ A: '1' }, 'B'),
    e => e instanceof SheetError && /нет колонки «B».*A/.test(e.message),
  );
  assert.equal(cell({ A: '1' }, 'B', ['A', 'B']), '');
  assert.throws(() => cell({ A: '1' }, 'C', ['A', 'B']), SheetError);
});

test('расхождение: регистр юникода — как в браузере, ключ Telegram и теги без учёта регистра', () => {
  assert.equal(matchKey('https://t.me/ЯндексБот'), 'яндексбот');
  assert.equal(mergeTags('Тег', ['ТЕГ', 'Ещё']), 'Тег, Ещё');
});

test('календарная дата: годы 0001–0099 допустимы, 30 февраля нет (правка 2.10)', async () => {
  const { isCalendarDate } = await import('../server/field-values.js');
  assert.equal(isCalendarDate('0050-03-01'), true);
  assert.equal(isCalendarDate('0001-01-01'), true);
  assert.equal(isCalendarDate('2024-02-29'), true);
  assert.equal(isCalendarDate('2026-02-29'), false);
  assert.equal(isCalendarDate('2026-13-01'), false);
});

// проба переезда: amoCRM выгружает телефоны и ники с апострофом-меткой «текст»
test('clean: апостроф-метка «текст» перед номером и ником снимается, в словах остаётся', () => {
  assert.equal(clean("'+79031041575"), '+79031041575');
  assert.equal(formatPhone(clean("'+79031041575")), '+7 (903) 104-15-75');
  assert.equal(clean("'@Diamond120868"), '@Diamond120868');
  assert.equal(clean(" '7729714246 "), '7729714246');
  assert.equal(clean("'Ромашка'"), "'Ромашка'");
  assert.equal(clean("''+7"), "''+7");
});
