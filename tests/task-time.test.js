import assert from 'node:assert/strict';
import test from 'node:test';
import { isUpcomingTask, taskBoardSchedule } from '../src/task-time.js';

// срок задачи: локальное время (год, месяц с нуля, день, час)
const dueAt = (year, month, day, hour) => new Date(year, month, day, hour).toISOString();

test('доска задач показывает русские относительные даты на стыке месяцев', () => {
  const now = new Date(2026, 9, 31, 12);
  const rows = [
    [{ due_at: dueAt(2026, 9, 30, 10) }, 'Вчера, 10:00'],
    [{ due_at: dueAt(2026, 9, 31, 11) }, 'Сегодня, 11:00'],
    [{ due_at: dueAt(2026, 10, 1, 10), duration_minutes: 30 }, 'Завтра, 10:00 - 10:30'],
    [{ due_at: dueAt(2026, 10, 2, 10), all_day: true }, '02.11.2026, Весь день'],
  ];
  for (const [task, label] of rows) assert.equal(taskBoardSchedule(task, now), label);
});

test('будущие открытые задачи не смешиваются с историей действий', () => {
  const now = new Date(2026, 9, 13, 12);
  const tomorrowMorning = dueAt(2026, 9, 14, 10);
  assert.ok(isUpcomingTask({ due_at: tomorrowMorning }, now));
  assert.ok(!isUpcomingTask({ due_at: dueAt(2026, 9, 13, 23) }, now));
  assert.ok(!isUpcomingTask({ due_at: tomorrowMorning, completed_at: '2026-10-13T10:00:00.000Z' }, now));
});
