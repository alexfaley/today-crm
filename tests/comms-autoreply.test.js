import { temporaryDb } from './autoreply-test-db.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { startApi, uniq } from './api-harness.mjs';
import { settingsSections } from '../src/settings-sections.js';
import { groupConversations } from '../src/comms-view.js';

const api = await startApi('comms-auto');
assert.equal(api.db.name, temporaryDb());
const { ACTIVE_RULES_SQL, AUTO_PER_MINUTE, MINUTE_SQL, OTHER_PLACE_SQL, DEAL_PRIOR_SQL, LEAD_PRIOR_SQL } =
  await import('../server/comms/autoreply.js');
const { messageInput, saveCommunication } = await import('../server/comms/api.js');
const { admin, db, owner } = api;
const stage = api.stages.find(s => s.kind === 'active');
const path = '/settings/auto-replies';
const addLink = (channel, extra = {}) =>
  admin.post(
    '/integrations/links',
    {
      name: channel,
      kind: 'messaging',
      url: 'https://example.test/bridge',
      pipeline_id: stage.pipeline_id,
      channels: [{ code: channel, title: channel }],
      ...extra,
    },
    201,
  );
const a = await addLink('telegram_1');
const b = await addLink('tg_personal_2');
const phone = await addLink('Телефония', { kind: 'telephony', channels: [] });
const mail = await addLink('Почта', { kind: 'mail', channels: [], mailbox: 'test@example.test' });
const deal = db
  .prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)')
  .run('Заказ', stage.id, owner.id).lastInsertRowid;
const first = { kind: 'first', text: 'Здравствуйте!' };
const keywords = { kind: 'keywords', keywords: ['Счёт', 'сколько стоит'], text: 'Прайс' };
const create = rule => admin.post(path, rule, 201);
const row = id => db.prepare('SELECT * FROM deal_communications WHERE id=?').get(id);
const replies = peer =>
  db.prepare("SELECT * FROM deal_communications WHERE peer=? AND subject='autoreply' ORDER BY id").all(peer);
const latest = () =>
  db.prepare("SELECT id,payload_json FROM webhook_events WHERE event_type='message.send' ORDER BY id DESC").get();
const used = link =>
  db.prepare('SELECT sum(sent) FROM messenger_daily WHERE integration_id=?').pluck().get(link.id) || 0;
beforeEach(() => db.exec('DELETE FROM autoreply_rules; DELETE FROM autoreply_state; DELETE FROM messenger_daily'));

async function send(link, url, body, status = 201, method = 'POST') {
  const res = await admin.raw('/v1/' + url, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + link.token },
    body: JSON.stringify(body),
  });
  const result = await res.json();
  assert.equal(res.status, status, JSON.stringify(result));
  await tick();
  return result;
}
const incoming = (link, peer, fields = {}) => ({
  channel: link.channels[0].code,
  direction: 'incoming',
  text: 'Счет',
  peer,
  external_id: uniq('msg'),
  ...fields,
});
const receive = (peer, fields = {}, link = a, status = 201) =>
  send(link, 'messages', incoming(link, peer, fields), status);
const patch = (link, id, fields, status = 200) => send(link, 'messages/' + id, fields, status, 'PATCH');

