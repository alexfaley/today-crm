// Скелет сделки: браузер помнит, что показывала карточка доски или строка списка, — страница
// сделки открывается сразу с названием, этапом и бюджетом. Помнит только поля шапки и не больше 3000 сделок.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rememberDeals, dealHint, forgetDealHints } from '../src/deal-hints.js';

test('подсказка сделки: поля шапки, свежая версия, пустые записи мимо', () => {
  forgetDealHints();
  rememberDeals([
    { id: 7, name: 'Окна', price: 1200, stage_id: 3, stage_name: 'Новый лид', notes: ['лишнее'], pipeline_id: 1 },
    { id: 0, name: 'без номера' },
    { id: 8 },
    null,
  ]);
  const hint = dealHint('7');
  assert.equal(hint.name, 'Окна');
  assert.equal(hint.price, 1200);
  assert.equal(hint.stage_name, 'Новый лид');
  assert.equal(hint.owner_name, null);
  assert.equal('notes' in hint, false);
  assert.equal(dealHint(8), null);
  assert.equal(dealHint(0), null);
  rememberDeals([{ id: 7, name: 'Окна ПВХ', price: 1500, stage_id: 4 }]);
  assert.equal(dealHint(7).name, 'Окна ПВХ');
  assert.equal(dealHint(7).stage_id, 4);
});

test('подсказок не больше 3000: самые давние уходят первыми', () => {
  forgetDealHints();
  rememberDeals(Array.from({ length: 3005 }, (_, i) => ({ id: i + 1, name: 'Сделка ' + (i + 1) })));
  assert.equal(dealHint(1), null);
  assert.equal(dealHint(5), null);
  assert.equal(dealHint(6).name, 'Сделка 6');
  assert.equal(dealHint(3005).name, 'Сделка 3005');
  // обновлённая сделка становится самой свежей
  rememberDeals([
    { id: 6, name: 'Сделка 6' },
    { id: 3006, name: 'Сделка 3006' },
  ]);
  assert.equal(dealHint(6).name, 'Сделка 6');
  assert.equal(dealHint(7), null);
});
