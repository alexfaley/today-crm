import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

// решение владельца: срок и исполнителя задачи меняют только администратор и сам исполнитель
test('today CRM: срок и исполнителя задачи меняют администратор и исполнитель', async () => {
  const { db, base, close } = await openServer('reschedule');
  const request = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  try {
    const admin = await request('/setup', 'POST', {
      name: 'Admin',
      email: 'admin@example.test',
      password: 'test-password-123',
    });
    const masha = await request(
      '/users',
      'POST',
      {
        name: 'Маша',
        email: 'masha@example.test',
        password: 'masha-password-1',
        role_id: roleForOld(db, { role: 'member' }),
      },
      201,
    );
    const lena = await request(
      '/users',
      'POST',
      {
        name: 'Лена',
        email: 'lena@example.test',
        password: 'lena-password-1',
        role_id: roleForOld(db, { role: 'member' }),
      },
      201,
    );
    const stage = (await request(`/stages?pipeline_id=${(await request('/pipelines'))[0].id}`))[0];
    const deal = await request('/deals', 'POST', { name: 'Сделка', stage_id: stage.id }, 201);
    const due = '2026-12-01T09:00:00.000Z',
      later = '2026-12-05T09:00:00.000Z';
    const task = await request(
      '/tasks',
      'POST',
      {
        title: 'Позвонить',
        task_type: 'Связаться',
        deal_id: deal.id,
        owner_id: masha.id,
        due_at: due,
        all_day: false,
        duration_minutes: 30,
      },
      201,
    );
    const row = () => db.prepare('SELECT owner_id,due_at,title FROM tasks WHERE id=?').get(task.id);
    const full = extra => ({
      ...db
        .prepare('SELECT title,task_type,due_at,duration_minutes,all_day,owner_id,deal_id FROM tasks WHERE id=?')
        .get(task.id),
      all_day: false,
      ...extra,
    });

    // чужая задача: Лена может поправить текст, но не срок и не исполнителя
    await request('/login', 'POST', { email: 'lena@example.test', password: 'lena-password-1' });
    await request(`/tasks/${task.id}`, 'PATCH', full({ due_at: later }), 403);
    await request(`/tasks/${task.id}`, 'PATCH', full({ owner_id: lena.id }), 403);
    await request(`/tasks/${task.id}`, 'PATCH', full({ title: 'Позвонить утром' }));
    assert.equal(row().title, 'Позвонить утром');
    await request('/tasks/bulk', 'POST', { ids: [task.id], action: 'date', due_at: later, all_day: true }, 403);
    await request('/tasks/bulk', 'POST', { ids: [task.id], action: 'owner', owner_id: lena.id }, 403);

    // исполнитель переносит срок и передаёт задачу
    await request('/login', 'POST', { email: 'masha@example.test', password: 'masha-password-1' });
    await request(`/tasks/${task.id}`, 'PATCH', full({ due_at: later }));
    assert.equal(row().due_at, later);
    await request(`/tasks/${task.id}`, 'PATCH', full({ owner_id: lena.id }));
    assert.equal(row().owner_id, lena.id);

    // выполненную задачу возвращают в работу администратор и исполнитель, остальные — нет
    await request(`/tasks/${task.id}`, 'PATCH', { completed: true, result: 'готово' });
    await request('/login', 'POST', { email: 'masha@example.test', password: 'masha-password-1' });
    await request(`/tasks/${task.id}`, 'PATCH', { completed: false }, 403);
    await request('/login', 'POST', { email: 'lena@example.test', password: 'lena-password-1' });
    await request(`/tasks/${task.id}`, 'PATCH', { completed: false });
    assert.equal(db.prepare('SELECT completed_at FROM tasks WHERE id=?').get(task.id).completed_at, null);

    // администратор меняет чужую задачу, в ленте сделки остаются записи
    await request('/login', 'POST', { email: 'admin@example.test', password: 'test-password-123' });
    await request(`/tasks/${task.id}`, 'PATCH', full({ owner_id: masha.id, due_at: due }));
    assert.deepEqual([row().owner_id, row().due_at], [masha.id, due]);
    const events = db
      .prepare('SELECT event FROM activity WHERE deal_id=? ORDER BY id')
      .all(deal.id)
      .map(e => e.event);
    assert.ok(events.includes('Срок задачи изменён'));
    assert.ok(events.includes('Исполнитель задачи: Лена') && events.includes('Исполнитель задачи: Маша'));
    assert.ok(admin);
  } finally {
    await close();
  }
});
