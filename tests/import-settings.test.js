// Валидатор настроек загрузки.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseSettings } from '../server/import/settings.js';

const example = name => JSON.parse(readFileSync(new URL(`../tools/import/examples/${name}`, import.meta.url), 'utf8'));

test('примеры examples/new_deals.json и update_deals.json проходят', () => {
  const a = parseSettings('new_deals', example('new_deals.json'));
  assert.deepEqual(a.errors, []);
  assert.equal(a.warnings.length, 1);
  assert.match(a.warnings[0], /actor/);
  assert.equal(a.settings.actor, undefined);
  assert.equal(a.settings.stage.map['написали'], 'Написали в холод');
  const b = parseSettings('update_deals', example('update_deals.json'));
  assert.deepEqual(b.errors, []);
  assert.match(b.warnings[0], /actor/);
  assert.deepEqual(b.settings.find.deal_id, ['Сделка в воронке 1', 'Сделка в воронке 2']);
});

test('неизвестный ключ, два способа find, нет pipeline — ошибки с названием ключа', () => {
  const a = parseSettings('new_deals', { deal_name: '{A}', pipelin: 'x' });
  assert.equal(a.settings, null);
  assert.ok(a.errors.some(e => e.includes('«pipelin»')));
  assert.ok(a.errors.some(e => e.includes('«pipeline»') && e.includes('обязательный')));
  const b = parseSettings('update_deals', { find: { deal_id: 'A', deal_name: 'B', pipelines: ['П'] }, stage: 'x' });
  assert.ok(b.errors.some(e => e.includes('ровно один способ')));
  const c = parseSettings('update_deals', { find: { deal_id: 'A' }, stage: 'x' });
  assert.ok(c.errors.some(e => e.includes('pipelines')));
  const d = parseSettings('new_deals', { pipeline: 'П', deal_name: '{A}', contact: { naem: 'x' } });
  assert.ok(d.errors.some(e => e.includes('«contact»') && e.includes('naem')));
  assert.ok(parseSettings('x', {}).errors.length);
});

test('stage строкой равен stage {default}', () => {
  const base = { pipeline: 'П', deal_name: '{A}' };
  const a = parseSettings('new_deals', { ...base, stage: 'Новая' }).settings;
  const b = parseSettings('new_deals', { ...base, stage: { default: 'Новая' } }).settings;
  assert.deepEqual(a.stage, b.stage);
});

test('размеры: длинная колонка, много значений, много тегов', () => {
  const base = { pipeline: 'П', deal_name: '{A}' };
  assert.ok(parseSettings('new_deals', { ...base, price: 'я'.repeat(201) }).errors.length);
  assert.ok(parseSettings('new_deals', { ...base, skip_values: Array(101).fill('x') }).errors.length);
  assert.ok(parseSettings('new_deals', { ...base, tags: Array(51).fill('x') }).errors.length);
});
