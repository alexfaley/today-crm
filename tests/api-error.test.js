// Текст ошибки запроса. 401 без ответа CRM — это замок сервера (пароль
// входа на сайт в окне браузера), а не неверный пароль сотрудника: CRM отвечает своим текстом.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorText } from '../src/api-error.js';

test('ответ CRM с текстом — показываем его', () => {
  assert.equal(errorText(401, { error: 'Неверный email или пароль' }), 'Неверный email или пароль');
});

test('401 без ответа CRM — замок сервера', () => {
  assert.equal(errorText(401, {}), 'Сервер не пустил: нужен пароль входа на сайт');
});

test('прочие коды без текста — номер ошибки', () => {
  assert.equal(errorText(502, {}), 'Ошибка 502');
});
