// Сделки: создание и история, звонки и письма, причины отказа, перенос, заметки, копия, контакты, корзина,
// массовые действия, быстрое создание, CSV.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectFields, hasId, peek, startApi, uniq, uniqueToken } from './api-harness.mjs';

const api = await startApi('deals');
const { admin, db } = api;
const [first, second] = api.stages;
const pipelineId = api.pipeline.id;
const dealOf = id => admin.get(`/deals/${id}`);
const dealList = () => admin.get(`/deals?pipeline_id=${pipelineId}`);

async function newDeal(extra = {}) {
  const name = uniq('Сделка');
  const deal = await admin.post('/deals', { name, stage_id: first.id, owner_id: api.owner.id, ...extra }, 201);
  return { ...deal, name };
}

test('автор и последний правщик сделки ставятся сами', async () => {
  const deal = await newDeal({ price: 120000 });
  const card = await dealOf(deal.id);
  assert.deepEqual([card.created_by, card.updated_by], [api.owner.id, api.owner.id]);
});

test('звонки и письма: допустимые виды, порядок, автор и превью в списке', async () => {
  const deal = await newDeal();
  const url = `/deals/${deal.id}/communications`;
  await admin.post(url, { kind: 'call', direction: 'outgoing', body: 'Обсудили пилот' }, 201);
  await admin.post(url, { kind: 'email', direction: 'incoming', subject: 'Запрос КП', body: 'Ждём предложение' }, 201);
  await admin.post(url, { kind: 'sms', direction: 'incoming', body: 'Неизвестный тип' }, 400);
  await admin.post(url, { kind: 'message', direction: 'incoming', body: ' ' }, 400);

  const log = (await dealOf(deal.id)).communications;
  assert.deepEqual(
    log.map(row => row.kind),
    ['email', 'call'],
  );
  expectFields(log[0], { subject: 'Запрос КП' });
  expectFields(log[1], { author: 'Owner' });
  const preview = (await dealList()).find(row => row.id === deal.id);
  expectFields(preview, { last_communication_kind: 'email', last_communication_text: 'Запрос КП' });
  // записанное руками уже прочитано: новыми (seen_at NULL) бывают только входящие из подключений
  assert.equal(
    db
      .prepare(
        "SELECT COUNT(*) FROM deal_communications WHERE deal_id IN (SELECT value FROM json_each(?)) AND direction='incoming' AND seen_at IS NULL",
      )
      .pluck()
      .get(JSON.stringify([deal.id])),
    0,
  );
});

test('изменения полей пишутся в историю, пустое сохранение ничего не добавляет', async () => {
  const deal = await newDeal({ price: 120000 });
  const staff = await api.addMember('Новый ответственный сделки');
  await admin.patch(`/deals/${deal.id}`, { stage_id: second.id });
  const moved = await dealOf(deal.id);
  expectFields(moved, { stage_id: second.id, pipeline_name: api.pipeline.name });
  const stageEvent = moved.activity.find(row => row.event.startsWith('Этап изменён:'));
  assert.equal(moved.stage_since, stageEvent.created_at);

  await admin.patch(`/deals/${deal.id}`, { price: 120000 });
  assert.equal((await dealOf(deal.id)).stage_since, moved.stage_since);
  const eventsBefore = (await dealOf(deal.id)).activity.length;
  await admin.patch(`/deals/${deal.id}`, { price: 120000 });
  assert.equal((await dealOf(deal.id)).activity.length, eventsBefore);

  await admin.patch(`/deals/${deal.id}`, { price: 125000, owner_id: staff.user.id, source: 'Выставка' });
  const events = (await dealOf(deal.id)).activity.map(row => row.event);
  for (const line of [
    'Поле «Бюджет»: 120\u00a0000 ₽ → 125\u00a0000 ₽',
    'Поле «Ответственный»: Owner → Новый ответственный сделки',
    'Поле «Источник»: — → Выставка',
  ]) {
    assert.ok(events.includes(line), line);
  }
});

test('причины отказа: без причины закрыть нельзя ни правкой, ни созданием, ни массово', async () => {
  const deal = await newDeal();
  const lost = api.lostStage.id;
  await admin.patch(`/deals/${deal.id}`, { stage_id: lost }, 400);
  await admin.patch(`/deals/${deal.id}`, { stage_id: lost, loss_reason: '' }, 400);
  await admin.patch(`/deals/${deal.id}`, { stage_id: lost, loss_reason: 'Без причины' }, 400);
  await admin.post('/deals', { name: 'Сразу закрыта', stage_id: lost }, 400);
  await admin.post('/deals/bulk', { ids: [deal.id], action: 'stage', stage_id: lost }, 400);
  await admin.patch(`/deals/${deal.id}`, { loss_reason: 42 }, 400);
});

