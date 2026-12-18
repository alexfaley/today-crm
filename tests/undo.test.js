import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

// «Отменить»: удаление, перенос (с триггером этапа и историей), массовые действия; только автор, один раз.
test('«Отменить» возвращает всё как было, один раз и только автору', async () => {
  const { db, base, close } = await openServer('undo');
  const request = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  const deal = id => db.prepare('SELECT * FROM deals WHERE id=?').get(id);
  const history = id => db.prepare('SELECT COUNT(*) n FROM deal_stage_history WHERE deal_id=?').get(id).n;
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const [pipeline] = await request('/pipelines');
    const stages = (await request('/stages?pipeline_id=' + pipeline.id)).filter(s => s.kind === 'active');
    const [first, second] = stages;
    const make = async name => (await request('/deals', 'POST', { name, stage_id: first.id }, 201)).id;
    const a = await make('Первая'),
      b = await make('Вторая'),
      c = await make('Третья');

    // удаление одной сделки
    const removed = await request('/deals/' + a, 'DELETE', { reason: 'Не целевой' });
    assert.equal(removed.undo.label, 'Удалена 1 сделка');
    assert.ok(deal(a).deleted_at);
    const back = await request('/undo/' + removed.undo.token, 'POST');
    assert.equal(back.restored, 1);
    assert.equal(deal(a).deleted_at, null);
    await request('/undo/' + removed.undo.token, 'POST', undefined, 410);

    // перенос на доске: этап и место одной записью; триггер этапа ставит задачу — отмена убирает и её, и строку истории
    await request(
      `/stages/${second.id}/triggers`,
      'POST',
      {
        event: 'enter',
        action: 'task',
        config: { title: 'Позвонить после переноса' },
      },
      201,
    );
    const positionBefore = deal(b).board_position,
      historyBefore = history(b);
    const moved = await request('/deals/' + b, 'PATCH', { stage_id: second.id, board_position: 12345 });
    assert.equal(moved.undo.label, `Сделка перенесена в «${second.name}»`);
    assert.equal(deal(b).board_position, 12345);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks WHERE deal_id=?').get(b).n, 1);
    await request('/undo/' + moved.undo.token, 'POST');
    assert.equal(deal(b).stage_id, first.id);
    assert.equal(deal(b).board_position, positionBefore);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks WHERE deal_id=?').get(b).n, 0);
    assert.equal(history(b), historyBefore);

    // правка полей без смены этапа отмены не предлагает
    assert.equal((await request('/deals/' + b, 'PATCH', { price: 500 })).undo, null);

    // массово: поле сделки и задачи
    const [field] = [
      await request('/custom-fields', 'POST', { entity_type: 'deal', name: 'Город', field_type: 'text' }, 201),
    ];
    const bulkField = await request('/deals/bulk', 'POST', {
      ids: [b, c],
      action: 'field',
      field_id: field.id,
      value: 'Казань',
    });
    assert.equal(bulkField.undo.label, 'Поле «Город» изменено у 2 сделок');
    await request('/undo/' + bulkField.undo.token, 'POST');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM custom_field_values WHERE field_id=?').get(field.id).n, 0);

    const bulkTask = await request('/deals/bulk', 'POST', {
      ids: [b, c],
      action: 'task',
      title: 'Отправить КП',
      due_at: '2026-12-01',
    });
    assert.equal(bulkTask.undo.label, 'Поставлены 2 задачи');
    const taskIds = db
      .prepare('SELECT id FROM tasks WHERE title=?')
      .all('Отправить КП')
      .map(row => row.id);
    const done = await request('/tasks/bulk', 'POST', { ids: taskIds, action: 'complete', result: 'Готово' });
    assert.equal(done.undo.label, 'Выполнены 2 задачи');
    await request('/undo/' + done.undo.token, 'POST');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks WHERE completed_at IS NOT NULL').get().n, 0);
    await request('/undo/' + bulkTask.undo.token, 'POST');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks WHERE title=?').get('Отправить КП').n, 0);

    // строку, которую после действия изменил кто-то ещё, отмена не трогает
    const stageMove = await request('/deals/bulk', 'POST', { ids: [b, c], action: 'stage', stage_id: second.id });
    assert.equal(stageMove.undo.label, `Перенесены 2 сделки в «${second.name}»`);
    await request('/deals/' + c, 'PATCH', { stage_id: stages[2].id });
    const partial = await request('/undo/' + stageMove.undo.token, 'POST');
    assert.deepEqual([partial.restored, partial.skipped], [1, 1]);
    assert.equal(deal(b).stage_id, first.id);
    assert.equal(deal(c).stage_id, stages[2].id);

    // чужая отметка не работает
    const again = await request('/deals/' + c, 'DELETE', { reason: 'Не целевой' });
    await request(
      '/users',
      'POST',
      {
        name: 'Менеджер',
        email: 'member@example.test',
        password: 'member-password',
        role_id: roleForOld(db, { role: 'admin' }),
      },
      201,
    );
    await request('/login', 'POST', { email: 'member@example.test', password: 'member-password' });
    await request('/undo/' + again.undo.token, 'POST', undefined, 410);
    await request('/undo/not-a-token', 'POST', undefined, 400);
    assert.ok(deal(c).deleted_at);
  } finally {
    await close();
  }
});
