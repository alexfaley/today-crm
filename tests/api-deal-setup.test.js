// Настройка сделок: теги, этапы и автоматизация, входящие заявки, формы, свои поля и колонки.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectFields, hasId, startApi, uniq, uniqueToken } from './api-harness.mjs';

const api = await startApi('deal-setup');
const { admin } = api;
const makeDeal = (pipeline, extra = {}) =>
  admin.post(
    '/deals',
    { name: uniq('Сделка'), stage_id: pipeline.stages[0].id, owner_id: api.owner.id, ...extra },
    201,
  );

test('теги сделок: переименование со слиянием и удаление во всех сделках, только для администратора', async () => {
  const cold = `Холод${uniqueToken()}`;
  const warm = `Тёплые${uniqueToken()}`;
  const vip = `VIP${uniqueToken()}`;
  const stageId = api.stages[0].id;
  const a = await admin.post('/deals', { name: uniq('Теги А'), stage_id: stageId, tags: `${cold}, ${vip}` }, 201);
  const b = await admin.post(
    '/deals',
    { name: uniq('Теги Б'), stage_id: stageId, tags: `${cold.toLowerCase()}, ${warm}` },
    201,
  );
  const countOf = (tags, name) => tags.find(row => row.name.toLowerCase() === name.toLowerCase())?.count;

  assert.equal(countOf(await admin.get('/deal-tags'), cold), 2);
  const renamed = await admin.post('/deal-tags/rename', { from: warm, to: vip });
  assert.equal(renamed.changed, 1);
  assert.equal((await admin.get(`/deals/${b.id}`)).tags, `${cold.toLowerCase()}, ${vip}`);
  await admin.post('/deal-tags/rename', { from: vip, to: 'a,b' }, 400);

  const staff = await api.addMember('Не администратор');
  await staff.client.post('/deal-tags/delete', { tag: cold }, 403);
  const removed = await admin.post('/deal-tags/delete', { tag: cold.toUpperCase() });
  assert.equal(removed.changed, 2);
  assert.equal((await admin.get(`/deals/${a.id}`)).tags, vip);
  assert.equal(countOf(removed.tags, cold), undefined);
  for (const deal of [a, b]) await admin.del(`/deals/${deal.id}`, { reason: 'Не целевой' });
});

test('этапы воронки: новый этап встаёт перед закрытыми, порядок меняется только полным списком', async () => {
  const fresh = await api.addPipeline();
  const added = await admin.post(
    '/stages',
    { pipeline_id: fresh.pipeline.id, name: 'Переговоры', color: '#abc123' },
    201,
  );
  const listing = () => admin.get(`/stages?pipeline_id=${fresh.pipeline.id}`);
  const stages = await listing();
  assert.equal(stages[stages.length - 3].id, added.id);

  const activeIds = fresh.stages.filter(stage => stage.kind === 'active').map(stage => stage.id);
  await admin.put(`/pipelines/${fresh.pipeline.id}/stage-order`, { ids: [added.id, ...activeIds] });
  assert.equal((await listing())[0].id, added.id);
  await admin.put(`/pipelines/${fresh.pipeline.id}/stage-order`, { ids: [added.id] }, 400);
});

test('автоматизация этапа: одна задача при входе в этап, повтор правок её не дублирует', async () => {
  const fresh = await api.addPipeline();
  const stage = await admin.post(
    '/stages',
    { pipeline_id: fresh.pipeline.id, name: 'Позвонить', color: '#abc123' },
    201,
  );
  await admin.put(`/stages/${stage.id}/automation`, { task_title: 'Позвонить клиенту', due_days: 2 });
  assert.equal((await admin.get(`/pipelines/${fresh.pipeline.id}/automations`))[0].task_title, 'Позвонить клиенту');

  const deal = await makeDeal(fresh);
  await admin.patch(`/deals/${deal.id}`, { stage_id: stage.id });
  const made = (await admin.get(`/deals/${deal.id}`)).tasks.filter(row => row.title === 'Позвонить клиенту');
  assert.equal(made.length, 1);
  assert.equal(made[0].owner_id, api.owner.id);
  await admin.patch(`/deals/${deal.id}`, { price: 125000 });
  assert.equal((await admin.get(`/deals/${deal.id}`)).tasks.filter(row => row.title === 'Позвонить клиенту').length, 1);

  await admin.del(`/stages/${stage.id}/automation`);
  assert.equal((await admin.get(`/pipelines/${fresh.pipeline.id}/automations`)).length, 0);
});