test('справочник причин отказа: добавить, переименовать, упорядочить, скрыть, удалить', async () => {
  const deal = await newDeal({ price: 120000 });
  const reasons = await admin.get('/loss-reasons');
  assert.deepEqual(
    reasons.map(row => row.name),
    ['Не устроили условия', 'Дорого', 'Выбрали других', 'Долго не отвечает'],
  );
  const extra = await admin.post('/loss-reasons', { name: 'Ушли к конкуренту' }, 201);
  await admin.post('/loss-reasons', { name: 'ушли к конкуренту' }, 409);
  await admin.post('/loss-reasons', { name: 'Без причины' }, 400);
  await admin.put('/loss-reasons/order', { ids: [extra.id, ...reasons.map(row => row.id)] });
  assert.equal((await admin.get('/loss-reasons'))[0].name, 'Ушли к конкуренту');
  await admin.put('/loss-reasons/order', { ids: [extra.id] }, 400);
  await admin.patch(`/loss-reasons/${extra.id}`, { hidden: true });
  assert.equal((await admin.get('/loss-reasons')).find(row => row.id === extra.id).hidden, 1);
  await admin.del(`/loss-reasons/${extra.id}`);

  // причина, которой пользуются сделки, не удаляется, а переименование доходит до сделок
  await admin.patch(`/deals/${deal.id}`, { stage_id: api.lostStage.id, loss_reason: 'Дорого' });
  assert.equal((await dealOf(deal.id)).loss_reason, 'Дорого');
  const used = (await admin.get('/loss-reasons')).find(row => row.name === 'Дорого');
  assert.equal(used.deals, 1);
  await admin.del(`/loss-reasons/${used.id}`, null, 409);
  assert.equal((await admin.patch(`/loss-reasons/${used.id}`, { name: 'Дорого для клиента' })).changed, 1);
  assert.equal((await dealOf(deal.id)).loss_reason, 'Дорого для клиента');
  await admin.patch(`/loss-reasons/${used.id}`, { name: 'Дорого' });

  // другие поля закрытой сделки правятся без новой причины; выгрузка знает причину; возврат на этап стирает её
  await admin.patch(`/deals/${deal.id}`, { price: 130000 });
  await admin.patch(`/deals/${deal.id}`, { price: 120000 });
  assert.ok((await admin.get('/export/deals.csv')).includes('loss_reason'));
  await admin.patch(`/deals/${deal.id}`, { stage_id: first.id });
  assert.equal((await dealOf(deal.id)).loss_reason, '');
});

test('перенос в другую воронку записывается в историю и меняет списки', async () => {
  const deal = await newDeal();
  const target = await api.addPipeline('Повторные продажи');
  await admin.patch(`/deals/${deal.id}`, { stage_id: target.stages[0].id });
  const moved = await dealOf(deal.id);
  assert.equal(moved.pipeline_id, target.pipeline.id);
  assert.ok(moved.activity.map(row => row.event).some(text => text.includes('Перенос в воронку «Повторные продажи»')));
  assert.ok(!hasId(await dealList(), deal.id));
  assert.ok(hasId(await admin.get(`/deals?pipeline_id=${target.pipeline.id}`), deal.id));
});

test('заметки сделки закрепляются, копия сделки переносит данные, но не историю', async () => {
  const company = await admin.post('/companies', { name: uniq('Копируемая') }, 201);
  const contact = await admin.post('/contacts', { name: uniq('Контакт копии'), company_id: company.id }, 201);
  const field = await admin.post(
    '/custom-fields',
    { entity_type: 'deal', name: uniq('Договор'), field_type: 'url' },
    201,
  );
  const deal = await newDeal({ contact_id: contact.id, company_id: company.id, price: 120000 });
  await admin.put(`/custom-fields/${field.id}/values/${deal.id}`, { value: 'https://example.test/contract' });
  await admin.patch(`/deals/${deal.id}`, { stage_id: second.id });

  const note = await admin.post(`/deals/${deal.id}/notes`, { body: 'Call next week' }, 201);
  const noteUrl = `/deals/${deal.id}/notes/${note.id}`;
  await admin.patch(noteUrl, { pinned: 'yes' }, 400);
  await admin.patch(`/deals/${deal.id}/notes/999999`, { pinned: true }, 404);
  assert.equal((await admin.patch(noteUrl, { pinned: true })).pinned, true);
  assert.equal((await dealOf(deal.id)).notes[0].pinned, 1);
  assert.equal((await admin.patch(noteUrl, { pinned: false })).pinned, false);

  const copy = await admin.post(`/deals/${deal.id}/duplicate`, null, 201);
  const copied = await dealOf(copy.id);
  expectFields(copied, {
    name: `${deal.name} (копия)`,
    stage_id: first.id,
    owner_id: api.owner.id,
    price: 120000,
    company_id: company.id,
    contact_id: contact.id,
    notes: [],
    communications: [],
    attachments: [],
  });
  assert.deepEqual(
    copied.contacts.map(row => row.id),
    [contact.id],
  );
  assert.equal(JSON.parse(copied.custom_values)[String(field.id)], 'https://example.test/contract');
});

