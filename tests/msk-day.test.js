// Дни фильтров — московские: сервер живёт по UTC, границы дня переводятся сами (server/msk-day.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mskDayEndIso, mskDayFrom, mskDayStartIso, mskDayUntil, mskToday } from '../server/msk-day.js';
import { historyQuery } from '../server/history-query.js';

test('московский день — [D-1 21:00, D 21:00) по UTC, текстом как в базе', () => {
  assert.equal(mskDayFrom('2026-12-05'), '2026-12-04 21:00:00');
  assert.equal(mskDayUntil('2026-12-05'), '2026-12-05 21:00:00');
  assert.equal(mskDayStartIso('2026-12-05'), '2026-12-04T21:00:00.000Z');
  assert.equal(mskDayEndIso('2026-12-05'), '2026-12-05T20:59:59.999Z');
  // 01:30 по Москве 5 декабря — это ещё 4 декабря по UTC
  assert.equal(mskToday(Date.parse('2026-12-04T22:30:00Z')), '2026-12-05');
  assert.equal(mskToday(Date.parse('2026-12-05T20:59:00Z')), '2026-12-05');
  assert.equal(mskToday(Date.parse('2026-12-05T21:00:00Z')), '2026-12-06');
});

test('журнал изменений: from и to — московские дни', () => {
  const q = historyQuery({ from: '2026-12-05', to: '2026-12-05' });
  assert.equal(q.params.from, '2026-12-04 21:00:00');
  assert.equal(q.params.to, '2026-12-05 21:00:00');
  assert.match(q.where, /julianday\(h\.created_at\) < julianday\(@to\)/);
});