test('правила доступны по settings.integrations, по личному ключу только чтение', async () => {
  const { client, user } = await api.addMember('Сотрудник');
  const { roleForRights } = await import('../server/access/migrate.js');
  await api.newClient().get(path, 401);
  await admin.patch('/users/' + user.id, { role_id: roleForRights(db, ['deals.edit', 'see.notes'], 'all') });
  const sees = async () => settingsSections(await client.get('/me')).some(([key]) => key === 'auto-replies');
  assert.equal(await sees(), false);
  await client.get(path, 403);
  await client.post(path, first, 403);
  await client.patch(path + '/1', first, 403);
  await client.del(path + '/1', null, 403);
  await admin.patch('/users/' + user.id, { role_id: roleForRights(db, ['settings.integrations'], 'all') });
  assert.equal(await sees(), true);
  const rule = await client.post(path, first, 201);
  const key = await admin.post('/me/keys', { kind: 'personal', name: 'Проверка' }, 201);
  const headers = { Authorization: 'Bearer ' + key.token };
  assert.deepEqual(await (await admin.raw(path, { headers })).json(), [rule]);
  for (const method of ['POST', 'PATCH', 'DELETE'])
    assert.equal((await admin.raw(path + (method === 'POST' ? '' : '/' + rule.id), { headers, method })).status, 403);
  await client.del(path + '/' + rule.id);
});

test('проверка полей, порядок, страницы, правка и удаление правил', async () => {
  for (const bad of [
    { kind: 'all' },
    { keywords: ['лишнее'] },
    { kind: 'keywords' },
    { text: ' ' },
    { text: 'я'.repeat(4097) },
    { enabled: 1 },
    { sort_order: -1 },
    { sort_order: 0.1 },
    { integration_id: '1' },
    { integration_id: 0 },
    { integration_id: 999999 },
    { integration_id: phone.id },
    { integration_id: mail.id },
  ])
    await admin.post(path, { ...first, ...bad }, 400);
  for (const list of [null, 1, 'слово', [2], ['   '], ['!'], ['а'.repeat(121)], Array(51).fill('а')])
    await admin.post(path, { ...keywords, keywords: list }, 400);
  const one = await create({ ...first, sort_order: 2, integration_id: a.id });
  const two = await create({ ...keywords, enabled: false });
  const page = await admin.raw(path + '?limit=1');
  assert.equal(page.headers.get('x-total-count'), '2');
  assert.equal(page.headers.get('x-next-offset'), '1');
  assert.deepEqual(await page.json(), [two]);
  assert.deepEqual(await admin.get(path + '?offset=1'), [one]);
  await admin.patch(path + '/' + two.id, { keywords: [] }, 400);
  const changed = await admin.patch(path + '/' + one.id, { sort_order: 0, enabled: false, integration_id: null });
  assert.deepEqual(changed, { ...one, sort_order: 0, enabled: false, integration_id: null });
  assert.deepEqual(await admin.get(path), [changed, two]);
  await admin.del(path + '/' + one.id);
  await admin.del(path + '/' + one.id, null, 404);
  await admin.patch(path + '/' + one.id, first, 404);
});

test('сделка: первый подходящий ответ, подстановки, статус, повтор без служебной метки, вебхук только своему мостику', async () => {
  const peer = uniq('tg');
  const contact = db.prepare("INSERT INTO contacts(name) VALUES ('Анна {сделка}')").run().lastInsertRowid;
  db.prepare('INSERT INTO deal_contacts(deal_id,contact_id) VALUES (?,?)').run(deal, contact);
  await create({ ...first, enabled: false });
  await create({ ...first, integration_id: b.id });
  await create({ ...first, sort_order: 5 });
  await create({ ...keywords, text: '{имя} / {менеджер} / {сделка}' });
  const incomingRow = await receive(peer, { contact_id: contact, deal_id: deal, text: 'Мой СЧЕТ!' });
  const [reply] = replies(peer);
  assert.equal(replies(peer).length, 1);
  assert.equal(reply.body, 'Анна {сделка} / Owner / Заказ');
  assert.equal(reply.status, 'pending');
  assert.equal(reply.user_id, null);
  assert.equal(reply.deal_id, deal);
  assert.equal(reply.conv_key, row(incomingRow.id).conv_key);
  assert.equal(row(incomingRow.id).seen_at, null);
  const event = latest();
  assert.deepEqual(JSON.parse(event.payload_json), {
    id: reply.id,
    channel: a.channels[0].code,
    to: peer,
    text: reply.body,
    manager: null,
    deal_id: deal,
    reply_to: null,
    attachments: [],
  });
  assert.deepEqual(db.prepare('SELECT endpoint_id FROM webhook_deliveries WHERE event_id=?').pluck().all(event.id), [
    a.webhook_endpoint_id,
  ]);
  await patch(a, reply.id, { status: 'failed', error: 'отказ' });
  await admin.post('/deals/' + deal + '/communications/' + reply.id + '/retry', {});
  const retry = JSON.parse(latest().payload_json);
  assert.equal(retry.text, reply.body);
  assert.ok(!('subject' in retry));
  assert.equal(used(a), 2);
});

