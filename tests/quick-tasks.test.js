// Быстрые сроки задач: «Пинганул» ставит следующий пинг через N рабочих дней, «Перенести» —
// +1 час, завтра, понедельник, через N р. д.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'Europe/Moscow';
const { addWorkdays, blockMoveOptions, nextMonday, rescheduleOptions } = await import('../src/quick-tasks.js');
const day = d =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;

test('рабочие дни пропускают субботу и воскресенье', () => {
  // пятница 27.11.2026 + 3 р. д. → среда 02.12, 10:00
  assert.equal(day(addWorkdays(new Date('2026-11-27T15:00:00+03:00'), 3)), '2026-12-02 10:00');
  // суббота 28.11 + 1 р. д. → понедельник 30.11
  assert.equal(day(addWorkdays(new Date('2026-11-28T12:00:00+03:00'), 1)), '2026-11-30 10:00');
  // воскресенье + 1 р. д. → понедельник
  assert.equal(day(addWorkdays(new Date('2026-11-29T12:00:00+03:00'), 1)), '2026-11-30 10:00');
});

test('понедельник — следующий, даже если сегодня понедельник', () => {
  assert.equal(day(nextMonday(new Date('2026-11-30T09:00:00+03:00'))), '2026-12-07 10:00');
  assert.equal(day(nextMonday(new Date('2026-11-27T09:00:00+03:00'))), '2026-11-30 10:00');
});

test('варианты переноса', () => {
  const now = new Date('2026-11-27T15:20:00+03:00');
  const [hour, tomorrow, monday, workdays] = rescheduleOptions(now, 5);
  assert.equal(day(hour.due), '2026-11-27 16:20');
  assert.equal(day(tomorrow.due), '2026-11-28 10:00');
  assert.equal(day(monday.due), '2026-11-30 10:00');
  assert.equal(day(workdays.due), '2026-12-04 10:00');
  assert.equal(workdays.days, 5);
});

test('перенос в блоке задачи: завтра, через неделю, через месяц — 10:00; конец месяца не перескакивает', () => {
  const [tomorrow, week, month] = blockMoveOptions(new Date('2026-12-03T15:20:00+03:00'));
  assert.deepEqual([tomorrow.key, week.key, month.key], ['tomorrow', 'week', 'month']);
  assert.equal(day(tomorrow.due), '2026-12-04 10:00');
  assert.equal(day(week.due), '2026-12-10 10:00');
  assert.equal(day(month.due), '2027-01-03 10:00');
  // 31 января + месяц — последний день февраля, а не 3 марта
  assert.equal(day(blockMoveOptions(new Date('2027-01-31T12:00:00+03:00'))[2].due), '2027-02-28 10:00');
});
