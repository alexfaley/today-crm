import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

// Сотрудник с доступом «только свои сделки» не трогает чужие: примечания, закрепление, удаление.
// Отклонить заявку из «Неразобранного» может только тот, кому можно создавать сделки.
test('доступ «только свои»: чужая сделка закрыта для примечаний и удаления, заявки — по праву', async () => {
  const { db, base, close } = await openServer('access');
  const request = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const pipeline = await request('/pipelines', 'POST', { name: 'Продажи' }, 201);
    const [stage] = await request(`/stages?pipeline_id=${pipeline.id}`);
    const foreign = await request('/deals', 'POST', { name: 'Чужая сделка', stage_id: stage.id }, 201);
    const note = await request(`/deals/${foreign.id}/notes`, 'POST', { body: 'Примечание руководителя' }, 201);
    const lead = await request(
      '/inbox',
      'POST',
      { pipeline_id: pipeline.id, title: 'Заявка', contact_name: 'Иван' },
      201,
    );
    const member = await request(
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
    await request(`/users/${member.id}`, 'PATCH', {
      role_id: roleForOld(db, {
        role: 'member',
        deal_access: 'own',
        permissions_json: JSON.stringify({ deal: { create: false } }),
      }),
    });

    await request('/login', 'POST', { email: 'member@example.test', password: 'member-password' });
    // чужая сделка отвечает как несуществующая — 404
    await request(`/deals/${foreign.id}/notes`, 'POST', { body: 'Чужое' }, 404);
    await request(`/deals/${foreign.id}/notes/${note.id}`, 'PATCH', { pinned: true }, 404);
    await request(`/deals/${foreign.id}`, 'DELETE', null, 404);
    await request('/deals/999999', 'DELETE', null, 404);
    // нет права создавать сделки — 403 до любой проверки заявки
    await request(`/inbox/${lead.id}/reject`, 'POST', null, 403);
    await request(`/inbox/${lead.id}/restore`, 'POST', null, 403);

    // заявку отклонил руководитель: менеджеру «только свои» она не видна — как несуществующая
    const adminLogin = { email: 'admin@example.test', password: 'passphrase-for-tests' };
    await request('/login', 'POST', adminLogin);
    await request(`/inbox/${lead.id}/reject`, 'POST');
    await request(
      '/users',
      'POST',
      {
        name: 'Менеджер 2',
        email: 'own2@example.test',
        password: 'member-password',
        role_id: roleForOld(db, { role: 'member', deal_access: 'own' }),
      },
      201,
    );
    await request('/login', 'POST', { email: 'own2@example.test', password: 'member-password' });
    for (const action of ['restore', 'reject', 'not-spam', 'accept']) {
      const hidden = await request(`/inbox/${lead.id}/${action}`, 'POST', {}, 404);
      assert.deepEqual(hidden, await request(`/inbox/999999/${action}`, 'POST', {}, 404), action);
    }

    await request('/login', 'POST', { email: 'admin@example.test', password: 'passphrase-for-tests' });
    assert.equal((await request(`/deals/${foreign.id}`)).name, 'Чужая сделка');
  } finally {
    await close();
  }
});