test('входящие заявки: принять в сделку, отклонить и вернуть', async () => {
  const fresh = await api.addPipeline();
  const company = await admin.post('/companies', { name: uniq('Заявочная') }, 201);
  const incoming = await admin.post(
    '/inbox',
    {
      pipeline_id: fresh.pipeline.id,
      title: 'Запрос на пилот',
      contact_name: 'Example Person',
      company_name: company.name,
      email: 'lead@example.test',
      source: 'Сайт',
      message: 'Нужна встреча',
    },
    201,
  );
  const inbox = state => admin.get(`/inbox?pipeline_id=${fresh.pipeline.id}${state ? `&state=${state}` : ''}`);
  assert.equal((await inbox())[0].id, incoming.id);
  await admin.post(`/inbox/${incoming.id}/accept`, { stage_id: 999999 }, 400);
  const accepted = await admin.post(`/inbox/${incoming.id}/accept`, {
    stage_id: fresh.stages[1].id,
    owner_id: api.owner.id,
  });
  const deal = await admin.get(`/deals/${accepted.deal_id}`);
  expectFields(deal, { source: 'Сайт', company_id: company.id });
  await admin.post(`/inbox/${incoming.id}/accept`, { stage_id: fresh.stages[1].id }, 409);
  assert.equal((await inbox('accepted'))[0].deal_id, accepted.deal_id);

  const dismissed = await admin.post(
    '/inbox',
    { pipeline_id: fresh.pipeline.id, title: 'Неактуально', phone: '+70000000000' },
    201,
  );
  await admin.post(`/inbox/${dismissed.id}/reject`);
  assert.equal((await inbox('rejected'))[0].id, dismissed.id);
  await admin.post(`/inbox/${dismissed.id}/restore`);
  assert.equal((await inbox('pending'))[0].id, dismissed.id);
});

test('форма заявок на сайте: публичная страница, отправка без отметки уходит под подозрение, выключение', async () => {
  const fresh = await api.addPipeline();
  const form = await admin.post(`/pipelines/${fresh.pipeline.id}/forms`, { title: 'Запросить консультацию' }, 201);
  assert.match(form.token, /^.{48}$/);
  const url = `${api.base}/public/forms/${form.token}`;
  const info = await fetch(url);
  assert.equal(info.status, 200);
  assert.equal((await info.json()).title, 'Запросить консультацию');

  const sent = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contact_name: 'Form Lead', email: 'form@example.test', message: 'Хочу консультацию' }),
  });
  assert.equal(sent.status, 201);
  // отправка мимо страницы формы не теряется: она попадает во вкладку «Под подозрением»
  const suspicious = await admin.get(`/inbox?pipeline_id=${fresh.pipeline.id}&state=suspicious`);
  assert.ok(
    suspicious.some(
      row =>
        row.email === 'form@example.test' &&
        row.source === 'Форма: Запросить консультацию' &&
        row.suspicious === 'без отметки формы',
    ),
  );
  await admin.patch(`/forms/${form.id}`, { title: form.title, active: false });
  assert.equal((await fetch(url)).status, 404);
});

