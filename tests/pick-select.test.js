import test from 'node:test';
import assert from 'node:assert/strict';
import { pickState, pickToggle, pickAll } from '../src/pick-select.js';

const ids = ['1', '2', '3'];
test('мультивыбор: всё, ничего, часть; «Выбрать всё / Снять всё»', () => {
  assert.equal(pickState(ids, []).all, true);
  assert.deepEqual(pickAll(ids, []), ['∅'], 'при «всё» строка снимает всё');
  assert.deepEqual(pickAll(ids, ['∅']), [], 'при «ничего» строка отмечает всё');
  assert.deepEqual(pickAll(ids, ['2']), [], 'при части строка отмечает всё');
  assert.deepEqual(pickToggle(ids, [], '2'), ['1', '3'], 'снять один из всех');
  assert.deepEqual(pickToggle(ids, ['∅'], '2'), ['2'], 'отметить один из ничего');
  assert.deepEqual(pickToggle(ids, ['2'], '2'), ['∅'], 'снять последний — ничего');
  assert.deepEqual(pickToggle(ids, ['1', '3'], '2'), [], 'отметить последний недостающий — всё');
  assert.equal(pickToggle(ids, [], 2)[0], '1', 'числовые id сравниваются как строки');
});
test('мультивыбор: старый «∅» вперемешку с пунктами считается частью выбора', () => {
  const s = pickState(ids, ['∅', '2']);
  assert.equal(s.none, false);
  assert.equal(s.all, false);
  assert.deepEqual(ids.filter(s.isOn), ['2']);
  assert.deepEqual(pickToggle(ids, ['∅', '2'], '1'), ['2', '1']);
});

test('мультивыбор: раздел разом (группа воронок, избранное, архив)', async () => {
  const { pickSet, pickPart } = await import('../src/pick-select.js');
  const ids = ['1', '2', '3', '4'];
  assert.deepEqual(pickSet(ids, [], ['3', '4'], false), ['1', '2'], 'снять группу из «всех»');
  assert.deepEqual(pickSet(ids, ['∅'], ['3', '4'], true), ['3', '4'], 'отметить группу из «ничего»');
  assert.deepEqual(pickSet(ids, ['1', '2'], ['3', '4'], true), [], 'отметить недостающую группу — всё');
  assert.deepEqual(pickSet(ids, ['3', '4'], [3, 4], false), ['∅'], 'снять последнюю группу — ничего');
  assert.deepEqual(pickSet(ids, ['1', '3'], ['3', '4'], true), ['1', '3', '4'], 'без повторов');
  assert.deepEqual(pickPart(ids, [], ['3', '4']), { allOn: true, someOn: false, on: 2 });
  assert.deepEqual(pickPart(ids, ['3'], ['3', '4']), { allOn: false, someOn: true, on: 1 });
  assert.deepEqual(pickPart(ids, ['∅'], ['3', '4']), { allOn: false, someOn: false, on: 0 });
});