test('заявка: автоответ при заявке, PATCH своим ключом и перенос обеих строк без темы при принятии', async () => {
  const peer = uniq('tg');
  await create({ ...first, text: 'Привет, {имя}! {менеджер} {сделка}' });
  const { id, inbox_lead_id: lead } = await receive(peer, { peer_name: 'Ева' });
  const [reply] = replies(peer);
  assert.equal(reply.body, 'Привет, Ева!');
  assert.equal(reply.deal_id, null);
  assert.equal(reply.inbox_lead_id, lead);
  const payload = JSON.parse(latest().payload_json);
  assert.equal(payload.inbox_lead_id, lead);
  assert.equal(payload.deal_id, null);
  assert.equal(payload.text, reply.body);
  await patch(b, reply.id, { status: 'sent' }, 404);
  await patch(a, reply.id, { status: 'sent', external_id: uniq('sent') });
  const check = rows => {
    const items = rows.filter(r => [id, reply.id].includes(r.id)).map(r => ({ ...r, type: 'communication' }));
    const groups = groupConversations(items);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].type, 'conversation');
    const out = groups[0].items.find(r => r.id === reply.id);
    assert.equal(out.subject, 'autoreply');
    assert.equal(out.body, 'Привет, Ева!');
    assert.equal(out.user_id, null);
  };
  check(await admin.get('/inbox/' + lead + '/communications'));
  const { deal_id } = await admin.post('/inbox/' + lead + '/accept', { stage_id: stage.id });
  for (const mid of [id, reply.id]) {
    assert.equal(row(mid).deal_id, deal_id);
    assert.equal(row(mid).inbox_lead_id, null);
  }
  check((await admin.get('/deals/' + deal_id)).communications);
  await patch(a, reply.id, { status: 'read' });
  assert.equal(row(reply.id).status, 'read');
  await receive(peer);
  assert.equal(replies(peer).length, 1);
});

test('только первое входящее за историю подключения, до него нет исходящих', async () => {
  const old = uniq('old'),
    out = uniq('out'),
    peer = uniq('first');
  await receive(old);
  await create(first);
  await receive(old);
  await receive(out, { direction: 'outgoing' });
  await receive(out);
  assert.deepEqual(replies(old), []);
  assert.deepEqual(replies(out), []);
  await receive(peer);
  await receive(peer, { deal_id: deal });
  await receive(peer, {}, b);
  assert.deepEqual(
    replies(peer).map(r => r.integration_id),
    [a.id, b.id],
  );
  db.prepare('DELETE FROM autoreply_state WHERE peer=?').run(peer);
  await receive(peer);
  assert.equal(replies(peer).length, 2);
});

test('прежняя переписка в другом месте и разные записи одного телефона', async () => {
  await receive('+7 903 987-65-43');
  await create(first);
  await receive('+79039876543', { deal_id: deal });
  assert.deepEqual(replies('+79039876543'), []);
  await receive('+7 903 444-55-66', { deal_id: deal });
  await create(keywords);
  await receive('+79034445566');
  assert.deepEqual(replies('+79034445566'), []);
  assert.equal(used(a), 1);
});

