// Напоминание «Расскажите о today CRM»: всем сотрудникам один раз через 2 недели после установки,
// красная цифра у «Поддержать проект», гаснет после просмотра раздела.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shareDue } from '../server/share-reminder.js';

const DAY = 86_400_000;
const installed = '2026-12-01 10:00:00';
const at = days => new Date(Date.parse('2026-12-01T10:00:00Z') + days * DAY);

test('напоминание о рассказе: через 14 дней, один раз, у каждого своё', () => {
  assert.equal(shareDue(installed, '', at(13)), false, 'раньше двух недель — нет');
  assert.equal(shareDue(installed, '', at(14)), true);
  assert.equal(shareDue(installed, '', at(200)), true, 'не открывал раздел — висит');
  assert.equal(shareDue(installed, at(15).toISOString(), at(16)), false, 'открыл раздел — гаснет навсегда');
  assert.equal(shareDue(null, '', at(30)), false, 'нет сотрудников — нет');
});
