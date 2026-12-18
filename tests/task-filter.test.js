import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyTaskFilter, matchTaskFilter, matchTaskState, periodOf } from '../src/task-filter.js';

test('фильтр задач сочетает ответственного, тип, дату и просрочку', () => {
  const task = { owner_id: 7, task_type: 'Встреча', due_at: '2026-10-13T12:00:00.000Z', completed_at: null };
  const now = new Date('2026-10-13T13:00:00.000Z');
  const matches = (override, userId = 7, subject = task) =>
    matchTaskFilter(subject, { ...emptyTaskFilter, ...override }, userId, now);

  assert.ok(matches({}));
  assert.ok(matches({ preset: 'mine' }));
  assert.ok(!matches({ preset: 'mine' }, 8));
  assert.ok(matches({ preset: 'overdue' }));
  assert.ok(!matches({ preset: 'overdue' }, 7, { ...task, completed_at: '2026-10-13T12:30:00.000Z' }));
  assert.ok(!matches({ type: 'Письмо' }));
  assert.ok(!matches({ owner: '8' }));
  assert.ok(!matches({ dueFrom: '2026-10-14' }));
});

test('today CRM: вкладка «Просроченные» — только открытые задачи со сроком в прошлом', () => {
  const now = new Date('2026-11-22T12:00:00Z');
  const late = { due_at: '2026-11-21T10:00:00.000Z' },
    soon = { due_at: '2026-11-23T10:00:00.000Z' },
    noDue = { due_at: null },
    lateDone = { due_at: '2026-11-20T10:00:00.000Z', completed_at: '2026-11-21 08:00:00' };
  assert.deepEqual(
    [late, soon, noDue, lateDone].map(t => matchTaskState(t, 'overdue', now)),
    [true, false, false, false],
  );
  assert.deepEqual(
    [late, soon, noDue, lateDone].map(t => matchTaskState(t, 'open', now)),
    [true, true, true, false],
  );
  assert.deepEqual(
    [late, lateDone].map(t => matchTaskState(t, 'done', now)),
    [false, true],
  );
  assert.ok([late, lateDone].every(t => matchTaskState(t, 'all', now)));
  // «На сегодня»: срок в сегодняшнем дне, прошедшее сегодня время тоже; завершённые — нет
  const local = (h, d = 0) => {
    const x = new Date(now);
    x.setDate(x.getDate() + d);
    x.setHours(h, 0, 0, 0);
    return x.toISOString();
  };
  const todayEarly = { due_at: local(1) },
    todayLate = { due_at: local(23) },
    tomorrow = { due_at: local(10, 1) },
    todayDone = { due_at: local(9), completed_at: '2026-11-22 08:00:00' };
  assert.deepEqual(
    [todayEarly, todayLate, tomorrow, todayDone, noDue].map(t => matchTaskState(t, 'today', now)),
    [true, true, false, false, false],
  );
});

test('today CRM: «Дата» с мультивыбором — подходит любой из отмеченных периодов или свои даты', () => {
  const now = new Date(2026, 10, 18, 12); // среда 18.11.2026, местное время
  const at = (d, h = 10) => ({ due_at: new Date(2026, 10, d, h).toISOString(), completed_at: null });
  const f = extra => ({ ...emptyTaskFilter, ...extra });
  assert.deepEqual(periodOf('nextweek', now), ['2026-11-23', '2026-11-29']);
  const tasks = {
    today: at(18),
    tomorrow: at(19),
    friday: at(20),
    nextMon: at(23),
    dec: at(31 + 5),
    none: { due_at: null },
  };
  const pass = filter =>
    Object.entries(tasks)
      .filter(([, t]) => matchTaskFilter(t, filter, 1, now))
      .map(([k]) => k);
  assert.deepEqual(pass(f({ duePeriods: ['today'] })), ['today']);
  assert.deepEqual(
    pass(f({ duePeriods: ['today', 'nextweek'] })),
    ['today', 'nextMon'],
    'сегодня или следующая неделя',
  );
  assert.deepEqual(
    pass(f({ duePeriods: ['tomorrow'], dueFrom: '2026-12-01', dueTo: '2026-12-31' })),
    ['tomorrow', 'dec'],
    'период или свои даты',
  );
  assert.deepEqual(pass(f({ duePeriods: [] })).length, 6, 'ничего не отмечено — фильтра нет');
  assert.deepEqual(pass(f({ duePeriods: ['old-key'] })).length, 6, 'неизвестный ключ не фильтрует');
});

