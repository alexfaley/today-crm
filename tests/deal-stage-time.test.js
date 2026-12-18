import assert from 'node:assert/strict';
import test from 'node:test';
import { stageDuration } from '../src/deal-stage-time.js';

test('возраст этапа считается от последнего перехода, дни склоняются по-русски', () => {
  const reference = new Date(Date.UTC(2026, 9, 13, 12));
  const expected = {
    '2026-10-13 11:00:00': '0 дней',
    '2026-10-12 12:00:00': '1 день',
    '2026-10-11 12:00:00': '2 дня',
    '2026-10-02 12:00:00': '11 дней',
    '2026-09-22 12:00:00': '21 день',
  };
  for (const [since, label] of Object.entries(expected)) assert.equal(stageDuration(since, reference), label, since);
});
