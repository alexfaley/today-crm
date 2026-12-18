// Подписи «Отменить» и окна «Дубли» на языке сотрудника (X-Lang): русский текст прежний, на en и sr — перевод
// (сессия промо-сайта нашла русские подписи на EN/SR)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { counted, countedForms, ofCount, ofCountForms } from '../server/undo.js';
import en from '../src/i18n/en.js';
import sr from '../src/i18n/sr.js';

const USED = [
  ['deal', 'deleted'],
  ['task', 'deleted'],
  ['contact', 'deleted'],
  ['company', 'deleted'],
  ['deal', 'moved'],
  ['task', 'completed'],
  ['task', 'created'],
];
const KINDS = ['deal', 'task', 'contact', 'company'];
const TEMPLATES = [
  'Исполнитель изменён {0}',
  'Срок изменён {0}',
  'Тип изменён {0}',
  'Важность изменена {0}',
  'Ответственный изменён {0}',
  'Теги изменены {0}',
  'Поле «{1}» изменено {0}',
  '{0} в «{1}»',
  'Сделка перенесена',
  'Сделка перенесена в «{0}»',
  'Контакты объединены: {0}',
  'Компании объединены: {0}',
  'Дубли контактов',
  'Дубли компаний',
  'похожее название',
  'то же имя в той же компании',
  'Барби',
  'Новогодний',
];

test('русские подписи прежние', () => {
  assert.equal(counted(1, 'deal', 'deleted'), 'Удалена 1 сделка');
  assert.equal(counted(3, 'contact', 'deleted'), 'Удалены 3 контакта');
  assert.equal(counted(11, 'task', 'completed'), 'Выполнено 11 задач');
  assert.equal(ofCount(21, 'deal'), 'у 21 сделки');
  assert.equal(ofCount(2, 'deal'), 'у 2 сделок');
});

test('на en и sr подписи переведены', () => {
  assert.equal(counted(1, 'deal', 'deleted', 'en'), '1 deal deleted');
  assert.equal(counted(5, 'deal', 'moved', 'en'), '5 deals moved');
  assert.equal(counted(3, 'task', 'created', 'sr'), 'Postavljena 3 zadatka');
  assert.equal(ofCount(21, 'contact', 'sr'), 'za 21 kontakt');
});

test('у каждой подписи есть перевод в обоих словарях', () => {
  const keys = [
    ...USED.map(([kind, verb]) => countedForms(kind, verb).join('|')),
    ...KINDS.map(kind => ofCountForms(kind).join('|')),
    ...TEMPLATES,
  ];
  for (const dict of [en, sr]) for (const key of keys) assert.ok(dict[key], key);
});

test('счётчик «N контактов» ищет падеж в словаре по формам, а не по номерам', () => {
  assert.match(
    readFileSync(new URL('../src/entity-noun.js', import.meta.url), 'utf8'),
    /tn\(count, \.\.\.labels\[kind\]\)/,
  );
});
