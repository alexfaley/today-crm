// Группы воронок: группы, сквозной порядок, архив и удаление группы.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('группы воронок: создание, сквозной порядок, архив, удаление; правит только администратор', async () => {
  const { db, base, close } = await openServer('pgroups');
  const request = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  const pipelines = async () => Object.fromEntries((await request('/pipelines')).map(p => [p.id, p]));
  const groups = async () => Object.fromEntries((await request('/pipeline-groups')).map(g => [g.id, g]));
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const [first] = await request('/pipelines');
    const ids = {};
    for (const name of ['A', 'B', 'C', 'D']) ids[name] = (await request('/pipelines', 'POST', { name }, 201)).id;
    const { A, B, C, D } = ids;

    await request('/pipeline-groups', 'POST', { name: ' ' }, 400);
    const G = (await request('/pipeline-groups', 'POST', { name: 'CRG' }, 201)).id;
    const before = await pipelines();
    const maxActive = Math.max(...Object.values(before).map(p => p.sort_order));
    assert.ok((await groups())[G].sort_order > maxActive, 'новая группа — в конце общего списка');

    // сквозной порядок: первая, A, группа (C, B), D
    const order = [{ pipeline: first.id }, { pipeline: A }, { group: G, pipelines: [C, B] }, { pipeline: D }];
    await request('/pipeline-order', 'PUT', { items: order });
    let p = await pipelines();
    assert.deepEqual(
      [first.id, A, C, B, D].map(id => p[id].sort_order),
      [0, 1, 2, 3, 4],
    );
    assert.equal(p[C].group_id, G);
    assert.equal(p[B].group_id, G);
    assert.equal(p[A].group_id, null);
    assert.equal((await groups())[G].sort_order, p[C].sort_order, 'место группы — номер её первой воронки');

    // отказы: список устарел или с повтором — 409 с понятным текстом, порядок в базе не меняется; не список — 400
    const snapshot = async () =>
      JSON.stringify(Object.values(await pipelines()).map(x => [x.id, x.sort_order, x.group_id]));
    const kept = await snapshot();
    const bad = async items =>
      assert.match((await request('/pipeline-order', 'PUT', { items }, 409)).error, /Список воронок изменился/);
    await bad(order.filter(item => item.pipeline !== D));
    await bad([...order, { pipeline: A }]);
    await bad([...order, { pipeline: 99999 }]);
    await bad(order.filter(item => !item.group).concat({ pipeline: C }, { pipeline: B }));
    assert.match((await request('/pipeline-order', 'PUT', { items: 'не список' }, 400)).error, /все рабочие воронки/);
    assert.equal(await snapshot(), kept, 'отказы порядок не меняют');

    // архив: группа запоминается, возврат — в конец своей группы
    await request(`/pipelines/${C}`, 'PATCH', { archived: true });
    p = await pipelines();
    assert.equal(p[C].group_id, G);
    assert.ok(p[C].sort_order > Math.max(...[first.id, A, B, D].map(id => p[id].sort_order)));
    await bad(order);
    await request(`/pipelines/${C}`, 'PATCH', { archived: false });
    p = await pipelines();
    assert.deepEqual(
      [first.id, A, B, C, D].map(id => p[id].sort_order),
      [0, 1, 2, 3, 4],
      'вернулась последней в свою группу',
    );
    assert.equal(p[C].group_id, G);

    // новая воронка — в конце, без группы
    const E = (await request('/pipelines', 'POST', { name: 'E' }, 201)).id;
    p = await pipelines();
    assert.equal(p[E].sort_order, 5);
    assert.equal(p[E].group_id, null);

    // порядок виден в API в формате amo
    const key = await request('/integrations/keys', 'POST', { name: 'MCP', scopes: ['crm:read'] }, 201);
    const amo = await request('/v4/leads/pipelines', 'GET', null, 200, {
      Authorization: `Bearer ${key.token}`,
      Cookie: '',
    });
    const sortOf = Object.fromEntries(amo._embedded.pipelines.map(x => [x.id, x.sort]));
    assert.deepEqual(
      [first.id, A, B, C, D, E].map(id => sortOf[id]),
      [0, 1, 2, 3, 4, 5],
    );

    // переименование группы
    assert.equal((await request(`/pipeline-groups/${G}`, 'PATCH', { name: 'CRG 2' })).name, 'CRG 2');
    await request(`/pipeline-groups/${G}`, 'PATCH', { name: '' }, 400);
    await request('/pipeline-groups/99999', 'PATCH', { name: 'X' }, 404);

    // удаление группы: воронки (и архивная) без группы, порядок на месте
    await request('/pipeline-order', 'PUT', {
      items: [{ pipeline: first.id }, { pipeline: A }, { group: G, pipelines: [B, C, D] }, { pipeline: E }],
    });
    await request(`/pipelines/${D}`, 'PATCH', { archived: true });
    await request(`/pipeline-groups/${G}`, 'DELETE');
    await request(`/pipeline-groups/${G}`, 'DELETE', null, 404);
    assert.equal((await groups())[G], undefined);
    p = await pipelines();
    assert.deepEqual(
      [B, C, D].map(id => p[id].group_id),
      [null, null, null],
    );
    assert.deepEqual(
      [first.id, A, B, C, E].map(id => p[id].sort_order),
      [0, 1, 2, 3, 4],
      'воронки удалённой группы на её месте',
    );
    // бывшая воронка удалённой группы из архива — в конец общего списка
    await request(`/pipelines/${D}`, 'PATCH', { archived: false });
    p = await pipelines();
    assert.equal(p[D].sort_order, 5);

    // этапы всех рабочих воронок разом — для фильтра «Все сделки»
    await request(`/pipelines/${B}`, 'PATCH', { archived: true });
    const allStages = await request('/stages?pipeline_id=all');
    const pipesNow = await pipelines();
    assert.ok(allStages.length > 0);
    assert.ok(
      allStages.every(s => pipesNow[s.pipeline_id] && !pipesNow[s.pipeline_id].archived_at),
      'только рабочие воронки',
    );
    assert.ok(allStages.some(s => s.pipeline_id === A) && allStages.some(s => s.pipeline_id === E));
    assert.equal(
      allStages.some(s => s.pipeline_id === B),
      false,
      'архивной воронки нет',
    );
    await request(`/pipelines/${B}`, 'PATCH', { archived: false });

    // менеджер не правит группы и порядок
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
    request.cookie = '';
    await request('/login', 'POST', { email: 'o@example.test', password: 'olga-password-1' });
    assert.ok(Array.isArray(await request('/pipeline-groups')), 'список групп виден всем');
    await request('/pipeline-groups', 'POST', { name: 'Моя' }, 403);
    await request('/pipeline-order', 'PUT', { items: [] }, 403);
  } finally {
    await close();
  }
});