test('today CRM: плашки фильтра задач в строке поиска', async () => {
  const { taskFilterChips } = await import('../src/task-filter.js');
  const ctx = {
    users: [
      { id: 1, name: 'Маша' },
      { id: 2, name: 'Павел' },
    ],
    pipelines: [
      { id: 5, name: 'Атланты' },
      { id: 6, name: 'Форум' },
    ],
    types: ['Связаться', 'пинг'],
  };
  assert.deepEqual(taskFilterChips(emptyTaskFilter, 'open', ctx), [], 'по умолчанию плашек нет');
  const f = {
    ...emptyTaskFilter,
    important: true,
    duePeriods: ['today', 'tomorrow'],
    types: ['пинг'],
    owners: ['1', '2'],
    pipelines: ['∅'],
  };
  const chips = taskFilterChips(f, 'all', ctx);
  assert.deepEqual(
    chips.map(c => c.label),
    ['Все задачи', 'Важные', 'Срок: Сегодня, Завтра', 'Тип: пинг', 'Воронка: ничего'],
  );
  const noDue = chips.find(c => c.key === 'due').remove();
  assert.deepEqual([noDue.filter.duePeriods, noDue.state], [[], 'all']);
  assert.equal(chips[0].remove().state, 'open');
  assert.deepEqual(
    taskFilterChips({ ...emptyTaskFilter, preset: 'mine' }, 'open', ctx).map(c => c.label),
    ['Только мои задачи'],
  );
});

test('today CRM: счётчик задач сверху считает то же, что видно в списке', async () => {
  const { visibleTasks } = await import('../src/task-filter.js');
  const now = new Date('2026-11-22T12:00:00Z');
  const tasks = [
    { owner_id: 2, title: 'a', due_at: '2026-11-25T10:00:00Z' },
    { owner_id: 3, title: 'b', due_at: '2026-11-25T10:00:00Z', completed_at: '2026-11-19 08:00:00' },
    { owner_id: 3, title: 'c', due_at: '2026-11-26T10:00:00Z' },
  ];
  assert.equal(
    visibleTasks(tasks, { state: 'open', filter: { ...emptyTaskFilter, owners: ['3'] }, userId: 2, now }).length,
    1,
  );
  assert.equal(
    visibleTasks(tasks, { state: 'all', filter: { ...emptyTaskFilter, owners: ['3'] }, userId: 2, now }).length,
    2,
  );
  assert.equal(visibleTasks(tasks, { state: 'open', filter: emptyTaskFilter, search: 'C', userId: 2, now }).length, 1);
});

test('today CRM: пустой список подсказывает вкладки, где по тем же фильтрам задачи есть', async () => {
  const { emptyTaskHints, taskNoun } = await import('../src/task-filter.js');
  const now = new Date('2026-11-22T12:00:00Z');
  const tasks = [
    { owner_id: 3, title: 'a', due_at: '2026-11-18T06:30:00Z', completed_at: '2026-11-19 08:00:00' },
    { owner_id: 3, title: 'b', due_at: '2026-11-25T10:00:00Z', completed_at: '2026-11-19 08:00:00' },
    { owner_id: 2, title: 'c', due_at: '2026-11-25T10:00:00Z' },
  ];
  const hints = emptyTaskHints(tasks, { state: 'open', filter: { ...emptyTaskFilter, owners: ['3'] }, userId: 2, now });
  assert.deepEqual(
    hints.map(h => [h.state, h.count]),
    [['done', 2]],
  );
  assert.deepEqual([1, 2, 5, 11, 21, 34].map(taskNoun), ['задача', 'задачи', 'задач', 'задач', 'задача', 'задачи']);
});
