import test from 'node:test';
import assert from 'node:assert/strict';
import { journalDay, journalTime } from '../src/journal-date.js';

test('день журнала: сегодня, вчера, завтра и дата числами', () => {
  const now = new Date(2026, 10, 22, 12, 0);
  const at = (d, h = 10) => new Date(2026, 10, d, h, 5).toISOString();
  assert.equal(journalDay(at(22), now), 'Сегодня');
  assert.equal(journalDay(at(21), now), 'Вчера');
  assert.equal(journalDay(at(23), now), 'Завтра');
  assert.equal(journalDay(at(17), now), '17.11.2026');
  assert.equal(journalDay('', now), '');
});

test('время записи без даты', () => {
  assert.equal(journalTime(new Date(2026, 10, 17, 12, 52).toISOString()), '12:52');
  assert.equal(journalTime(null), '');
});
