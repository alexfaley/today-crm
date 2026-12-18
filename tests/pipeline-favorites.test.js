// Избранные воронки: у каждого сотрудника своё
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('избранные воронки: свои у каждого, порядок отметки, архив и удаление воронки', async () => {
  const { db, base, close } = await openServer('pfav');
  const request = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const adminCookie = request.cookie;
    const A = (await request('/pipelines', 'POST', { name: 'A' }, 201)).id,
      B = (await request('/pipelines', 'POST', { name: 'B' }, 201)).id,
      C = (await request('/pipelines', 'POST', { name: 'C' }, 201)).id;
    await request(
      '/users',
      'POST',
      {
        name: 'Ольга',
        email: 'o@example.test',
        password: 'olga-password-1',
        role_id: roleForOld(db, { role: 'member' }),
      },
      201,
    );

    assert.deepEqual(await request('/pipeline-favorites'), []);
    await request(`/pipeline-favorites/${B}`, 'PUT');
    await request(`/pipeline-favorites/${A}`, 'PUT');
    await request(`/pipeline-favorites/${B}`, 'PUT'); // повтор не дублирует и не двигает
    assert.deepEqual(await request('/pipeline-favorites'), [B, A], 'в порядке отметки');
    await request('/pipeline-favorites/99999', 'PUT', null, 404);

    await request('/pipeline-favorites', 'PUT', { ids: [A, B] });
    assert.deepEqual(await request('/pipeline-favorites'), [A, B]);
    await request('/pipeline-favorites', 'PUT', { ids: [A] }, 409);
    await request('/pipeline-favorites', 'PUT', { ids: [A, B, C] }, 409);
    await request('/pipeline-favorites', 'PUT', { ids: 'A' }, 400);

    // у менеджера своё избранное, и отмечать может он сам
    request.cookie = '';
    await request('/login', 'POST', { email: 'o@example.test', password: 'olga-password-1' });
    assert.deepEqual(await request('/pipeline-favorites'), []);
    await request(`/pipeline-favorites/${C}`, 'PUT');
    assert.deepEqual(await request('/pipeline-favorites'), [C]);
    request.cookie = adminCookie;
    assert.deepEqual(await request('/pipeline-favorites'), [A, B]);

    // снять отметку; удалённая воронка уходит из избранного; архивная отметку хранит
    await request(`/pipeline-favorites/${A}`, 'DELETE');
    assert.deepEqual(await request('/pipeline-favorites'), [B]);
    await request(`/pipelines/${B}`, 'PATCH', { archived: true });
    assert.deepEqual(await request('/pipeline-favorites'), [B], 'архивная остаётся отмеченной');
    await request(`/pipelines/${B}`, 'DELETE');
    assert.deepEqual(await request('/pipeline-favorites'), []);
  } finally {
    await close();
  }
});
