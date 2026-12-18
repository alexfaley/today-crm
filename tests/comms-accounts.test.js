import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi } from './api-harness.mjs';
import { reserveMessages } from '../server/comms/limits.js';
import { accountFilter, writeChannels } from '../src/access.js';

const { admin, pipeline, stages, owner, db, addMember } = await startApi('comms-accounts');
const make = (code, options = {}, status = 201) =>
  admin.post(
    '/integrations/links',
    {
      kind: 'messaging',
      name: code,
      channels: [{ code, title: code }],
      pipeline_id: pipeline.id,
      url: 'https://bridge.example.test/send',
      ...options,
    },
    status,
  );
const change = (link, body, status) => admin.patch('/integrations/links/' + link.id, body, status);
const report = (link, channel, status) =>
  admin.raw('/v1/channel-status', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + link.token, 'content-type': 'application/json' },
    body: JSON.stringify({ channel, status, peer: 'не сохранять' }),
  });
const channels = async client => writeChannels(await client.get('/me'));
const balance = async link => (await admin.get('/integrations/links')).find(l => l.id === link.id);
const contact = await admin.post('/contacts', { name: 'Иван', phone: '+79161234567' }, 201);
const deal = await admin.post(
  '/deals',
  {
    name: 'Поставка',
    contact_id: contact.id,
    stage_id: stages.find(s => s.kind === 'active').id,
  },
  201,
);
const path = '/deals/' + deal.id + '/messages';
const body = channel => ({ channel, text: 'Спасибо', contact_id: contact.id });

test('состояние принимает только ключ действующего подключения, отдельно по каналам', async () => {
  const link = await make('tg_personal_1', {
    channels: [
      { code: 'tg_personal_1', title: 'Первый' },
      { code: 'sms', title: 'СМС' },
    ],
  });
  const other = await make('telegram_2');
  await admin.post('/v1/channel-status', { channel: link.name, status: 'online' }, 401);
  assert.equal((await report(other, link.name, 'online')).status, 400);
  assert.equal((await report(link, link.name, 'unknown')).status, 400);
  const r = await report(link, link.name, 'online');
  assert.equal(r.status, 200);
  const state = await r.json();
  assert.match(state.status_at, /^\d{4}-\d\d-\d\d /);
  const first = async () => (await channels(admin)).find(c => c.code === link.name);
  assert.deepEqual(await first(), { code: link.name, title: 'Первый', status: 'online', status_at: state.status_at });
  assert.deepEqual((await balance(link)).channels, [await first(), { code: 'sms', title: 'СМС' }]);
  assert.ok(
    !db.prepare('SELECT channels_json FROM integration_links WHERE id=?').pluck().get(link.id).includes('не сохранять'),
  );
  db.prepare(
    "UPDATE integration_links SET channels_json=json_set(channels_json,'$[0].status_at','2000-01-01 00:00:00') WHERE id=?",
  ).run(link.id);
  assert.equal((await first()).status, 'offline');
  await report(link, link.name, 'reauth');
  await change(link, { channels: [{ code: link.name, title: 'Новый', status: 'online' }] });
  assert.equal((await first()).status, 'reauth');
  assert.match((await admin.post(path, body(link.name), 409)).error, /\/telegram\//);
  await change(link, { active: false });
  assert.equal((await report(link, link.name, 'online')).status, 403);
});

test('занять N сообщений целиком, новые сутки — в полночь по Москве, откат не расходует лимит', async () => {
  const link = await make('telegram_3', { daily_limit: 3 });
  const reserve = (n, date) => reserveMessages(db, link.id, n, new Date('2025-12-31T' + date + 'Z'));
  reserve(2, '20:59:59.999');
  assert.throws(() => reserve(2, '20:59:59.999'), /лимит/);
  reserve(3, '21:00:00');
  assert.throws(() => reserve(0, '21:00:00'), /целое/);
  assert.throws(
    db.transaction(() => {
      reserve(1, '20:59:59');
      throw Error('откат');
    }),
    /откат/,
  );
  assert.deepEqual(
    db.prepare('SELECT day,sent FROM messenger_daily WHERE integration_id=? ORDER BY day').all(link.id),
    [
      { day: '2025-12-31', sent: 2 },
      { day: '2026-01-01', sent: 3 },
    ],
  );
});

test('две отправки на одно место, без записи и вебхука сверх лимита', async () => {
  const link = await make('telegram_4', { daily_limit: 1 });
  await admin.post(path, { ...body(link.name), text: '' }, 400);
  const send = () =>
    admin.raw(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body(link.name)),
    });
  const results = await Promise.all([send(), send()]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 429]);
  assert.match((await results.find(r => r.status === 429).json()).error, /00:00 по Москве/);
  assert.equal((await balance(link)).remaining, 0);
  assert.equal((await channels(admin)).find(c => c.code === link.name).remaining, 0);
  assert.equal(db.prepare('SELECT count(*) FROM deal_communications WHERE integration_id=?').pluck().get(link.id), 1);
  assert.equal(db.prepare('SELECT sent FROM messenger_daily WHERE integration_id=?').pluck().get(link.id), 1);
  assert.equal(
    db.prepare('SELECT count(*) FROM webhook_deliveries WHERE endpoint_id=?').pluck().get(link.webhook_endpoint_id),
    1,
  );
  await change(link, { daily_limit: null });
  await admin.post(path, body(link.name), 201);
  assert.equal((await change(link, { daily_limit: 3 })).remaining, 1);
});

test('доступ к отправке и повтору, отбор «Диалогов» и чтение видимой сделки', async () => {
  const { client, user } = await addMember('Менеджер');
  const link = await make('telegram_5', { sender_ids: [owner.id], daily_limit: 2 });
  const available = async who => accountFilter(await channels(who), link.name);
  assert.equal(await available(admin), link.name);
  assert.equal(await available(client), '');
  await client.patch('/integrations/links/' + link.id, { sender_ids: [] }, 403);
  const sent = await admin.post(path, body(link.name), 201);
  db.prepare("UPDATE deal_communications SET status='failed' WHERE id=?").run(sent.id);
  const retry = '/deals/' + deal.id + '/communications/' + sent.id + '/retry';
  await client.post(path, body(link.name), 403);
  await client.post(retry, {}, 403);
  assert.equal((await balance(link)).remaining, 1);
  assert.ok((await client.get('/chats')).some(item => item.channel === link.name));
  assert.ok(
    (await client.get('/deals/' + deal.id + '/conversations')).conversations.some(item => item.channel === link.name),
  );
  await change(link, { sender_ids: [user.id] });
  assert.equal(await available(client), link.name);
  assert.equal(await available(admin), '');
  await client.post(retry, {});
  assert.equal((await balance(link)).remaining, 0);
  db.prepare("UPDATE deal_communications SET status='failed' WHERE id=?").run(sent.id);
  await client.post(retry, {}, 429);
  assert.equal(db.prepare('SELECT status FROM deal_communications WHERE id=?').pluck().get(sent.id), 'failed');
  await change(link, { sender_ids: [] });
  assert.equal(await available(admin), link.name);
});

test('проверка полей, частичная правка не сбрасывает лимит и назначения', async () => {
  const link = await make('telegram_6', { sender_ids: [owner.id], daily_limit: 4 });
  for (const daily_limit of [0, -1, 1.5, '1', true]) await change(link, { daily_limit }, 400);
  for (const sender_ids of [null, [owner.id, owner.id], [999999], ['1']]) await change(link, { sender_ids }, 400);
  const saved = await change(link, { name: 'Новый' });
  assert.deepEqual([saved.daily_limit, saved.sender_ids], [4, [owner.id]]);
});
