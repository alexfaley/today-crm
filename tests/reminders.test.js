import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daySummary, dueTasks, summaryText } from '../src/reminder-schedule.js';

// Напоминания: только свои открытые задачи со временем, срок — за последние 15 минут; сводка на день.
const now = new Date(2026, 10, 23, 9, 30);
const at = (h, m, day = 23) => new Date(2026, 10, day, h, m).toISOString();
const tasks = [
  { id: 1, owner_id: 7, due_at: at(9, 25) },
  { id: 2, owner_id: 7, due_at: at(9, 0) },
  { id: 3, owner_id: 7, due_at: at(9, 28), completed_at: at(9, 29) },
  { id: 4, owner_id: 8, due_at: at(9, 29) },
  { id: 5, owner_id: 7, due_at: at(0, 0), all_day: 1 },
  { id: 6, owner_id: 7, due_at: at(18, 0) },
  { id: 7, owner_id: 7, due_at: at(0, 0, 22), all_day: 1 },
  { id: 8, owner_id: 7, due_at: at(10, 0, 24) },
  { id: 9, owner_id: 7, due_at: null },
];

test('напоминание в срок: свои, открытые, со временем, не старше 15 минут', () => {
  assert.deepEqual(
    dueTasks(tasks, 7, now).map(task => task.id),
    [1],
  );
});

test('сводка на день: сегодня и просрочено', () => {
  // сегодня: 5 (весь день), 6 (18:00); просрочено: 1 и 2 (время прошло), 7 (вчера весь день)
  assert.deepEqual(daySummary(tasks, 7, now), { today: 2, overdue: 3 });
  assert.equal(summaryText({ today: 2, overdue: 3 }), 'На сегодня 2 задачи, просрочено 3');
  assert.equal(summaryText({ today: 0, overdue: 1 }), 'На сегодня задач нет, просрочено 1');
  assert.equal(summaryText({ today: 21, overdue: 0 }), 'На сегодня 21 задача');
});
