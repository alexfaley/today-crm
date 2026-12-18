import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

// чек-лист задачи: пункты отдельной таблицей, правят все, кто видит
// задачу и имеет «Редактировать задачи»; ответ маршрутов — всегда весь чек-лист { items }
test('today CRM: чек-лист задачи', async t => {
  const { db, base, close } = await openServer('checklist');
  const request = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  const people = {};
  const as = name => request('/login', 'POST', { email: people[name].email, password: people[name].password });
  async function person(name, email, old) {
    people[name] = { email, password: `${email}-password` };
    return request(
      '/users',
      'POST',
      { name, email, password: people[name].password, role_id: roleForOld(db, old) },
      201,
    );
  }
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'test-password-123' });
    people.admin = { email: 'admin@example.test', password: 'test-password-123' };
    const masha = await person('Маша', 'masha@example.test', { role: 'member' });
    await person('Павел', 'pavel@example.test', { role: 'member' });
    // «только свои»: задачи других не видит (ownTasks = restrictedDeals)
    await person('Оля', 'olya@example.test', { role: 'member', deal_access: 'own' });
    // видит все задачи, но без «Редактировать задачи»
    await person('Ира', 'ira@example.test', {
      role: 'member',
      permissions_json: JSON.stringify({ task: { edit: false } }),
    });
    const stage = (await request(`/stages?pipeline_id=${(await request('/pipelines'))[0].id}`))[0];
    const deal = await request('/deals', 'POST', { name: 'Сделка', stage_id: stage.id }, 201);
    const newTask = extra =>
      request('/tasks', 'POST', { title: 'Собрать КП', deal_id: deal.id, owner_id: masha.id, ...extra }, 201);

    let task, items;
    await t.test('задача с пунктами', async () => {
      await request(
        '/tasks',
        'POST',
        { title: 'Собрать КП', deal_id: deal.id, checklist: ['Цены', ' Фото ', ''] },
        400,
      );
      await request('/tasks', 'POST', { title: 'Собрать КП', deal_id: deal.id, checklist: 'Цены' }, 400);
      const before = db.prepare('SELECT COUNT(*) n FROM tasks').get().n;
      await request(
        '/tasks',
        'POST',
        { title: 'Собрать КП', deal_id: deal.id, checklist: Array.from({ length: 51 }, (_, i) => `Пункт ${i}`) },
        400,
      );
      assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, before, 'неверный чек-лист — задачи нет');
      task = await newTask({ checklist: ['Цены', ' Фото '] });
      ({ items } = await request(`/tasks/${task.id}/checklist`));
      assert.deepEqual(
        items.map(i => [i.text, i.done_at, i.done_by, i.done_by_name]),
        [
          ['Цены', null, null, null],
          ['Фото', null, null, null],
        ],
      );
      assert.ok(items[0].sort_order < items[1].sort_order);
      // без чек-листа задача ставится как раньше
      const plain = await newTask();
      assert.deepEqual(await request(`/tasks/${plain.id}/checklist`), { items: [] });
    });

    await t.test('отметка', async () => {
      await as('Маша');
      let answer = await request(`/tasks/${task.id}/checklist/${items[0].id}`, 'PATCH', { done: true });
      assert.equal(answer.items.length, 2);
      assert.equal(answer.items[0].done_by_name, 'Маша');
      assert.equal(answer.items[0].done_by, masha.id);
      assert.ok(answer.items[0].done_at);
      answer = await request(`/tasks/${task.id}/checklist/${items[0].id}`, 'PATCH', { done: false });
      assert.equal(answer.items.length, 2);
      assert.deepEqual(
        [answer.items[0].done_at, answer.items[0].done_by, answer.items[0].done_by_name],
        [null, null, null],
      );
      answer = await request(`/tasks/${task.id}/checklist/${items[1].id}`, 'PATCH', { text: '  Фото зала ' });
      assert.equal(answer.items[1].text, 'Фото зала');
      await request(`/tasks/${task.id}/checklist/${items[1].id}`, 'PATCH', { text: ' ' }, 400);
      await request(`/tasks/${task.id}/checklist/${items[1].id}`, 'PATCH', { done: 'да' }, 400);
      await request(`/tasks/${task.id}/checklist/${items[1].id}`, 'PATCH', {}, 400);
    });

    await t.test('пределы', async () => {
      const other = await newTask();
      await request(`/tasks/${other.id}/checklist`, 'POST', { text: 'а'.repeat(301) }, 400);
      await request(`/tasks/${other.id}/checklist`, 'POST', { text: '   ' }, 400);
      const { items: long } = await request(`/tasks/${other.id}/checklist`, 'POST', { text: 'а'.repeat(300) }, 201);
      assert.equal(long[0].text.length, 300);
      for (let i = 2; i <= 50; i++) await request(`/tasks/${other.id}/checklist`, 'POST', { text: `Пункт ${i}` }, 201);
      const { items: full } = await request(`/tasks/${other.id}/checklist`);
      assert.equal(full.length, 50);
      assert.equal(full.at(-1).text, 'Пункт 50', 'новый пункт — в конец');
      await request(`/tasks/${other.id}/checklist`, 'POST', { text: 'Пункт 51' }, 400);
      await request(`/tasks/${other.id}/checklist/${full[0].id}`, 'PATCH', { text: 'б'.repeat(301) }, 400);
    });

    await t.test('чужой пункт', async () => {
      const other = await newTask({ checklist: ['Чужой'] });
      const { items: foreign } = await request(`/tasks/${other.id}/checklist`);
      await request(`/tasks/${task.id}/checklist/${foreign[0].id}`, 'PATCH', { done: true }, 404);
      await request(`/tasks/${task.id}/checklist/${foreign[0].id}`, 'DELETE', undefined, 404);
      await request(`/tasks/${task.id}/checklist/999999`, 'PATCH', { done: true }, 404);
      await request('/tasks/999999/checklist', 'GET', undefined, 404);
      assert.equal((await request(`/tasks/${other.id}/checklist`)).items[0].done_at, null);
    });

    await t.test('видимость', async () => {
      const path = `/tasks/${task.id}/checklist`;
      await as('Оля');
      await request(path, 'GET', undefined, 404);
      await request(path, 'POST', { text: 'Новый' }, 404);
      await request(`${path}/${items[0].id}`, 'PATCH', { done: true }, 404);
      await request(`${path}/${items[0].id}`, 'DELETE', undefined, 404);
      await as('Ира');
      assert.equal((await request(path)).items.length, 2);
      await request(path, 'POST', { text: 'Новый' }, 403);
      await request(`${path}/${items[0].id}`, 'PATCH', { done: true }, 403);
      await request(`${path}/${items[0].id}`, 'DELETE', undefined, 403);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM task_checklist_items WHERE task_id=?').get(task.id).n, 2);
    });

    await t.test('выполненная задача', async () => {
      await as('admin');
      await request(`/tasks/${task.id}`, 'PATCH', { completed: true, result: 'готово' });
      assert.equal((await request(`/tasks/${task.id}/checklist`)).items.length, 2, 'читать можно');
      for (const [path, method, body] of [
        [`/tasks/${task.id}/checklist`, 'POST', { text: 'Ещё' }],
        [`/tasks/${task.id}/checklist/${items[0].id}`, 'PATCH', { done: true }],
        [`/tasks/${task.id}/checklist/${items[0].id}`, 'DELETE', undefined],
      ])
        assert.deepEqual(await request(path, method, body, 409), { error: 'Задача выполнена' });
      await request(`/tasks/${task.id}`, 'PATCH', { completed: false });
      const { items: added } = await request(`/tasks/${task.id}/checklist`, 'POST', { text: 'Ещё' }, 201);
      assert.equal(added.length, 3);
      const { items: left } = await request(`/tasks/${task.id}/checklist/${added[2].id}`, 'DELETE');
      assert.deepEqual(
        left.map(i => i.id),
        items.map(i => i.id),
      );
    });

    await t.test('корзина', async () => {
      await request(`/tasks/${task.id}`, 'DELETE');
      await request(`/tasks/${task.id}/checklist`, 'GET', undefined, 404);
      await request(`/tasks/${task.id}/checklist`, 'POST', { text: 'В корзине' }, 404);
      await request(`/tasks/${task.id}/restore`, 'POST');
      assert.deepEqual(
        (await request(`/tasks/${task.id}/checklist`)).items.map(i => i.id),
        items.map(i => i.id),
      );
    });

    await t.test('два человека', async () => {
      await as('Маша');
      await request(`/tasks/${task.id}/checklist/${items[0].id}`, 'PATCH', { done: true });
      await as('Павел');
      const answer = await request(`/tasks/${task.id}/checklist/${items[1].id}`, 'PATCH', { done: true });
      assert.deepEqual(
        answer.items.map(i => i.done_by_name),
        ['Маша', 'Павел'],
      );
      assert.ok(answer.items.every(i => i.done_at));
    });

    await t.test('счётчик пунктов для списков', async () => {
      const { checklistCountsSql } = await import('../server/task-checklist.js');
      const row = db.prepare(`SELECT ${checklistCountsSql('t')} FROM tasks t WHERE t.id=?`).get(task.id);
      assert.deepEqual({ ...row }, { checklist_total: 2, checklist_done: 2 });
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN SELECT ${checklistCountsSql('t')} FROM tasks t WHERE t.id=?`)
        .all(task.id)
        .map(r => r.detail);
      assert.ok(
        plan.every(d => !/^SCAN ci\b/.test(d)),
        'пункты считаются по индексу: ' + plan.join('; '),
      );
    });

    await t.test('задача удалена совсем — пункты тоже', async () => {
      db.prepare('DELETE FROM tasks WHERE id=?').run(task.id);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM task_checklist_items WHERE task_id=?').get(task.id).n, 0);
    });
  } finally {
    await close();
  }
});
