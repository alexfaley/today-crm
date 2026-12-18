// today CRM: цвета тегов — общий цвет на имя тега, переезжает при переименовании, уходит при удалении;
// «Ваши цвета» в палитре — свои цвета этапов и тегов.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('цвета тегов: сохранение, переименование, удаление, свои цвета', async () => {
  const { base, close } = await openServer('tag-colors');
  const request = cookieClient(base);
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'test-password-123' });
    const [pipeline] = await request('/pipelines');
    const [stage] = await request(`/stages?pipeline_id=${pipeline.id}`);
    await request('/deals', 'POST', { name: 'С тегом', stage_id: stage.id, tags: 'Горячий, GEF' }, 201);

    assert.deepEqual(await request('/tag-colors', 'PUT', { tag: 'горячий', color: '#F08C2E' }), { горячий: '#f08c2e' });
    await request('/tag-colors', 'PUT', { tag: 'GEF', color: 'red' }, 400);
    const tags = await request('/deal-tags');
    assert.equal(tags.find(t => t.name === 'Горячий').color, '#f08c2e');
    assert.equal(tags.find(t => t.name === 'GEF').color, '');

    await request('/deal-tags/rename', 'POST', { from: 'Горячий', to: 'Тёплый' });
    assert.deepEqual(await request('/tag-colors'), { тёплый: '#f08c2e' });

    await request('/stages/' + stage.id, 'PATCH', { name: stage.name, color: '#123456' });
    const used = await request('/colors/used');
    assert.ok(used.includes('#123456') && used.includes('#f08c2e'));

    await request('/deal-tags/delete', 'POST', { tag: 'Тёплый' });
    assert.deepEqual(await request('/tag-colors'), {});
    await request('/tag-colors', 'PUT', { tag: 'GEF', color: '#4caf50' });
    await request('/tag-colors', 'PUT', { tag: 'GEF', color: '' });
    assert.deepEqual(await request('/tag-colors'), {});
  } finally {
    await close();
  }
});
