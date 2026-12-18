import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

// Поля «видно в сделке всегда»: настраивает только администратор, ключи — поля сделки, null — сброс.
test('поля «видно всегда»: только администратор, только поля сделки, сброс в null', async () => {
  const { db, base, close } = await openServer('fields-shown');
  const request = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const field = await request(
      '/custom-fields',
      'POST',
      { entity_type: 'deal', name: 'Роль ЛПР', field_type: 'text' },
      201,
    );
    const contactField = await request(
      '/custom-fields',
      'POST',
      { entity_type: 'contact', name: 'ИНН', field_type: 'text' },
      201,
    );
    assert.equal(await request('/deal-fields-shown'), null);

    const keys = ['price', `field:${field.id}`];
    assert.deepEqual(await request('/deal-fields-shown', 'PUT', { keys }), keys);
    assert.deepEqual(await request('/deal-fields-shown'), keys);
    await request('/deal-fields-shown', 'PUT', { keys: [`field:${contactField.id}`] }, 400);
    await request('/deal-fields-shown', 'PUT', { keys: ['price', 'price'] }, 400);
    await request('/deal-fields-shown', 'PUT', { keys: 'price' }, 400);

    await request(
      '/users',
      'POST',
      {
        name: 'Менеджер',
        email: 'member@example.test',
        password: 'member-password',
        role_id: roleForOld(db, { role: 'member' }),
      },
      201,
    );
    await request('/login', 'POST', { email: 'member@example.test', password: 'member-password' });
    assert.deepEqual(await request('/deal-fields-shown'), keys);
    await request('/deal-fields-shown', 'PUT', { keys: ['source'] }, 403);

    await request('/login', 'POST', { email: 'admin@example.test', password: 'passphrase-for-tests' });
    assert.equal(await request('/deal-fields-shown', 'PUT', { keys: null }), null);
    assert.equal(await request('/deal-fields-shown'), null);
  } finally {
    await close();
  }
});
