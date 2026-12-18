import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cookieClient, openServer } from './api-harness.mjs';

test('история этапов пишется, а чтение API v4 отдаёт заявки, события, заметки, задачи и контакты', async () => {
  const { db, base, close } = await openServer('v4');
  const request = cookieClient(base);
  try {
    const admin = await request('/setup', 'POST', {
      name: 'Admin',
      email: 'admin@example.test',
      password: 'test-password-123',
    });
    const [pipeline] = await request('/pipelines');
    const stages = await request('/stages?pipeline_id=' + pipeline.id);
    const company = await request('/companies', 'POST', { phone: '+7 000 000-00-01', name: 'Example Ltd' }, 201);
    const contact = await request(
      '/contacts',
      'POST',
      { name: 'Example Person', company_id: company.id, email: 'person@example.test' },
      201,
    );
    const deal = await request(
      '/deals',
      'POST',
      { name: 'Probe deal', stage_id: stages[0].id, contact_id: contact.id, company_id: company.id },
      201,
    );
    const other = await request('/deals', 'POST', { name: 'Untouched deal', stage_id: stages[0].id }, 201);
    for (const next of [stages[1], stages[2]]) await request(`/deals/${deal.id}`, 'PATCH', { stage_id: next.id });
    await request('/deals/' + deal.id + '/notes', 'POST', { body: 'Ждёт концепцию' }, 201);
    await request(
      '/deals/' + deal.id + '/communications',
      'POST',
      { kind: 'message', direction: 'outgoing', body: 'Первое сообщение' },
      201,
    );
    await request('/tasks', 'POST', { title: 'Позвонить', deal_id: deal.id, owner_id: admin.id }, 201);

    // история пишется триггерами: создание + две смены, с автором
    const history = db.prepare('SELECT * FROM deal_stage_history WHERE deal_id=? ORDER BY id').all(deal.id);
    assert.deepEqual(
      history.map(h => [h.from_stage_id, h.to_stage_id]),
      [
        [null, stages[0].id],
        [stages[0].id, stages[1].id],
        [stages[1].id, stages[2].id],
      ],
    );
    assert.equal(history[1].user_id, admin.id);
    assert.equal(history[1].to_stage_name, stages[1].name);
    // массовая смена этапа тоже попадает в историю
    await request('/deals/bulk', 'POST', { ids: [other.id], action: 'stage', stage_id: stages[3].id });
    const bulk = db
      .prepare('SELECT from_stage_id,to_stage_id,user_id FROM deal_stage_history WHERE deal_id=? ORDER BY id')
      .all(other.id);
    assert.deepEqual(
      bulk.map(h => [h.from_stage_id, h.to_stage_id]),
      [
        [null, stages[0].id],
        [stages[0].id, stages[3].id],
      ],
    );
    assert.equal(bulk[1].user_id, admin.id);

    // данные для новых частей API: причина отказа (другой регистр), теги, архивная воронка, файл у заметки,
    // заметка контакта, важная задача
    db.prepare("UPDATE deals SET loss_reason='дорого', tags='VIP, Опт' WHERE id=?").run(other.id);
    db.prepare("UPDATE contacts SET tags='Лояльный' WHERE id=?").run(contact.id);
    const archived = db
      .prepare("INSERT INTO pipelines (name,sort_order,archived_at) VALUES ('Старая',-1,CURRENT_TIMESTAMP)")
      .run().lastInsertRowid;
    const file = db
      .prepare(
        "INSERT INTO attachments (entity_type,entity_id,user_id,filename,mime_type,byte_size,stored_name) VALUES ('deal',?,?,'kp.pdf','application/pdf',1234,'probe-kp')",
      )
      .run(deal.id, admin.id).lastInsertRowid;
    db.prepare('UPDATE notes SET attachments_json=?, pinned=1 WHERE deal_id=?').run(JSON.stringify([file]), deal.id);
    await request(`/entity-notes/contact/${contact.id}`, 'POST', { body: 'Любит звонки утром' }, 201);
    await request(
      '/tasks',
      'POST',
      { title: 'Срочно', deal_id: other.id, important: true, due_at: '2030-01-15T10:00' },
      201,
    );
    await request('/contacts', 'POST', { name: 'Телефонный', phone: '+7 (900) 555-44-33' }, 201);

    // ключи: без ключа 401, ключ без crm:read 403
    await request('/v4/leads', 'GET', null, 401);
    await request('/v4/nonexistent', 'GET', null, 401);
    await request('/v1/nonexistent', 'GET', null, 401);
    const narrow = await request('/integrations/keys', 'POST', { name: 'Narrow', scopes: ['deals:read'] }, 201);
    await request('/v4/leads', 'GET', null, 403, { Authorization: `Bearer ${narrow.token}` });
    const key = await request('/integrations/keys', 'POST', { name: 'Report MCP', scopes: ['crm:read'] }, 201);
    request.cookie = '';
    const H = { Authorization: `Bearer ${key.token}` };
    const get = (path, status = 200) => request(path, 'GET', null, status, H);

    const pipelines = await get('/v4/leads/pipelines');
    assert.equal(
      pipelines._embedded.pipelines.find(p => p.id === pipeline.id)._embedded.statuses.length,
      stages.length,
    );

    const leads = await get(`/v4/leads?filter[pipeline_id]=${pipeline.id}&with=contacts,stage_times&limit=1`);
    assert.equal(leads._embedded.leads.length, 1);
    assert.ok(leads._links.next, 'есть следующая страница');
    const lead = leads._embedded.leads[0];
    assert.equal(lead.id, deal.id);
    assert.equal(lead.status_id, stages[2].id);
    assert.equal(typeof lead.created_at, 'number');
    assert.deepEqual(
      lead._embedded.contacts.map(c => c.id),
      [contact.id],
    );
    assert.deepEqual(lead._embedded.companies, [{ id: company.id }]);
    assert.equal(lead._embedded.stage_path.length, 3);
    assert.equal(lead._embedded.stage_path[2].left_at, null);
    assert.equal(lead.status_entered_at, lead._embedded.stage_path[2].entered_at);

    const byStatus = await get(
      `/v4/leads?filter[statuses][0][pipeline_id]=${pipeline.id}&filter[statuses][0][status_id]=${stages[2].id}`,
    );
    assert.deepEqual(
      byStatus._embedded.leads.map(l => l.id),
      [deal.id],
    );
    await get(`/v4/leads?filter[id][]=999999`, 204);
    assert.equal((await get(`/v4/leads/${deal.id}`)).name, 'Probe deal');

    const changed = await get(
      `/v4/events?filter[type]=lead_status_changed&filter[entity]=lead&filter[entity_id][]=${deal.id}`,
    );
    assert.equal(changed._embedded.events.length, 2);
    const first = changed._embedded.events.at(-1);
    assert.equal(first.type, 'lead_status_changed');
    assert.equal(first.value_before[0].lead_status.id, stages[0].id);
    assert.equal(first.value_after[0].lead_status.id, stages[1].id);
    const into = await get(
      `/v4/events?filter[type]=lead_status_changed&filter[value_after][leads_statuses][0][pipeline_id]=${pipeline.id}&filter[value_after][leads_statuses][0][status_id]=${stages[2].id}`,
    );
    assert.deepEqual(
      into._embedded.events.map(e => e.entity_id),
      [deal.id],
    );
    const added = await get(`/v4/events?filter[type]=lead_added&filter[entity_id][]=${deal.id}`);
    assert.equal(added._embedded.events.length, 1);
    await get('/v4/events?filter[entity]=contact', 204);

    const notes = await get(`/v4/leads/notes?filter[entity_id][]=${deal.id}`);
    assert.deepEqual(notes._embedded.notes.map(n => n.note_type).sort(), ['attachment', 'common', 'message_out']);
    assert.equal(notes._embedded.notes.find(n => n.note_type === 'common').params.text, 'Ждёт концепцию');
    const onlyCommon = await get(`/v4/leads/${deal.id}/notes?filter[note_type]=common`);
    assert.equal(onlyCommon._embedded.notes.length, 1);

    const tasks = await get(
      `/v4/tasks?filter[entity_type]=leads&filter[entity_id][]=${deal.id}&filter[is_completed]=0`,
    );
    assert.equal(tasks._embedded.tasks[0].text, 'Позвонить');
    assert.equal(tasks._embedded.tasks[0].is_completed, false);

    const contacts = await get('/v4/contacts?with=leads');
    const c = contacts._embedded.contacts[0];
    assert.equal(c.custom_fields_values.find(f => f.field_code === 'EMAIL').values[0].value, 'person@example.test');
    assert.deepEqual(c._embedded.leads, [{ id: deal.id }]);
    const companies = await get(`/v4/companies/${company.id}`);
    assert.equal(
      companies.custom_fields_values.find(f => f.field_code === 'PHONE').values[0].value,
      '+7 000 000-00-01',
    );

    const times = await get(`/v4/today/stage_times?pipeline_id=${pipeline.id}`);
    const current = times._embedded.stages.find(s => s.status_id === stages[2].id);
    assert.equal(current.leads_now, 1);
    assert.equal(current.longest_now[0].lead_id, deal.id);
    assert.equal(times._embedded.stages.find(s => s.status_id === stages[0].id).passed_through, 2);

    // архив воронок: главная — первая неархивная
    const all = (await get('/v4/leads/pipelines'))._embedded.pipelines;
    assert.equal(all.find(p => p.id === archived).is_archive, true);
    assert.equal(all.find(p => p.id === archived).is_main, false);
    assert.equal(all.find(p => p.id === pipeline.id).is_main, true);
    assert.equal((await get(`/v4/leads/pipelines/${archived}`)).is_archive, true);

    // причины отказа: справочник и id у сделки по названию без учёта регистра
    const reasons = (await get('/v4/leads/loss_reasons'))._embedded.loss_reasons;
    const dear = reasons.find(r => r.name === 'Дорого');
    assert.ok(dear && dear.is_hidden === false);
    const lost = await get(`/v4/leads/${other.id}?with=loss_reason`);
    assert.equal(lost.loss_reason_id, dear.id);
    assert.deepEqual(
      lost._embedded.loss_reason.map(r => [r.id, r.name]),
      [[dear.id, 'дорого']],
    );
    // авторы, ближайшая задача, фильтры по автору и сумме
    assert.equal(lead.created_by, admin.id);
    assert.equal(lead.updated_by, admin.id);
    assert.equal(typeof lost.closest_task_at, 'number');
    assert.equal((await get(`/v4/leads?filter[created_by][]=${admin.id}`))._embedded.leads.length, 2);
    await get('/v4/leads?filter[created_by][]=999999', 204);
    await get('/v4/leads?filter[price][from]=1', 204);
    assert.equal((await get('/v4/leads?query=probe'))._embedded.leads[0].id, deal.id);

    // теги: список по каждой сущности, поиск по части названия
    assert.deepEqual(
      (await get('/v4/leads/tags'))._embedded.tags.map(t => t.name),
      ['Опт', 'VIP'],
    );
    assert.deepEqual((await get('/v4/leads/tags?query=оп'))._embedded.tags, [{ id: null, name: 'Опт', color: null }]);
    assert.equal((await get('/v4/contacts/tags'))._embedded.tags[0].name, 'Лояльный');
    await get('/v4/companies/tags', 204);

    // файлы у заметки и закреп; заметки и файлы контактов
    const pinned = (await get(`/v4/leads/${deal.id}/notes?filter[note_type]=common`))._embedded.notes[0];
    assert.equal(pinned.is_pinned, true);
    assert.deepEqual(pinned.params.attachments, [
      { id: Number(file), original_name: 'kp.pdf', file_size: 1234, mime_type: 'application/pdf' },
    ]);
    const fileNote = (await get(`/v4/leads/${deal.id}/notes?filter[note_type]=attachment`))._embedded.notes[0];
    assert.equal(fileNote.params.original_name, 'kp.pdf');
    const contactNotes = (await get(`/v4/contacts/notes?filter[entity_id][]=${contact.id}`))._embedded.notes;
    assert.deepEqual(
      contactNotes.map(n => [n.entity_id, n.note_type, n.params.text]),
      [[contact.id, 'common', 'Любит звонки утром']],
    );
    assert.equal((await get(`/v4/contacts/${contact.id}/notes`))._embedded.notes.length, 1);
    await get(`/v4/companies/${company.id}/notes`, 204);

    // задачи: автор и «важная»
    const urgent = (await get(`/v4/tasks?filter[entity_type]=leads&filter[entity_id][]=${other.id}`))._embedded.tasks;
    assert.equal(urgent[0].is_important, true);
    assert.equal(urgent[0].created_by, admin.id);

    // телефон находится в любом написании
    const phone = (await get('/v4/contacts?query=' + encodeURIComponent('8 900 555 44 33')))._embedded.contacts;
    assert.deepEqual(
      phone.map(x => x.name),
      ['Телефонный'],
    );

    // API только читает
    const write = await fetch(base + '/v4/leads', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: '[]',
    });
    assert.notEqual(write.status, 200);
  } finally {
    await close();
  }
});
