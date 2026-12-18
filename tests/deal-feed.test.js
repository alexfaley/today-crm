// Лента сделки: правки важности подряд — одной строкой, смена этапа — метками, месяцы.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupImportance, monthLabel, stageChange } from '../src/deal-feed.js';

const row = (id, event, at = '2026-11-23 10:00:00') => ({ id, type: 'activity', event, sort_at: at, created_at: at });

test('правки важности подряд за один день — одна группа, остальное как было', () => {
  const items = [
    row(1, 'Этап изменён: Новая'),
    row(2, 'Задача отмечена важной'),
    row(3, 'Задача больше не важная'),
    row(4, 'Задача отмечена важной'),
    row(5, 'Поле «Бюджет»: 0 ₽ → 10 ₽'),
    row(6, 'Задача больше не важная'),
    row(7, 'Задача отмечена важной', '2026-11-24 09:00:00'),
  ];
  const out = groupImportance(items);
  assert.deepEqual(
    out.map(item => (item.type === 'group' ? item.items.map(i => i.id) : item.id)),
    [1, [2, 3, 4], 5, 6, 7],
  );
  const group = out[1];
  assert.equal(group.event, 'Задача отмечена важной', 'итог — последняя правка');
  assert.equal(group.id, 'g2');
  // одиночная правка и правка другого дня не сворачиваются; заметки и задачи не трогаются
  assert.deepEqual(
    groupImportance([{ id: 9, type: 'note', sort_at: '2026-11-23 10:00:00' }, row(2, 'Задача отмечена важной')]).length,
    2,
  );
});

test('смена этапа разбирается на этап, воронку и примечание', () => {
  assert.deepEqual(stageChange('Этап изменён: Отправили КП'), { name: 'Отправили КП', pipeline: '', note: '' });
  assert.deepEqual(stageChange('Этап изменён: Закрыто · Перенос в воронку «Партнёры» · Дорого'), {
    name: 'Закрыто',
    pipeline: 'Партнёры',
    note: 'Дорого',
  });
  assert.equal(stageChange('Этап изменён через API: Новая').name, 'Новая');
  assert.equal(stageChange('Поле «Бюджет»: 0 → 1'), null);
});

test('заголовок месяца: без года в текущем году, с годом в другом', () => {
  const now = new Date('2026-11-23T12:00:00Z');
  assert.equal(monthLabel('2026-07-01 10:00:00', now), 'Июль');
  assert.equal(monthLabel('2025-12-15T10:00:00.000Z', now), 'Декабрь 2025');
});

test('открытые задачи: подпись срока, цвет и порядок', async () => {
  const { taskWhen, taskState, openTasksOrder } = await import('../src/deal-feed.js');
  const now = new Date(2026, 10, 23, 20, 0); // 23 ноября, 20:00 по местному времени
  const at = (d, h, m) => new Date(2026, 10, d, h, m).toISOString();
  const today = { id: 1, due_at: at(23, 21, 0), duration_minutes: 30 };
  const tomorrow = { id: 2, due_at: at(24, 23, 59), all_day: 1 };
  const yesterday = { id: 3, due_at: at(22, 15, 0) };
  const earlier = { id: 4, due_at: at(23, 10, 0) };
  const later = { id: 5, due_at: new Date(2027, 1, 20, 11, 30).toISOString(), duration_minutes: 30 };
  const none = { id: 6, due_at: null };
  assert.equal(taskWhen(today, now), 'Сегодня 21:00–21:30');
  assert.equal(taskWhen(tomorrow, now), 'Завтра');
  assert.equal(taskWhen(yesterday, now), 'Вчера 15:00');
  assert.equal(taskWhen(later, now), '20.02.2027 11:30–12:00');
  assert.equal(taskWhen(none, now), 'Без срока');
  assert.equal(taskState(today, now), 'today');
  assert.equal(taskState(earlier, now), 'overdue', 'сегодня, но время прошло');
  assert.equal(taskState(yesterday, now), 'overdue');
  assert.equal(taskState(tomorrow, now), 'future');
  assert.equal(taskState({ due_at: at(23, 0, 0), all_day: 1 }, now), 'today', 'весь день сегодня — не просрочена');
  assert.equal(taskState(none, now), 'none');
  assert.deepEqual(
    openTasksOrder([later, none, today, { id: 7, due_at: at(20, 9, 0), completed_at: 'x' }, yesterday, tomorrow]).map(
      t => t.id,
    ),
    [3, 1, 2, 5, 6],
  );
});

test('напоминание о просроченных: падежи', async () => {
  const { plural } = await import('../src/reminder-schedule.js');
  const say = n => `${n} ${plural(n, 'просроченная задача', 'просроченные задачи', 'просроченных задач')}`;
  assert.equal(say(1), '1 просроченная задача');
  assert.equal(say(2), '2 просроченные задачи');
  assert.equal(say(4), '4 просроченные задачи');
  assert.equal(say(5), '5 просроченных задач');
  assert.equal(say(11), '11 просроченных задач');
  assert.equal(say(21), '21 просроченная задача');
  assert.equal(say(22), '22 просроченные задачи');
});

test('короткий срок строки быстрого окна: вчера, сегодня, завтра, дд.мм, другой год — с годом', async () => {
  const { taskDay } = await import('../src/deal-feed.js');
  const now = new Date(2026, 10, 30, 12, 0);
  assert.equal(taskDay({ due_at: '2026-11-29T15:00' }, now), 'Вчера');
  assert.equal(taskDay({ due_at: '2026-11-30T09:00' }, now), 'Сегодня');
  assert.equal(taskDay({ due_at: '2026-12-01T09:00' }, now), 'Завтра');
  assert.equal(taskDay({ due_at: '2026-11-25T10:00' }, now), '25.11');
  assert.equal(taskDay({ due_at: '2027-01-05T10:00' }, now), '05.01.27');
  assert.equal(taskDay({ due_at: null }, now), 'Без срока');
});

test('просрочка задачи в днях, со скобками «(123 дня)»', async () => {
  const { overdueLabel } = await import('../src/deal-feed.js');
  const now = new Date(2026, 11, 6, 12, 0);
  const at = (d, h = 10) => new Date(2026, 11, d, h, 0).toISOString();
  assert.equal(overdueLabel({ due_at: at(6) }, now), '', 'просрочена сегодня — без счётчика');
  assert.equal(overdueLabel({ due_at: at(5) }, now), '(1 день)');
  assert.equal(overdueLabel({ due_at: at(3) }, now), '(3 дня)');
  assert.equal(overdueLabel({ due_at: new Date(2026, 7, 5, 9, 30).toISOString() }, now), '(123 дня)');
  assert.equal(overdueLabel({ due_at: at(7) }, now), '', 'будущая');
  assert.equal(overdueLabel({ due_at: at(6, 23), all_day: 1 }, now), '', 'весь день сегодня — не просрочена');
});