test('целые слова, фразы и е/ё, порядок, один час на все правила разговора', async () => {
  await create({ ...keywords, integration_id: a.id });
  await create({ ...keywords, text: 'другое', keywords: ['ещё'], integration_id: a.id });
  const peer = uniq('kw');
  for (const text of ['просчёт', 'счётчик', 'несколько стоит', 'сколько стоит2', 'сколько это стоит'])
    await receive(peer, { text });
  await receive(peer, { text: 'Сколько стоит?' }, b);
  assert.deepEqual(replies(peer), []);
  await receive(peer, { text: 'А СКОЛЬКО,\nстоит?' });
  await receive(peer, { text: 'ЕЩЕ!' });
  assert.deepEqual(
    replies(peer).map(r => r.body),
    ['Прайс'],
  );
  db.prepare('UPDATE autoreply_state SET sent_ms=sent_ms-3600000 WHERE peer=?').run(peer);
  await receive(peer, { text: 'ЕЩЕ!' });
  assert.deepEqual(
    replies(peer).map(r => r.body),
    ['Прайс', 'другое'],
  );
});

test('старое сообщение, его повтор, повтор свежего, исходящее, звонок, почта, пустая подстановка', async () => {
  await create(first);
  await create(keywords);
  const prev = latest()?.id;
  const peer = uniq('old');
  const external_id = uniq('past');
  await receive(peer, { external_id, sent_at: Math.floor(Date.now() / 1000) - 601 });
  await receive(peer, { external_id }, a, 200);
  await receive(uniq('out'), { direction: 'outgoing' });
  await send(phone, 'calls', { direction: 'incoming', from: '+79031237654', external_id: uniq('c') });
  await send(mail, 'messages', {
    channel: 'email',
    direction: 'incoming',
    from: 'client@example.test',
    to: [mail.mailbox],
    message_id: 'in@example.test',
    text: 'Счёт',
  });
  assert.equal(latest()?.id, prev);
  const fresh = uniq('fresh');
  await receive(fresh, { external_id: fresh });
  db.prepare('DELETE FROM autoreply_state WHERE peer=?').run(fresh);
  await receive(fresh, { external_id: fresh }, a, 200);
  assert.equal(replies(fresh).length, 1);
  db.exec('DELETE FROM autoreply_rules');
  await create({ ...first, text: '{имя}{менеджер}{сделка}' });
  const empty = uniq('empty');
  await receive(empty);
  assert.deepEqual(replies(empty), []);
});

test('петля: три быстрых входящих подряд, позднее сообщение сбрасывает серию', async () => {
  const peer = uniq('loop');
  await create(keywords);
  await receive(peer);
  const fast = () => db.prepare('SELECT fast FROM autoreply_state WHERE peer=?').pluck().get(peer);
  for (const count of [1, 2, 3, 3]) {
    await receive(peer);
    assert.equal(fast(), count);
  }
  assert.equal(replies(peer).length, 1);
  db.prepare('UPDATE autoreply_state SET sent_ms=sent_ms-3000 WHERE peer=?').run(peer);
  await receive(peer);
  assert.equal(fast(), 0);
  assert.equal(replies(peer).length, 1);
});

test('минутный предел подключения и дневной лимит независимы от другого аккаунта', async () => {
  await create(keywords);
  for (let i = 0; i < AUTO_PER_MINUTE + 1; i++) await receive(uniq('minute'), { deal_id: deal });
  assert.equal(used(a), AUTO_PER_MINUTE);
  db.prepare('UPDATE autoreply_state SET sent_ms=sent_ms-60000 WHERE integration_id=?').run(a.id);
  await receive(uniq('after'));
  assert.equal(used(a), AUTO_PER_MINUTE + 1);
  await admin.patch('/integrations/links/' + b.id, { daily_limit: 1 });
  try {
    await receive(uniq('daily'), {}, b);
    const peer = uniq('over');
    await receive(peer, {}, b);
    assert.deepEqual(replies(peer), []);
    assert.equal(used(b), 1);
  } finally {
    await admin.patch('/integrations/links/' + b.id, { daily_limit: null });
  }
});

