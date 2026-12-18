import { test } from 'node:test';
import assert from 'node:assert/strict';
import { percentile, summarize } from '../scripts/load/stats.mjs';

test('нагрузка: перцентиль по ближайшему рангу', () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(values, 95), 95);
  assert.equal(percentile(values, 50), 50);
  assert.equal(percentile([7], 99), 7);
  assert.equal(percentile([], 95), null);
});

test('нагрузка: сводка считает 429, 503, 5xx и прочие 4xx отдельно и не берёт их во время', () => {
  const samples = [
    { action: 'board', ms: 10, status: 200 },
    { action: 'board', ms: 20, status: 200 },
    { action: 'board', ms: 9000, status: 429 },
    { action: 'board', ms: 8000, status: 503 },
    { action: 'board', ms: 7000, status: 500 },
    { action: 'board', ms: 6000, status: 404 },
    { action: 'search', ms: 30, status: 200 },
  ];
  const s = summarize(samples);
  assert.deepEqual(Object.keys(s).sort(), ['board', 'search']);
  assert.equal(s.board.n, 6);
  assert.equal(s.board.ok, 2);
  assert.equal(s.board.s429, 1);
  assert.equal(s.board.s503, 1);
  assert.equal(s.board.s5xx, 1);
  assert.equal(s.board.s4xx, 1);
  assert.equal(s.board.max, 20);
  assert.equal(s.board.p95, 20);
  assert.equal(s.search.p50, 30);
});

test('нагрузка: сводка собирает тексты ошибок по действию', () => {
  const s = summarize([
    { action: 'stage', ms: 5, status: 200 },
    { action: 'stage', ms: 5, status: 403, error: 'Нет доступа к сделке' },
    { action: 'stage', ms: 5, status: 403, error: 'Нет доступа к сделке' },
    { action: 'stage', ms: 5, status: 0, error: 'fetch failed' },
  ]);
  assert.deepEqual(s.stage.errors, { '403 Нет доступа к сделке': 2, '0 fetch failed': 1 });
});

test('нагрузка: номера сделок с доски — только карточки, без номеров этапов', async () => {
  const { dealIds } = await import('../scripts/load/actions.mjs');
  const board = {
    count: 3,
    stages: [
      { id: 11, count: 2, items: [{ id: 501, contact: { id: 9 } }, { id: 502 }] },
      { id: 12, count: 1, items: [{ id: 503 }] },
      { id: 13, count: 0, items: [] },
    ],
  };
  assert.deepEqual(dealIds(board), [501, 502, 503]);
  assert.deepEqual(dealIds(null), []);
});
