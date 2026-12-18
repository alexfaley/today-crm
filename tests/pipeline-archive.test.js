import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('воронку можно переименовать, отправить в архив и вернуть; удалить — только пустую', async () => {
  const { base, close } = await openServer('pipeline');
  const request = cookieClient(base);
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const busy = await request('/pipelines', 'POST', { name: 'Рабочая' }, 201);
    const empty = await request('/pipelines', 'POST', { name: 'Пустая' }, 201);
    const [stage] = await request(`/stages?pipeline_id=${busy.id}`);
    await request('/deals', 'POST', { name: 'Сделка', stage_id: stage.id }, 201);

    assert.equal((await request(`/pipelines/${busy.id}`, 'PATCH', { name: 'Старая работа' })).name, 'Старая работа');
    await request(`/pipelines/${busy.id}`, 'PATCH', { name: ' ' }, 400);
    await request(`/pipelines/${busy.id}`, 'PATCH', { archived: 'да' }, 400);

    const archived = await request(`/pipelines/${busy.id}`, 'PATCH', { archived: true });
    assert.ok(archived.archived_at);
    assert.ok((await request('/pipelines')).find(p => p.id === busy.id).archived_at);
    assert.equal((await request(`/pipelines/${busy.id}`, 'PATCH', { archived: false })).archived_at, null);

    const refused = await request(`/pipelines/${busy.id}`, 'DELETE', null, 409);
    assert.match(refused.error, /сделки/);
    await request(`/pipelines/${empty.id}`, 'DELETE');
    assert.equal(
      (await request('/pipelines')).some(p => p.id === empty.id),
      false,
    );
    await request(`/pipelines/${empty.id}`, 'DELETE', null, 404);
  } finally {
    await close();
  }
});
