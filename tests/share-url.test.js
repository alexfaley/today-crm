// Ссылки на экраны с фильтрами («уникальные ссылки, чтобы пересылать коллегам»)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeFilter, decodeFilter, withQuery } from '../src/share-url.js';

const empty = { preset: '', name: '', stageIds: [], owners: [], fields: {} };

test('в ссылку идут только изменённые условия; разбор возвращает полный фильтр', () => {
  assert.equal(encodeFilter(empty, empty), '');
  const f = { ...empty, name: 'альфа', stageIds: [3, 4], fields: { 7: 'x' } };
  const text = encodeFilter(f, empty);
  assert.deepEqual(JSON.parse(text), { name: 'альфа', stageIds: [3, 4], fields: { 7: 'x' } });
  assert.deepEqual(decodeFilter(text, empty), f);
  assert.equal(decodeFilter('не json', empty), null);
  assert.equal(decodeFilter('[1]', empty), null);
  assert.equal(decodeFilter('', empty), null);
  assert.deepEqual(decodeFilter('{"zzz":1}', empty), { ...empty }, 'незнакомые ключи отбрасываются');
});

test('withQuery пропускает пустые значения', () => {
  assert.equal(withQuery('/tasks', { state: '', f: '', q: '' }), '/tasks');
  assert.equal(
    withQuery('/deals', { pipeline: 3, f: '{"a":1}', q: 'ёж' }),
    '/deals?pipeline=3&f=%7B%22a%22%3A1%7D&q=%D1%91%D0%B6',
  );
});