test('несколько контактов в сделке: добавить, порядок, основной, убрать', async () => {
  const tag = uniqueToken();
  const one = await admin.post('/contacts', { name: `${tag} Первый` }, 201);
  const two = await admin.post('/contacts', { name: `${tag} Второй` }, 201);
  const deal = await newDeal({ contact_id: one.id });
  const url = `/deals/${deal.id}/contacts`;

  await admin.post(url, { contact_id: two.id }, 201);
  await admin.post(url, { contact_id: two.id }, 409);
  assert.deepEqual(
    (await dealOf(deal.id)).contacts.map(row => row.id),
    [one.id, two.id],
  );
  assert.ok((await admin.get(`/contacts/${two.id}`)).deals.some(row => row.id === deal.id));
  const search = await admin.get(`/deals?pipeline_id=${pipelineId}&q=${tag}%20Второй`);
  assert.ok(hasId(search, deal.id));
  const row = (await dealList()).find(item => item.id === deal.id);
  assert.ok(row.contact_names.includes(`${tag} Второй`));
  assert.equal(row.contact_count, 2);

  await admin.patch(`/deals/${deal.id}`, { contact_id: two.id });
  assert.deepEqual(
    (await dealOf(deal.id)).contacts.map(item => item.id),
    [two.id, one.id],
  );
  await admin.del(`${url}/${two.id}`);
  assert.equal((await dealOf(deal.id)).contact_id, one.id);
  assert.ok(!(await admin.get(`/contacts/${two.id}`)).deals.some(item => item.id === deal.id));
  await admin.del(`${url}/${two.id}`, null, 404);
});

test('удалённая сделка уходит в корзину вместе с задачами и возвращается', async () => {
  const deal = await newDeal({ price: 9999 });
  const task = await admin.post(
    '/tasks',
    { title: uniq('Restore task'), deal_id: deal.id, owner_id: api.owner.id },
    201,
  );
  assert.ok(hasId(await dealList(), deal.id));
  await admin.del(`/deals/${deal.id}`, {}, 400);
  await admin.del(`/deals/${deal.id}`, { reason: 'Не целевой' });
  await admin.get(`/deals/${deal.id}`, 404);
  await admin.del(`/deals/${deal.id}`, { reason: 'Не целевой' }, 404);
  assert.ok(!hasId(await dealList(), deal.id));
  assert.ok(!hasId(await admin.get('/tasks?state=all'), task.id));
  assert.ok(hasId(await admin.get('/trash/deals'), deal.id));
  assert.doesNotMatch(await admin.get('/export/deals.csv'), new RegExp(deal.name));

  await admin.post(`/deals/${deal.id}/restore`);
  assert.equal((await dealOf(deal.id)).name, deal.name);
  assert.ok(hasId(await admin.get('/tasks?state=all'), task.id));
  assert.ok(!hasId(await admin.get('/trash/deals'), deal.id));
  assert.match(await admin.get('/export/deals.csv'), new RegExp(deal.name));
});

