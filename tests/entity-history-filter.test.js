import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entityHistoryItems } from '../src/entity-history-filter.js';

const contactCard = {
  created_at: '2026-10-01 08:30:00',
  activity: [{ id: 1, author: 'Анна', event: 'Изменён ответственный', created_at: '2026-10-02 09:00:00' }],
  timeline_notes: [{ id: 2, author: 'Илья', body: 'Обсудили пилот', created_at: '2026-10-03 09:00:00' }],
  tasks: [
    {
      id: 3,
      title: 'Позвонить по договору',
      task_type: 'Связаться',
      owner_name: 'Мария',
      created_at: '2026-10-04 09:00:00',
      due_at: '2099-10-04T09:00:00.000Z',
      completed_at: null,
    },
  ],
};

test('поиск по истории карточки находит события, заметки и будущие задачи', () => {
  const history = (...args) => entityHistoryItems(contactCard, ...args);
  const checks = [
    [['contact'], 'type', ['note', 'event', 'event']],
    [['contact', 'ПИЛОТ'], 'type', ['note']],
    [['contact', 'договору'], 'id', [3]],
    [['contact', '', 'task'], 'id', [3]],
    [['contact', '', 'event'], 'event', ['Изменён ответственный', 'Контакт создан']],
    [['company', 'Компания создана'], 'event', ['Компания создана']],
  ];
  for (const [args, field, expected] of checks) {
    assert.deepEqual(
      history(...args).map(item => item[field]),
      expected,
      JSON.stringify(args),
    );
  }
});
