// Поиск с начала слова (жалоба: «тест» на доске находил компании с «…естественных наук» в выписке ОКВЭД).
// Слово запроса ищется с начала слова записи, знаки в записи — пробелы; цифры (телефоны, ИНН) — подстрокой, как раньше.
// Триграммный отбор и перебор строк индекса должны давать одно и то же.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import {
  containsSearch,
  createSearchIndex,
  indexText,
  queryWords,
  searchNorm,
  searchCond,
  searchHits,
  searchParams,
  searchQuery,
  wordsMatch,
} from '../server/search-index.js';

const TYPES = ['contact', 'company', 'deal', 'contact_details', 'company_details'];
const both = (db, index, text) => {
  const sq = index.withTypos(searchQuery(text), TYPES),
    p = searchParams(sq);
  const fts = db
    .prepare(`SELECT entity_id FROM (${searchHits(TYPES, sq)}) ORDER BY 1`)
    .pluck()
    .all(p);
  const list = TYPES.map(t => `'${t}'`).join(',');
  const scan = db
    .prepare(
      `SELECT DISTINCT entity_id FROM search_index WHERE entity_type IN (${list}) AND ${searchCond(sq)} ORDER BY 1`,
    )
    .pluck()
    .all(p);
  assert.deepEqual(fts, scan, `триграммы и перебор: ${text}`);
  return fts;
};

test('индекс: знаки — пробелы, строка с пробела, слитный вариант и цифры телефона на месте', () => {
  const t = indexText(['Эко-Ферма', 'ivan.petrov@mail.ru', '+7 (900) 123-45-67']);
  assert.ok(t.startsWith(' '));
  assert.ok(t.includes(' эко ферма'));
  assert.ok(t.includes(' ivan petrov mail ru'));
  assert.ok(t.includes(' экоферма'));
  assert.ok(t.includes(' ivanpetrovmailru'));
  assert.ok(t.includes(' 9001234567'));
});

test('слово запроса — с начала слова записи; цифры — подстрокой; почта, ник, транслит и опечатки работают', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-search-word-'));
  try {
    const db = createDb(join(dir, 'crm.db'));
    createSearchIndex(db);
    const co = (id, name, extra = {}) =>
      db
        .prepare('INSERT INTO companies (id,name,address,email,phone,website) VALUES (?,?,?,?,?,?)')
        .run(id, name, extra.address ?? '', extra.email ?? '', extra.phone ?? '', extra.website ?? '');
    co(1, 'Тестовая лаборатория');
    co(2, 'Ромашка', { address: 'Деятельность в области естественных наук и инженерии' });
    co(3, 'Контртест', { address: 'Москва' });
    co(4, 'Эко-Ферма', { email: 'ivan.petrov@mail.ru', phone: '+7 (900) 123-45-67' });
    co(5, 'Нестле');
    co(6, 'Тесты и проверки');
    const index = createSearchIndex(db);
    index.refresh();
    assert.deepEqual(both(db, index, 'тест'), [1, 6], '«тест» — с начала слова: не «естественных», не «Контртест»');
    assert.deepEqual(both(db, index, 'тестирование'), [], 'длиннее слова записи не находит');
    assert.deepEqual(both(db, index, 'ест'), [2], 'начало слова «естественных»');
    assert.deepEqual(both(db, index, 'ферма'), [4], 'часть названия через дефис');
    assert.deepEqual(both(db, index, 'экоферма'), [4], 'слитно');
    assert.deepEqual(both(db, index, 'эко ферма'), [4], 'с пробелом вместо дефиса');
    assert.deepEqual(both(db, index, 'ivan.petrov@mail.ru'), [4], 'почта целиком');
    assert.deepEqual(both(db, index, 'ivanpetrov'), [4], 'почта без знаков');
    assert.deepEqual(both(db, index, 'petrov@mail.ru'), [4], 'хвост почты как слова');
    assert.deepEqual(both(db, index, 'mail.ru'), [4], 'домен');
    assert.deepEqual(both(db, index, '123-45'), [4], 'цифры — подстрокой');
    assert.deepEqual(both(db, index, '+7 900 123 45 67'), [4], 'телефон как набран');
    assert.deepEqual(both(db, index, '9001234567'), [4], 'телефон цифрами');
    assert.deepEqual(both(db, index, '01234'), [4], 'середина номера');
    assert.deepEqual(both(db, index, 'nestle'), [5], 'транслит');
    assert.deepEqual(both(db, index, 'тесты проверки'), [6], 'слова в любом порядке');
    assert.deepEqual(both(db, index, 'лабаратория'), [1], 'опечатка (второй проход)');
    assert.deepEqual(both(db, index, 'ян'), [], 'двухбуквенное слово ищется с начала слова');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('проверки на JavaScript (имена в task-query и entity-query, contains_search) — то же правило', () => {
  assert.equal(containsSearch('Деятельность в области естественных наук', 'тест'), 0);
  assert.equal(containsSearch('Тестовая лаборатория', 'тест'), 1);
  assert.equal(containsSearch('Эко-Ферма', 'ферма'), 1);
  assert.equal(containsSearch('Эко-Ферма', 'экоферма'), 1);
  assert.equal(containsSearch('+7 (900) 123-45-67', '123-45'), 1);
  assert.equal(containsSearch('+7 (900) 123-45-67', '9001234'), 1);
  assert.equal(containsSearch('ivan.petrov@mail.ru', 'petrov@mail.ru'), 1);
  assert.equal(containsSearch('Тест слова в любом порядке', 'порядке слова'), 1);
  assert.ok(!wordsMatch('Контртест', [['тест']]));
  assert.ok(wordsMatch('Тестовая', [['тест']]));
  assert.ok(wordsMatch('Эко-Ферма', [['ферма']]));
  assert.ok(wordsMatch('Эко-Ферма', [['экоферма']]));
});

test('contains_search: быстрые пути дают тот же вердикт, что полная проверка по правилу индекса', () => {
  const texts = [
    'Эко-Ферма',
    'ООО «ЭкоФерма» Москва',
    '+7 (900) 123-45-67',
    'ivan.petrov@mail.ru',
    'Деятельность в области естественных наук',
    'Сделка 12: поле «Источник»',
    '',
  ];
  const queries = [
    'ферма',
    'экоферма',
    'эко ферма',
    '123-45',
    '9001234567',
    'petrov@mail.ru',
    'ivanpetrov',
    'тест',
    'естеств',
    'сделка 12',
    'zzzz',
    '++',
    '8 900 123 45 67',
    'источник сделка',
  ];
  for (const text of texts)
    for (const q of queries) {
      const words = queryWords(searchNorm(q.trim()));
      const full = words.length
        ? wordsMatch(
            text,
            words.map(w => [w, squashOf(w)].filter(Boolean)),
          )
        : text.toLowerCase().includes(q);
      const digits = q.replace(/\D/g, '');
      const phone =
        /^[\d\s+()\-.]+$/.test(q) &&
        digits.length >= 4 &&
        text.replace(/\D/g, '').includes(digits.length === 11 ? digits.slice(1) : digits);
      assert.equal(!!containsSearch(text, q), full || phone, `${text} | ${q}`);
    }
});
const squashOf = w => w.replace(/[^\p{L}\p{N}]/gu, '');
