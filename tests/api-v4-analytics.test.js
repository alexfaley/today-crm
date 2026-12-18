import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isWorkingTime, workingMs, workingSeconds } from '../server/work-time.js';
import { cookieClient, openServer } from './api-harness.mjs';

const HOURS = { work_days: [1, 2, 3, 4, 5], work_start: '10:00', work_end: '19:00' };
const msk = text => Date.parse(text + '+03:00');

test('рабочее время: только будни с 10 до 19 по Москве', () => {
  // пятница 18:00 → понедельник 11:00: час в пятницу и час в понедельник
  assert.equal(workingMs(msk('2026-11-20T18:00:00'), msk('2026-11-23T11:00:00'), HOURS), 2 * 3600000);
  // ночь и выходные целиком — ноль
  assert.equal(workingMs(msk('2026-11-21T09:00:00'), msk('2026-11-22T23:00:00'), HOURS), 0);
  // внутри одного рабочего дня
  assert.equal(workingSeconds(msk('2026-11-23T12:00:00') / 1000, msk('2026-11-23T12:30:00') / 1000, HOURS), 1800);
  assert.equal(workingMs(5, 1, HOURS), 0);
  assert.equal(isWorkingTime(msk('2026-11-23T10:00:00'), HOURS), true);
  assert.equal(isWorkingTime(msk('2026-11-23T19:00:00'), HOURS), false);
  assert.equal(isWorkingTime(msk('2026-11-22T12:00:00'), HOURS), false);
});

