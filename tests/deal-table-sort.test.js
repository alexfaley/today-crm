import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sortDeals } from '../src/deal-table-sort.js';

const rows = [
  {
    id: 1,
    name: 'Сделка 10',
    price: 20,
    contact_name: 'Яна',
    created_at: '2026-10-01 10:00:00',
    custom_values: '{"7":"12"}',
  },
  {
    id: 2,
    name: 'Сделка 2',
    price: 100,
    contact_name: 'Анна',
    created_at: '2026-09-01 10:00:00',
    custom_values: '{"7":"3"}',
  },
  { id: 3, name: 'Сделка 3', price: 20, contact_name: '', created_at: '2026-10-02 10:00:00', custom_values: '{}' },
];

test('порядок строк таблицы зависит от текста, сумм, дат и пустых значений', () => {
  const order = (...args) => sortDeals(rows, ...args).map(row => row.id);
  assert.deepEqual(order('name'), [2, 3, 1]);
  assert.deepEqual(order('price', 'desc'), [2, 1, 3]);
  assert.deepEqual(order('created', 'desc'), [3, 1, 2]);
  assert.deepEqual(order('contact', 'desc'), [1, 2, 3]);
  assert.deepEqual(order('field:7', 'asc', [{ id: 7, field_type: 'number' }]), [2, 1, 3]);
  // исходный массив не переставляется
  assert.deepEqual(
    rows.map(row => row.id),
    [1, 2, 3],
  );
});
