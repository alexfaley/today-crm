import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDateText, parseTimeText, dateText } from '../src/due-input.js';

const now = new Date(2026, 10, 24, 0, 30);

test('дата с клавиатуры: полная, короткая, без точек', () => {
  assert.equal(parseDateText('24.11.2026', now), '2026-11-24');
  assert.equal(parseDateText('1.12.26', now), '2026-12-01');
  assert.equal(parseDateText('5.1', now), '2026-01-05');
  assert.equal(parseDateText('28', now), '2026-11-28');
  assert.equal(parseDateText('241126', now), '2026-11-24');
  assert.equal(parseDateText('01022027', now), '2027-02-01');
  assert.equal(parseDateText('25 12 2026', now), '2026-12-25');
});

test('дата с клавиатуры: неверная — null', () => {
  assert.equal(parseDateText('', now), null);
  assert.equal(parseDateText('31.02.2026', now), null);
  assert.equal(parseDateText('12.13', now), null);
  assert.equal(parseDateText('1.1.202', now), null);
  assert.equal(parseDateText('абв', now), null);
});

test('время с клавиатуры', () => {
  assert.equal(parseTimeText('10:30'), '10:30');
  assert.equal(parseTimeText('9.05'), '09:05');
  assert.equal(parseTimeText('930'), '09:30');
  assert.equal(parseTimeText('1745'), '17:45');
  assert.equal(parseTimeText('9'), '09:00');
  assert.equal(parseTimeText(''), '');
  assert.equal(parseTimeText('24:00'), null);
  assert.equal(parseTimeText('10:60'), null);
  assert.equal(parseTimeText('12345'), null);
});

test('дата для поля ввода', () => {
  assert.equal(dateText('2026-11-24'), '24.11.2026');
  assert.equal(dateText(''), '');
});

test('срок из окна → поля задачи и обратно', async () => {
  const { dueFromPick, pickFromDue } = await import('../src/due-input.js');
  const timed = dueFromPick({ date: '2026-11-26', time: '10:30' }, 45);
  assert.equal(timed.all_day, false);
  assert.equal(timed.duration_minutes, 45);
  assert.deepEqual(pickFromDue({ due_at: timed.due_at, all_day: false }), { date: '2026-11-26', time: '10:30' });
  const allDay = dueFromPick({ date: '2026-11-26', time: '' }, 45);
  assert.equal(allDay.all_day, true);
  assert.equal(allDay.duration_minutes, 0);
  assert.deepEqual(pickFromDue({ due_at: allDay.due_at, all_day: true }), { date: '2026-11-26', time: '' });
});