test('массовые действия со сделками: проверки, этап, причина, владелец, задача, поле, теги, удаление', async () => {
  const staff = await api.addMember('Владелец пачки');
  const field = await admin.post(
    '/custom-fields',
    { entity_type: 'deal', name: uniq('Ссылка'), field_type: 'url' },
    201,
  );
  const select = await admin.post(
    '/custom-fields',
    { entity_type: 'deal', name: uniq('Контур'), field_type: 'select', options: ['RU', 'EN'] },
    201,
  );
  const a = await newDeal();
  const b = await newDeal();
  const ids = [a.id, b.id];
  const bulk = (body, status) => admin.post('/deals/bulk', { ids, ...body }, status);
  const fieldOf = async (id, fieldId) => (await dealOf(id)).custom_fields.find(row => row.id === fieldId).value;

  await admin.post('/deals/bulk', { ids: [a.id, 999999], action: 'stage', stage_id: second.id }, 404);
  assert.equal((await dealOf(a.id)).stage_id, first.id);
  await admin.post('/deals/bulk', { ids: [a.id, a.id], action: 'delete' }, 400);
  assert.equal((await bulk({ action: 'stage', stage_id: second.id })).updated, 2);
  assert.equal((await dealOf(b.id)).stage_id, second.id);
  await bulk({ action: 'stage', stage_id: api.lostStage.id, loss_reason: 'Выбрали других' });
  assert.equal((await dealOf(a.id)).loss_reason, 'Выбрали других');
  await bulk({ action: 'stage', stage_id: second.id });
  assert.equal((await dealOf(a.id)).loss_reason, '');

  await bulk({ action: 'owner', owner_id: staff.user.id });
  assert.equal((await dealOf(a.id)).owner_id, staff.user.id);
  await bulk({ action: 'owner', owner_id: api.owner.id });
  const control = uniq('Общий контроль');
  await bulk({ action: 'task', title: control, owner_id: api.owner.id });
  assert.equal((await admin.get('/tasks?state=all')).filter(row => row.title === control).length, 2);

  await bulk({ action: 'field', field_id: field.id, value: 'javascript:bad' }, 400);
  assert.equal(await fieldOf(a.id, field.id), '');
  await bulk({ action: 'field', field_id: field.id, value: 'https://example.test/bulk' });
  assert.equal(await fieldOf(b.id, field.id), 'https://example.test/bulk');
  await bulk({ action: 'field', field_id: select.id, value: 'Other' }, 400);
  await bulk({ action: 'field', field_id: select.id, value: 'EN' });
  assert.equal(await fieldOf(b.id, select.id), 'EN');

  const tagsOf = async id => (await dealOf(id)).tags;
  await bulk({ action: 'tags', mode: 'add', tags: 'Срочно, Пилот' });
  await bulk({ action: 'tags', mode: 'add', tags: 'срочно, Входящий' });
  assert.equal(await tagsOf(a.id), 'Срочно, Пилот, Входящий');
  await bulk({ action: 'tags', mode: 'remove', tags: 'ПИЛОТ' });
  assert.equal(await tagsOf(b.id), 'Срочно, Входящий');
  await bulk({ action: 'tags', mode: 'replace', tags: '' });
  assert.equal(await tagsOf(a.id), '');

  await bulk({ action: 'delete' }, 400);
  await bulk({ action: 'delete', loss_reason: 'Не целевой' });
  assert.ok(!(await dealList()).some(row => ids.includes(row.id)));
  for (const id of ids) await admin.post(`/deals/${id}/restore`);
});

test('быстрое создание сделки: связанные контакт и компания, откат при ошибке', async () => {
  const counts = () =>
    peek(
      db,
      'SELECT (SELECT COUNT(*) FROM deals)+(SELECT COUNT(*) FROM contacts)+(SELECT COUNT(*) FROM companies) total',
    ).total;
  const staff = await api.addMember('Владелец быстрой');
  const stage_id = first.id;
  const before = counts();
  await admin.post('/deals/quick', { name: 'Bad quick deal', stage_id, company_address: 'No company' }, 400);
  assert.equal(counts(), before);

  const quick = await admin.post(
    '/deals/quick',
    {
      name: uniq('Quick deal'),
      stage_id,
      price: 80000,
      contact_name: 'Quick Contact',
      contact_phone: '+70000000000',
      contact_email: 'quick@example.test',
      company_name: 'Quick Company',
      company_address: 'Москва, Тестовая 1',
    },
    201,
  );
  const page = await dealOf(quick.id);
  expectFields(page, { contact_name: 'Quick Contact', company_name: 'Quick Company' });
  assert.equal((await admin.get(`/companies/${page.company_id}`)).address, 'Москва, Тестовая 1');
  assert.equal((await admin.get(`/contacts/${page.contact_id}`)).company_id, page.company_id);

  const linked = await admin.post(
    '/deals/quick',
    {
      name: uniq('Linked deal'),
      stage_id,
      price: 95000,
      contact_id: page.contact_id,
      company_id: page.company_id,
      owner_id: staff.user.id,
      source: 'Рекомендация',
      tags: 'Пилот',
      description: 'Создано из полной формы',
    },
    201,
  );
  expectFields(await dealOf(linked.id), {
    contact_id: page.contact_id,
    company_id: page.company_id,
    owner_id: staff.user.id,
    description: 'Создано из полной формы',
    tags: 'Пилот',
  });
  const dealsBefore = peek(db, 'SELECT COUNT(*) total FROM deals').total;
  await admin.post(
    '/deals/quick',
    { name: 'Conflicting contact', stage_id, contact_id: page.contact_id, contact_name: 'Duplicate' },
    400,
  );
  assert.equal(peek(db, 'SELECT COUNT(*) total FROM deals').total, dealsBefore);
});