test('свои поля сделки: значения, проверка ссылок, списки с допустимыми вариантами, поиск по значению', async () => {
  const fresh = await api.addPipeline();
  const deal = await makeDeal(fresh);
  const field = await admin.post(
    '/custom-fields',
    { entity_type: 'deal', name: uniq('Договор'), field_type: 'url' },
    201,
  );
  const valueUrl = `/custom-fields/${field.id}/values/${deal.id}`;
  const link = `https://example.test/contract-${uniqueToken()}`;
  await admin.put(valueUrl, { value: link });
  const row = (await admin.get(`/deals?pipeline_id=${fresh.pipeline.id}`)).find(item => item.id === deal.id);
  assert.equal(JSON.parse(row.custom_values)[String(field.id)], link);
  assert.ok(hasId((await admin.get(`/search?q=${link.split('/').pop()}`)).deals, deal.id));
  assert.equal((await admin.get(`/deals/${deal.id}`)).custom_fields.find(item => item.id === field.id).value, link);
  await admin.put(valueUrl, { value: 'javascript:alert(1)' }, 400);
  await admin.patch(`/custom-fields/${field.id}`, { name: field.name }, 200);
  assert.ok((await admin.get('/custom-fields?entity_type=deal')).some(item => item.name === field.name));

  const duplicateOptions = {
    entity_type: 'deal',
    name: 'Недопустимый список',
    field_type: 'select',
    options: ['RU', 'ru'],
  };
  await admin.post('/custom-fields', duplicateOptions, 400);
  const select = await admin.post(
    '/custom-fields',
    { entity_type: 'deal', name: uniq('Контур'), field_type: 'select', options: ['RU', 'EN'] },
    201,
  );
  assert.equal(select.options_json, JSON.stringify(['RU', 'EN']));
  const selectUrl = `/custom-fields/${select.id}/values/${deal.id}`;
  await admin.put(selectUrl, { value: 'Other' }, 400);
  await admin.put(selectUrl, { value: 'RU' });
  await admin.patch(`/custom-fields/${select.id}`, { name: select.name, options: ['EN'] }, 400);
  await admin.patch(`/custom-fields/${select.id}`, { name: select.name, options: ['RU', 'EN', 'Global'] });
  assert.equal((await admin.get(`/deals/${deal.id}`)).custom_fields.find(item => item.id === select.id).value, 'RU');
});

test('порядок полей сделки и макет карточки с полем: проверки и сохранение', async () => {
  const fresh = await api.addPipeline();
  const field = await admin.post(
    '/custom-fields',
    { entity_type: 'deal', name: uniq('Порядок'), field_type: 'url' },
    201,
  );
  const key = `field:${field.id}`;
  assert.deepEqual(await admin.get('/deal-field-order'), []);
  assert.deepEqual(await admin.put('/deal-field-order', { keys: [key, 'price', 'tags'] }), [key, 'price', 'tags']);
  assert.deepEqual(await admin.get('/deal-field-order'), [key, 'price', 'tags']);
  for (const keys of [['price', 'price'], ['field:999999'], ['name']])
    await admin.put('/deal-field-order', { keys }, 400);
  await admin.put('/deal-field-order', { keys: [] });

  const layout = `/pipelines/${fresh.pipeline.id}/card-layout`;
  await admin.put(layout, { fields: ['field:999999'] }, 400);
  const saved = await admin.put(layout, { fields: ['client', key] });
  assert.deepEqual(saved.fields, ['client', key]);
});

test('личные колонки таблицы сделок: значения по умолчанию, замена, ширины в пределах', async () => {
  const staff = await api.addMember('Колонки сделок');
  const me = staff.client;
  const field = await admin.post(
    '/custom-fields',
    { entity_type: 'deal', name: uniq('Колонка'), field_type: 'url' },
    201,
  );
  assert.deepEqual((await me.get('/me/deal-columns')).columns, ['name', 'contact', 'company', 'stage', 'price']);
  const chosen = ['name', 'owner', `field:${field.id}`];
  await me.put('/me/deal-columns', { columns: chosen });
  assert.deepEqual((await me.get('/me/deal-columns')).columns, chosen);
  await me.put('/me/deal-columns', { columns: ['owner'] }, 400);
  await me.put('/me/deal-columns', { columns: ['name', 'name'] }, 400);

  // ширины от 70 до 900 пикселей, чужие ключи отбрасываются, без widths прежние остаются
  await me.put('/me/deal-columns', {
    columns: ['name', 'owner'],
    widths: { name: 320.4, owner: 20, nope: 200, price: 5000 },
  });
  const widths = { name: 320, owner: 70, price: 900 };
  assert.deepEqual((await me.get('/me/deal-columns')).widths, widths);
  await me.put('/me/deal-columns', { columns: ['name', 'owner', 'stage'] });
  assert.deepEqual((await me.get('/me/deal-columns')).widths, widths);
  await me.put('/me/deal-columns', { columns: ['name', 'field:999999'] }, 400);
});
