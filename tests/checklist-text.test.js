import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitBullets } from '../src/checklist-text.js';

test('строки с маркерами уходят в пункты, пустые пропадают', () => {
  assert.deepEqual(splitBullets('Собрать КП\n• Цены\n- Фото\n* Меню\n\nИтог'), {
    text: 'Собрать КП\nИтог',
    items: ['Цены', 'Фото', 'Меню'],
  });
});

test('не больше 50 пунктов', () => {
  const text = Array.from({ length: 60 }, () => '• x').join('\n');
  assert.equal(splitBullets(text).items.length, 50);
});

test('пункт обрезается до 300 знаков', () => {
  assert.equal(splitBullets('• ' + 'я'.repeat(400)).items[0].length, 300);
});

test('текст без маркеров остаётся как был', () => {
  assert.deepEqual(splitBullets('Позвонить\n\nпотом написать'), { text: 'Позвонить\n\nпотом написать', items: [] });
  assert.deepEqual(splitBullets(''), { text: '', items: [] });
});

test('разметка жирного и курсива снимается: пункт — обычный текст', () => {
  assert.deepEqual(splitBullets('• **Цены**').items, ['Цены']);
  assert.deepEqual(splitBullets('• _Фото_ и **меню** зала\n- snake_case_name').items, [
    'Фото и меню зала',
    'snake_case_name',
  ]);
});
