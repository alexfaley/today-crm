// Напоминание «Поддержать проект»: неделя, 1, 3, 6 месяцев, год, дальше каждые полгода
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDue, lastMilestone } from '../server/donate-reminder.js';

const installed = '2026-01-10 09:00:00';
const at = s => new Date(s);
const iso = d => d?.toISOString().slice(0, 10);

test('сроки напоминания: неделя, 1, 3, 6 мес., год, дальше каждые 6 мес.', () => {
  assert.equal(lastMilestone(installed, at('2026-01-16T00:00:00Z')), null, 'первые 6 дней — тишина');
  assert.equal(iso(lastMilestone(installed, at('2026-01-17T10:00:00Z'))), '2026-01-17');
  assert.equal(iso(lastMilestone(installed, at('2026-02-11T00:00:00Z'))), '2026-02-10');
  assert.equal(iso(lastMilestone(installed, at('2026-05-01T00:00:00Z'))), '2026-04-10');
  assert.equal(iso(lastMilestone(installed, at('2026-12-01T00:00:00Z'))), '2026-07-10');
  assert.equal(iso(lastMilestone(installed, at('2027-03-01T00:00:00Z'))), '2027-01-10');
  assert.equal(iso(lastMilestone(installed, at('2027-08-01T00:00:00Z'))), '2027-07-10');
  assert.equal(iso(lastMilestone(installed, at('2029-02-01T00:00:00Z'))), '2029-01-10');
});

test('открыл раздел — цифра гаснет до следующего срока', () => {
  const now = at('2026-02-20T00:00:00Z');
  assert.equal(isDue(installed, '', now), true);
  assert.equal(isDue(installed, '2026-02-15T12:00:00Z', now), false, 'видел после срока 10.02');
  assert.equal(isDue(installed, '2026-02-01T12:00:00Z', now), true, 'видел до срока 10.02');
  assert.equal(isDue(installed, '2026-02-15T12:00:00Z', at('2026-04-11T00:00:00Z')), true, 'наступил срок 3 месяцев');
  assert.equal(isDue(null, '', now), false);
});