test('история полей сделки, события API v4, отчёты и скорость реакции через API', async () => {
  const { db, base, close } = await openServer('analytics');
  const request = cookieClient(base);
  const history = dealId =>
    db
      .prepare('SELECT field,old_value,new_value,user_id FROM deal_field_history WHERE deal_id=? ORDER BY id')
      .all(dealId);
  try {
    const admin = await request('/setup', 'POST', {
      name: 'Admin',
      email: 'admin@example.test',
      password: 'pw-123456789',
    });
    const [pipeline] = await request('/pipelines');
    const stages = await request('/stages?pipeline_id=' + pipeline.id);
    const field = await request(
      '/custom-fields',
      'POST',
      { entity_type: 'deal', name: 'Бюджет', field_type: 'text' },
      201,
    );
    const contact = await request('/contacts', 'POST', { name: 'Клиент' }, 201);
    const deal = await request('/deals', 'POST', { name: 'Сделка', stage_id: stages[0].id, price: 1000 }, 201);
    // создание не пишет историю полей: это lead_added
    assert.deepEqual(history(deal.id), []);

    // сделка заведена раньше: значения доп. полей в момент создания историей не считаются
    db.prepare("UPDATE deals SET created_at=datetime('now','-1 hour') WHERE id=?").run(deal.id);
    await request('/deals/' + deal.id, 'PATCH', { price: 2500, tags: 'VIP, Опт', contact_id: contact.id });
    await request('/deals/' + deal.id, 'PATCH', { tags: 'Опт, Новый' });
    await request('/deals/bulk', 'POST', { ids: [deal.id], action: 'field', field_id: field.id, value: '1 млн' });
    const rows = history(deal.id);
    const triple = r => [r.field, r.old_value, r.new_value];
    // одна правка — несколько строк, их порядок внутри правки не задан
    assert.deepEqual(rows.slice(0, 3).map(triple).sort(), [
      ['contact', null, String(contact.id)],
      ['price', '1000', '2500'],
      ['tags', '', 'VIP, Опт'],
    ]);
    assert.deepEqual(rows.slice(3).map(triple), [
      ['tags', 'VIP, Опт', 'Опт, Новый'],
      [`custom:${field.id}`, null, '1 млн'],
    ]);
    assert.ok(rows.every(r => r.user_id === admin.id));
    // одна и та же сумма повторно — новой строки нет
    await request('/deals/' + deal.id, 'PATCH', { price: 2500 });
    assert.equal(history(deal.id).length, 5);

    // удаление и «Отменить»: запись об удалении уходит вместе с отменой
    const removed = await request('/deals/' + deal.id, 'DELETE', { reason: 'Не целевой' });
    assert.equal(history(deal.id).at(-1).field, 'deleted');
    await request('/undo/' + removed.undo.token, 'POST');
    assert.equal(history(deal.id).length, 5);

    db.function('crm_quiet', { deterministic: false }, () => 1);
    db.prepare('UPDATE deals SET price=9 WHERE id=?').run(deal.id);
    db.function('crm_quiet', { deterministic: false }, () => 0);
    db.prepare('UPDATE deals SET price=2500 WHERE id=?').run(deal.id);
    assert.equal(history(deal.id).length, 6);
    db.prepare('DELETE FROM deal_field_history WHERE id=(SELECT MAX(id) FROM deal_field_history)').run();

    // касание и переход по этапам для отчётов
    await request(
      `/deals/${deal.id}/communications`,
      'POST',
      { kind: 'message', direction: 'outgoing', body: 'Здравствуйте' },
      201,
    );
    await request('/deals/' + deal.id, 'PATCH', { stage_id: stages[1].id });
    const idle = await request('/deals', 'POST', { name: 'Без касания', stage_id: stages[0].id }, 201);
    await request('/tasks', 'POST', { title: 'Просрочена', deal_id: idle.id, due_at: '2020-01-01T10:00' }, 201);

    const key = await request('/integrations/keys', 'POST', { name: 'Отчёты', scopes: ['crm:read'] }, 201);
    request.cookie = '';
    const H = { Authorization: `Bearer ${key.token}` };
    const get = (path, status = 200) => request(path, 'GET', null, status, H);

    const events = (await get(`/v4/events?filter[entity_id][]=${deal.id}&order[created_at]=asc&limit=100`))._embedded
      .events;
    const types = events.map(e => e.type);
    for (const type of [
      'lead_added',
      'sale_field_changed',
      'entity_tag_added',
      'entity_tag_deleted',
      'entity_linked',
      `custom_field_${field.id}_value_changed`,
      'lead_status_changed',
    ])
      assert.ok(types.includes(type), type);
    const price = events.find(e => e.type === 'sale_field_changed');
    assert.deepEqual(price.value_before, [{ sale_field_value: { sale: 1000 } }]);
    assert.deepEqual(price.value_after, [{ sale_field_value: { sale: 2500 } }]);
    assert.equal(price.created_by, admin.id);
    const tagDeleted = (await get(`/v4/events?filter[type]=entity_tag_deleted&filter[entity_id][]=${deal.id}`))
      ._embedded.events;
    assert.deepEqual(
      tagDeleted.map(e => e.value_before),
      [[{ tag: { id: null, name: 'VIP' } }]],
    );
    const added = (await get(`/v4/events?filter[type]=entity_tag_added&filter[entity_id][]=${deal.id}`))._embedded
      .events;
    assert.deepEqual(
      added.map(e => e.value_after.map(v => v.tag.name)),
      [['Новый'], ['VIP', 'Опт']],
    );
    const custom = (await get(`/v4/events?filter[type]=custom_field_value_changed`))._embedded.events;
    assert.equal(custom[0].value_after[0].custom_field_value.text, '1 млн');
    // фильтр по этапу оставляет только события этапов
    const into = (
      await get(
        `/v4/events?filter[value_after][leads_statuses][0][pipeline_id]=${pipeline.id}&filter[value_after][leads_statuses][0][status_id]=${stages[1].id}`,
      )
    )._embedded.events;
    assert.deepEqual(
      into.map(e => e.type),
      ['lead_status_changed'],
    );
    await get('/v4/events?filter[type]=lead_deleted', 204);

    // время на этапах: рабочие часы, выходы с этапа, фильтр по ответственному
    const times = await get(`/v4/today/stage_times?pipeline_id=${pipeline.id}`);
    assert.deepEqual(times.work_hours, HOURS);
    const first = times._embedded.stages.find(x => x.status_id === stages[0].id);
    assert.equal(first.exits.forward, 1);
    assert.equal(first.forward_pct, 100);
    assert.equal(typeof first.median_business_seconds, 'number');
    const lead = await get(`/v4/leads/${deal.id}?with=stage_times`);
    assert.equal(typeof lead._embedded.stage_path[0].business_seconds, 'number');
    assert.equal(lead._embedded.stage_path[0].next_status_id, stages[1].id);
    const nobody = await get(`/v4/today/stage_times?pipeline_id=${pipeline.id}&responsible_user_id[]=999`);
    assert.ok(nobody._embedded.stages.every(x => x.leads_now === 0));

    // отчёт как в разделе «Отчёты»; with=deals — построчно
    const report = await get(`/v4/today/report?pipeline_id=${pipeline.id}&with=deals`);
    assert.equal(report.total.leads, 2);
    assert.ok(Array.isArray(report.funnel) && report.funnel.length > 0);
    assert.equal(report.deals.find(d => d.id === deal.id).first_touch_at > 0, true);
    assert.equal((await get('/v4/today/report')).total.leads, 2);
    // прежний адрес /v4/opencrm/* остаётся синонимом
    assert.equal((await get('/v4/opencrm/report')).total.leads, 2);
    await get('/v4/today/report?pipeline_id=999', 404);
    await get('/v4/today/report?from=2026-12-01&to=2026-11-01', 400);
    const compare = await get(`/v4/today/report/compare?pipeline_id=${pipeline.id}`);
    assert.ok(compare.pipeline_id.includes(pipeline.id));

    // скорость реакции: касание есть у одной сделки, вторая ждёт; просроченная задача у админа
    const reaction = await get(`/v4/today/reaction?pipeline_id=${pipeline.id}`);
    assert.equal(reaction.total.leads, 2);
    assert.equal(reaction.total.touched, 1);
    assert.equal(reaction.total.not_touched, 1);
    const touched = reaction._embedded.leads.find(d => d.id === deal.id);
    assert.ok(touched.reaction_seconds >= 0 && touched.reaction_business_seconds >= 0);
    assert.ok(reaction._embedded.leads.find(d => d.id === idle.id).waiting_seconds >= 0);
    assert.equal(reaction.by_responsible[0].responsible_user_id, admin.id);
    assert.equal(reaction.overdue_tasks[0].count, 1);
    assert.equal(reaction.overdue_tasks[0].tasks[0].entity_id, idle.id);
    assert.equal(reaction.inbox.received, 0);
  } finally {
    await close();
  }
});
