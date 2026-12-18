// «Мои задачи» на телефоне: сервер хранит сроки в UTC строкой без пояса («2026-11-28 19:27:36»). Экран читал её как
// местное время, и в Москве задача становилась просроченной на 3 часа раньше (найдено на демо).
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'Europe/Moscow';
const { taskGroup, parseDue } = await import('../src/phone-tasks.js');

const utc = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

test('срок без пояса — это UTC: через час — сегодня, час назад — просрочено', () => {
  const now = new Date('2026-11-28T15:00:00Z'); // 18:00 по Москве
  assert.equal(taskGroup({ due_at: utc(now.getTime() + 36e5) }, now), 'today');
  assert.equal(taskGroup({ due_at: utc(now.getTime() - 36e5) }, now), 'overdue');
  assert.equal(parseDue('2026-11-28 19:27:36').toISOString(), '2026-11-28T19:27:36.000Z');
});

test('ISO с поясом, завтра по Москве, без срока', () => {
  const now = new Date('2026-11-28T15:00:00Z');
  assert.equal(taskGroup({ due_at: '2026-11-29T07:00:00.000Z' }, now), 'tomorrow');
  assert.equal(taskGroup({ due_at: '2026-11-28T20:30:00Z' }, now), 'today'); // 23:30 по Москве
  assert.equal(taskGroup({ due_at: '2026-11-28T21:30:00Z' }, now), 'tomorrow'); // 00:30 по Москве
  assert.equal(taskGroup({ due_at: '2026-12-05T07:00:00Z' }, now), 'later');
  assert.equal(taskGroup({ due_at: null }, now), 'none');
});
