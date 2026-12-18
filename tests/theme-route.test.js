// Тема у сотрудника на сервере: телефон берёт тот же выбор, что компьютер.
// 'auto', 'light', 'graphite' — выбор человека, '' — ещё не выбирал; приходит при входе и в /api/me.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('тема сотрудника: сохраняется на сервере и приходит при входе', async () => {
  const { base, close } = await openServer('theme');
  // у каждого «браузера» своя кука
  const browser = () => cookieClient(base);
  try {
    const desk = browser();
    await desk('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'admin-password-1' });
    assert.equal((await desk('/me')).theme, '');
    assert.deepEqual(await desk('/me/theme', 'PUT', { theme: 'graphite' }), { theme: 'graphite' });
    await desk('/me/theme', 'PUT', { theme: 'pink' }, 400);
    assert.equal((await desk('/me')).theme, 'graphite');

    const phone = browser();
    const login = await phone('/login', 'POST', { email: 'a@example.test', password: 'admin-password-1' });
    assert.equal(login.theme, 'graphite');
    await phone('/me/theme', 'PUT', { theme: 'auto' });
    assert.equal((await desk('/me')).theme, 'auto');
  } finally {
    await close();
  }
});
