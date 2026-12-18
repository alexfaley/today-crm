// Защита на входе: формулы в выгрузке CSV гасятся, запись в /api только со своего сайта, подбор пароля тормозится.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteCsvCell } from '../server/csv.js';
import { ADMIN_LOGIN, startApi } from './api-harness.mjs';

test('выгрузка в CSV обезвреживает формулы таблиц в пользовательских ячейках', () => {
  const expected = new Map([
    ['=HYPERLINK("https://example.test")', `"'=HYPERLINK(""https://example.test"")"`],
    ['  +SUM(1,2)', `"'+SUM(1,2)"`],
    ['Regular "client"', '"Regular ""client"""'],
  ]);
  for (const [cell, quoted] of expected) assert.equal(quoteCsvCell(cell), quoted, cell);
});

test('запись с чужого источника отклоняется, повторные неудачные входы тормозятся', async () => {
  const { base } = await startApi('security');
  const origin = new URL(base).origin;
  // вход без куки: каждый раз как новый браузер
  const logIn = (password, headers = {}) =>
    fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ ...ADMIN_LOGIN, password }),
    });

  const ok = await logIn(ADMIN_LOGIN.password);
  assert.equal(ok.status, 200);
  assert.ok(ok.headers.get('set-cookie'), 'вход выдаёт куку');
  assert.deepEqual(
    ['cache-control', 'x-content-type-options'].map(name => ok.headers.get(name)),
    ['no-store', 'nosniff'],
  );

  const bySource = new Map([
    [JSON.stringify({ Origin: 'https://evil.example' }), 403],
    [JSON.stringify({ 'Sec-Fetch-Site': 'same-site' }), 403],
    [JSON.stringify({ Origin: origin }), 200],
  ]);
  for (const [headers, status] of bySource)
    assert.equal((await logIn(ADMIN_LOGIN.password, JSON.parse(headers))).status, status, headers);

  for (let attempt = 1; attempt <= 20; attempt++)
    assert.equal((await logIn('wrong-password')).status, 401, `неверный пароль, попытка ${attempt}`);
  const blocked = await logIn(ADMIN_LOGIN.password);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
});
