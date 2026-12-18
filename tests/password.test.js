// Смена пароля: свой — старый + новый, остальные входы завершаются; администратор задаёт новый
// пароль сотруднику — все входы сотрудника завершаются. Сотрудник чужой пароль сменить не может.
import { test } from 'node:test';
import { cookieClient, openServer } from './api-harness.mjs';

test('смена пароля: своя и администратором', async () => {
  const { db, base, close } = await openServer('password');
  const { roleForOld } = await import('../server/access/migrate.js');
  // у каждого «браузера» своя кука
  const browser = () => cookieClient(base);
  try {
    const admin = browser();
    await admin('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'admin-password-1' });
    const olga = (
      await admin(
        '/users',
        'POST',
        {
          name: 'Ольга',
          email: 'o@example.test',
          password: 'olga-password-1',
          role_id: roleForOld(db, { role: 'member' }),
        },
        201,
      )
    ).id;

    // своя смена: на другом устройстве вход завершается, в этом окне — нет
    const phone = browser(),
      laptop = browser();
    await phone('/login', 'POST', { email: 'o@example.test', password: 'olga-password-1' });
    await laptop('/login', 'POST', { email: 'o@example.test', password: 'olga-password-1' });
    await laptop('/me/password', 'POST', { current: 'wrong-password', next: 'olga-password-2' }, 400);
    await laptop('/me/password', 'POST', { current: 'olga-password-1', next: 'short' }, 400);
    await laptop('/me/password', 'POST', { current: 'olga-password-1', next: 'olga-password-1' }, 400);
    await laptop('/me/password', 'POST', { current: 'olga-password-1', next: 'olga-password-2' });
    await laptop('/me');
    await phone('/me', 'GET', null, 401);
    await browser()('/login', 'POST', { email: 'o@example.test', password: 'olga-password-1' }, 401);
    await browser()('/login', 'POST', { email: 'o@example.test', password: 'olga-password-2' });

    // сотрудник не задаёт пароль другим
    await laptop(`/users/1/password`, 'POST', { password: 'hacked-password' }, 403);

    // администратор задаёт новый пароль: все входы сотрудника завершаются
    await admin(`/users/${olga}/password`, 'POST', { password: 'short' }, 400);
    await admin(`/users/999/password`, 'POST', { password: 'whatever-password' }, 404);
    await admin(`/users/${olga}/password`, 'POST', { password: 'olga-password-3' });
    await laptop('/me', 'GET', null, 401);
    await browser()('/login', 'POST', { email: 'o@example.test', password: 'olga-password-3' });
    await admin('/me');
  } finally {
    await close();
  }
});