test('выключенное правило, повторный вход, отключённый вебхук и сообщение без адресата не вызывают ответ', async () => {
  const prev = latest()?.id;
  const rule = await create({ ...first, enabled: false });
  await receive(uniq('off'));
  await admin.patch(path + '/' + rule.id, { enabled: true });
  await receive('', { deal_id: deal });
  const status = value => send(a, 'channel-status', { channel: a.channels[0].code, status: value }, 200);
  const hook = active =>
    db.prepare('UPDATE webhook_endpoints SET active=? WHERE id=?').run(active, a.webhook_endpoint_id);
  try {
    await status('reauth');
    await receive(uniq('reauth'));
    await status('online');
    hook(0);
    await receive(uniq('nohook'));
    assert.equal(latest()?.id, prev);
    assert.equal(used(a), 0);
  } finally {
    hook(1);
    await status('online');
  }
});

test('два входящих до следующего такта: только одно приветствие, затем час без ответов по словам', async () => {
  await create(first);
  await create(keywords);
  const link = db.prepare('SELECT * FROM integration_links WHERE id=?').get(a.id);
  const peer = uniq('pair');
  for (let i = 0; i < 2; i++) saveCommunication(db, link, messageInput(link, incoming(a, peer)));
  assert.deepEqual(replies(peer), []);
  await tick();
  await receive(peer);
  assert.deepEqual(
    replies(peer).map(r => r.body),
    [first.text],
  );
});

test('ошибка очереди после приёма откатывает только ответ и расход лимита', async () => {
  await create(first);
  const peer = uniq('fail');
  const oldEvent = latest()?.id;
  const link = db.prepare('SELECT * FROM integration_links WHERE id=?').get(a.id);
  const saved = saveCommunication(db, link, messageInput(link, incoming(a, peer)));
  assert.ok(saved.created);
  assert.deepEqual(replies(peer), []);
  db.exec(
    "CREATE TRIGGER fail_auto BEFORE INSERT ON webhook_events WHEN NEW.event_type='message.send' BEGIN SELECT RAISE(ABORT,'test'); END",
  );
  try {
    await tick();
    assert.equal(row(saved.id).body, 'Счет');
    assert.deepEqual(replies(peer), []);
    assert.equal(used(a), 0);
    const next = await receive(uniq('fail'));
    assert.ok(row(next.id));
    assert.equal(latest()?.id, oldEvent);
    assert.equal(used(a), 0);
  } finally {
    db.exec('DROP TRIGGER fail_auto');
  }
});

test('планы поиска ограничены подключением, собеседником или интервалом отправок', () => {
  for (const [sql, params, index] of [
    [ACTIVE_RULES_SQL, [{ link: a.id }], 'idx_autoreply_link'],
    [OTHER_PLACE_SQL, [{ conv_key: 'p', deal_id: 1, inbox_lead_id: null }], 'idx_comms_chats_conv'],
    [DEAL_PRIOR_SQL, [{ conv_key: 'p', deal_id: 1, id: 10 }], 'idx_deal_communications_conv'],
    [LEAD_PRIOR_SQL, [{ conv_key: 'p', inbox_lead_id: 1, id: 10 }], 'idx_deal_communications_inbox'],
    [MINUTE_SQL, [a.id, Date.now()], 'idx_autoreply_minute'],
  ]) {
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(...params)
      .map(r => r.detail)
      .join('\n');
    assert.match(plan, new RegExp('SEARCH .*' + index));
    assert.doesNotMatch(plan, /SCAN /);
  }
});

test('импорт прежней переписки не запускает автоответ и не увеличивает счётчик новых', async () => {
  await create(first);
  const peer = uniq('history');
  const message = await receive(peer, { history: true, deal_id: deal });
  assert.ok(row(message.id).seen_at);
  assert.deepEqual(replies(peer), []);
});