test('импорт сделок из CSV: кавычки, этап по названию, бюджет с пробелом, компания по имени', async () => {
  const company = await admin.post('/companies', { name: uniq('Импортная') }, 201);
  const title = `Новый; пилот ${uniqueToken()}`;
  const result = await admin.post('/import/deals.csv', {
    pipeline_id: pipelineId,
    csv: `Название сделки;Этап;Бюджет;Компания\n"${title}";${second.name};50 000;${company.name}`,
  });
  assert.equal(result.imported, 1);
  const row = (await dealList()).find(item => item.name === title);
  expectFields(row, { price: 50000, company_id: company.id, stage_id: second.id });
  assert.match(await admin.get('/export/deals.csv'), /Новый; пилот/);
});

test('импорт сделок различает одноимённые контакты разных компаний', async () => {
  const tag = uniqueToken();
  const alpha = await admin.post('/companies', { name: `${tag} Alpha` }, 201);
  const beta = await admin.post('/companies', { name: `${tag} Beta` }, 201);
  const personA = await admin.post('/contacts', { name: 'Shared Name', company_id: alpha.id }, 201);
  const personB = await admin.post('/contacts', { name: 'Shared Name', company_id: beta.id }, 201);
  const name = `Matched ${tag}`;
  const result = await admin.post('/import/deals.csv', {
    pipeline_id: pipelineId,
    csv: `name,company_name,contact_name\n${name},${tag} Beta,Shared Name`,
  });
  assert.equal(result.imported, 1);
  const deal = peek(db, 'SELECT id,company_id,contact_id FROM deals WHERE name=?', name);
  expectFields(deal, { company_id: beta.id, contact_id: personB.id });
  assert.ok(deal.contact_id !== personA.id);
});

test('открытые сделки воронки считаются по этапам «в работе», итог — сумма бюджетов', async () => {
  const fresh = await api.addPipeline();
  const [open, , , closed] = fresh.stages;
  const amounts = [70000, 50000];
  for (const price of amounts) await admin.post('/deals', { name: uniq('Открытая'), stage_id: open.id, price }, 201);
  const lost = await admin.post('/deals', { name: uniq('Закрытая'), stage_id: open.id, price: 9999 }, 201);
  await admin.patch(`/deals/${lost.id}`, { stage_id: closed.id, loss_reason: 'Дорого' });
  const kinds = new Set(fresh.stages.filter(stage => stage.kind === 'active').map(stage => stage.id));
  const list = (await admin.get(`/deals?pipeline_id=${fresh.pipeline.id}`)).filter(row => kinds.has(row.stage_id));
  assert.equal(list.length, 2);
  assert.equal(
    list.reduce((sum, row) => sum + (row.price || 0), 0),
    120000,
  );
});

// выгрузка сделок amoCRM («Этап сделки», «Бюджет ₽», «Полное имя контакта») грузилась
// с бюджетом 0, без контакта и вся на первый этап; большой файл получал текст для агента
test('загрузка CSV сделок: заголовки выгрузки amoCRM и понятный текст про большой файл', async () => {
  const stage = api.stages[1];
  const name = uniq('Сделка из ОМА');
  const person = uniq('Ирина Егельская');
  const csv = `ID,Название сделки,Бюджет ₽,Этап сделки,Полное имя контакта\n1,${name},"150 000",${stage.name},${person}\n`;
  const result = await admin.post('/import/deals.csv', { pipeline_id: pipelineId, csv });
  assert.equal(result.imported, 1);
  const deal = peek(
    db,
    'SELECT d.price,d.stage_id,c.name contact FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id WHERE d.name=?',
    name,
  );
  expectFields(deal, { price: 150000, stage_id: stage.id, contact: person });

  const big = await admin.post(
    '/import/deals.csv',
    { pipeline_id: pipelineId, csv: 'name\n' + 'a\n'.repeat(460_000) },
    413,
  );
  assert.match(big.error, /разбейте таблицу на части/);
  const huge = await admin.post(
    '/import/deals.csv',
    { pipeline_id: pipelineId, csv: 'name\n' + 'a'.repeat(1_100_000) },
    413,
  );
  assert.match(huge.error, /разбейте таблицу на части/);
});
