// Интеграции целиком: ключи API и их права, заявки с защитой от дублей, API v1, вебхуки с подписью, повторами
// и журналом, а также совместимость со старыми именами (ключи ocrm_…, настройки OPENCRM_*).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { startApi } from './api-harness.mjs';

// подпись вебхука: HMAC-SHA256 от «время.тело» секретом приёмника
const signatureOf = (secret, item) =>
  'sha256=' +
  createHmac('sha256', secret).update(`${item.headers['x-today-crm-timestamp']}.${item.body}`).digest('hex');

// вебхуки на 127.0.0.1 разрешены настройкой до запуска сервера
process.env.TODAY_CRM_ALLOW_LOCAL_WEBHOOKS = '1';
after(() => delete process.env.TODAY_CRM_ALLOW_LOCAL_WEBHOOKS);
const api = await startApi('integrations');
const { db, admin, pipeline, stages } = api;
const { processWebhookQueue: flushQueue } = await import('../server/integrations.js');

// приёмник вебхуков: первый запрос получает 503, следующие 204
const inbox = [];
let failNext = true;
const receiver = createServer(async (req, res) => {
  const parts = [];
  for await (const part of req) parts.push(part);
  const body = Buffer.concat(parts).toString();
  inbox.push({ headers: req.headers, body, data: JSON.parse(body) });
  res.writeHead(failNext ? 503 : 204).end();
  failNext = false;
});
await new Promise(ready => receiver.listen(0, '127.0.0.1', ready));
after(() => new Promise(closed => receiver.close(closed)));
const hookUrl = `http://127.0.0.1:${receiver.address().port}/hook`;

// запрос от имени администратора (или по ключу через headers); статус проверяется, ответ — JSON
async function call(path, { method = 'GET', body, status = 200, headers = {} } = {}) {
  const reply = await admin.raw(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await reply.text();
  assert.equal(reply.status, status, `${method} ${path}: ${text}`);
  return JSON.parse(text);
}
const bearer = token => ({ Authorization: `Bearer ${token}` });
const deliveries = id => call(`/integrations/webhooks/${id}/deliveries`);
// общее между шагами: вебхук, ключ заявок, заявка и ответ на неё
let hook, leadKey, lead, created;

test('вебхук: секрет показывается один раз, адрес проверяется', async () => {
  hook = await call('/integrations/webhooks', {
    method: 'POST',
    status: 201,
    body: { name: 'Приёмник', url: hookUrl, events: ['lead.created', 'deal.created', 'deal.stage_changed'] },
  });
  assert.match(hook.secret, /^[a-f0-9]{64}$/);
  assert.equal('secret' in (await call('/integrations/webhooks'))[0], false);
  const bad = { name: 'Плохой', url: 'ftp://example.com', events: ['lead.created'] };
  await call('/integrations/webhooks', { method: 'POST', status: 400, body: bad });
  // локальный адрес закрыт, пока его не разрешили по имени
  process.env.TODAY_CRM_ALLOW_LOCAL_WEBHOOKS = '0';
  const local = { name: 'Локальный', url: hook.url, events: ['lead.created'] };
  await call('/integrations/webhooks', { method: 'POST', status: 400, body: local });
  process.env.TODAY_CRM_WEBHOOK_ALLOWED_HOSTS = '127.0.0.1';
  await call(`/integrations/webhooks/${hook.id}`, { method: 'PATCH', body: { active: true } });
  delete process.env.TODAY_CRM_WEBHOOK_ALLOWED_HOSTS;
  // прежнее имя настройки тоже действует
  process.env.OPENCRM_WEBHOOK_ALLOWED_HOSTS = '127.0.0.1';
  await call(`/integrations/webhooks/${hook.id}`, { method: 'PATCH', body: { active: true } });
  delete process.env.OPENCRM_WEBHOOK_ALLOWED_HOSTS;
  process.env.TODAY_CRM_ALLOW_LOCAL_WEBHOOKS = '1';
});

test('заявка: ключ с правом, повтор с тем же Idempotency-Key — та же заявка', async () => {
  leadKey = await call('/integrations/keys', {
    method: 'POST',
    status: 201,
    body: { name: 'Сайт', scopes: ['leads:write'] },
  });
  assert.match(leadKey.token, /^tcrm_/);
  assert.equal('token' in (await call('/integrations/keys'))[0], false);
  lead = { pipeline_id: pipeline.id, title: 'Заявка с сайта', contact_name: 'Анна', email: 'anna@example.test' };
  await call('/v1/leads', { method: 'POST', status: 401, body: lead });
  const headers = { ...bearer(leadKey.token), 'Idempotency-Key': 'form-42' };
  created = await call('/v1/leads', { method: 'POST', status: 201, body: lead, headers });
  assert.strictEqual(created.status, 'pending');
  assert.equal((await call('/v1/leads', { method: 'POST', body: lead, headers })).id, created.id);
  await call('/v1/leads', { method: 'POST', status: 409, body: { ...lead, title: 'Другая' }, headers });
  const { n: leadRows } = db.prepare('SELECT COUNT(*) n FROM inbox_leads').get();
  assert.equal(leadRows, 1);
  await call('/v1/pipelines', { status: 403, headers: bearer(leadKey.token) });
});

test('доставка: сбой — повтор, подпись, номер события в теле', async () => {
  assert.equal(await flushQueue(db), 1);
  let [delivery] = await deliveries(hook.id);
  assert.deepEqual([delivery.status, delivery.response_status], ['pending', 503]);
  db.prepare('UPDATE webhook_deliveries SET next_attempt_at=0 WHERE id=?').run(delivery.id);
  assert.equal(await flushQueue(db), 1);
  [delivery] = await deliveries(hook.id);
  assert.deepEqual([delivery.status, delivery.attempts], ['delivered', 2]);
  const last = inbox[1];
  assert.equal(last.data.type, 'lead.created');
  assert.equal(last.data.data.id, created.id);
  assert.equal(last.headers['x-today-crm-event'], 'lead.created');
  assert.equal(last.headers['x-today-crm-delivery'], String(delivery.id));
  const event = db.prepare('SELECT event_id FROM webhook_deliveries WHERE id=?').get(delivery.id).event_id;
  assert.equal(last.data.id, event, 'id в теле — номер события');
  for (const item of inbox) assert.equal(item.headers['x-today-crm-signature'], signatureOf(hook.secret, item));
});

test('API v1: воронки, сделки по курсору, этап; новый секрет подписывает', async () => {
  const rotated = await call(`/integrations/webhooks/${hook.id}/rotate-secret`, { method: 'POST' });
  assert.notEqual(rotated.secret, hook.secret);
  const dealKey = await call('/integrations/keys', {
    method: 'POST',
    status: 201,
    body: { name: 'Автоматизация', scopes: ['deals:read', 'deals:write'] },
  });
  const headers = bearer(dealKey.token);
  assert.equal((await call('/v1/pipelines', { headers })).items[0].id, pipeline.id);
  const deal = await call('/deals', {
    method: 'POST',
    status: 201,
    body: { name: 'Сделка', stage_id: stages[0].id, price: 1000 },
  });
  assert.equal((await call('/v1/deals?limit=1', { headers })).items[0].id, deal.id);
  assert.equal((await call(`/v1/deals/${deal.id}`, { headers })).stage_id, stages[0].id);
  const move = { stage_id: stages[1].id };
  await call(`/v1/deals/${deal.id}/stage`, { method: 'PATCH', status: 401, body: move });
  await call(`/v1/deals/${deal.id}/stage`, { method: 'PATCH', body: move, headers });
  assert.equal((await call(`/v1/deals/${deal.id}`, { headers })).stage_id, stages[1].id);
  assert.strictEqual(await flushQueue(db), 2);
  const types = (await deliveries(hook.id)).map(item => item.event_type);
  assert.ok(types.includes('deal.created') && types.includes('deal.stage_changed'));
  for (const item of inbox.slice(2))
    assert.equal(item.headers['x-today-crm-signature'], signatureOf(rotated.secret, item));
});

test('проверка адреса и «Повторить» у неуспешной доставки', async () => {
  const ping = await call(`/integrations/webhooks/${hook.id}/test`, { method: 'POST', status: 202 });
  assert.equal(await flushQueue(db), 1);
  assert.equal(inbox[inbox.length - 1].data.type, 'test.ping');
  db.prepare("UPDATE webhook_deliveries SET status='failed' WHERE id=?").run(ping.delivery_id);
  await call(`/integrations/webhooks/${hook.id}/deliveries/${ping.delivery_id}/retry`, { method: 'POST' });
  assert.equal(await flushQueue(db), 1);
  const status = db.prepare('SELECT status FROM webhook_deliveries WHERE id=?').get(ping.delivery_id).status;
  assert.equal(status, 'delivered');
});

test('ключ, выданный до переименования (ocrm_…), действует', async () => {
  const legacy = 'ocrm_' + 'a'.repeat(43);
  const hash = createHash('sha256').update(legacy).digest('hex');
  db.prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json) VALUES (?,?,?,?)').run(
    'MCP',
    hash,
    legacy.slice(0, 13),
    JSON.stringify(['deals:read']),
  );
  assert.equal((await call('/v1/pipelines', { headers: bearer(legacy) })).items[0].id, pipeline.id);
});

test('отозванный ключ не действует; сотруднику настройки интеграций закрыты', async () => {
  await call(`/integrations/keys/${leadKey.id}`, { method: 'DELETE' });
  await call('/v1/leads', { method: 'POST', status: 401, body: lead, headers: bearer(leadKey.token) });
  const member = await api.addMember('Сотрудник', { role: 'member' });
  assert.ok(Number.isInteger(member.user.id));
  await member.client.get('/integrations/keys', 403);
  await member.client.get('/integrations/webhooks', 403);
});

// --- подключения звонков и переписки ---

const linkBody = (extra = {}) => ({
  name: 'Телефония, отдел продаж',
  kind: 'telephony',
  url: hookUrl,
  pipeline_id: pipeline.id,
  missed_task: true,
  ...extra,
});
const messagingBody = (extra = {}) =>
  linkBody({
    name: 'Мессенджеры',
    kind: 'messaging',
    channels: [
      { code: 'whatsapp', title: 'WhatsApp' },
      { code: 'telegram', title: 'Telegram' },
    ],
    ...extra,
  });
const keyRow = id => db.prepare('SELECT user_id,scopes_json,revoked_at,token_hash FROM api_keys WHERE id=?').get(id);
const linkRow = id => db.prepare('SELECT * FROM integration_links WHERE id=?').get(id);
const sha = value => createHash('sha256').update(value).digest('hex');

test('создание подключения выпускает ключ comms:write и вебхук, ключ показан один раз', async () => {
  const made = await call('/integrations/links', { method: 'POST', status: 201, body: linkBody() });
  assert.match(made.token, /^tcrm_[A-Za-z0-9_-]{43}$/);
  assert.match(made.secret, /^[a-f0-9]{64}$/);
  assert.equal(made.kind, 'telephony');
  assert.deepEqual(made.channels, []);
  const row = linkRow(made.id);
  assert.equal(row.pipeline_id, pipeline.id);
  assert.equal(row.missed_task, 1);
  assert.equal(row.active, 1);
  // ключ — общий, только comms:write, в базе только отпечаток
  const key = keyRow(row.api_key_id);
  assert.equal(key.user_id, null);
  assert.deepEqual(JSON.parse(key.scopes_json), ['comms:write']);
  assert.equal(key.token_hash, sha(made.token));
  // вебхук подключения — на свой адрес, событие телефонии
  const hookRow = db
    .prepare('SELECT url,events_json,secret FROM webhook_endpoints WHERE id=?')
    .get(row.webhook_endpoint_id);
  assert.equal(hookRow.url, hookUrl);
  assert.deepEqual(JSON.parse(hookRow.events_json), ['call.requested']);
  assert.equal(hookRow.secret, made.secret);
  // список показывает подключение без ключа и секрета
  const listed = (await call('/integrations/links')).find(link => link.id === made.id);
  assert.equal(listed.name, 'Телефония, отдел продаж');
  assert.equal(listed.url, hookUrl);
  assert.equal(listed.key_prefix, made.token.slice(0, 13));
  for (const hidden of ['token', 'secret', 'token_hash']) assert.equal(hidden in listed, false, hidden);
  // ключ работает: мостик подключения узнаётся по нему
  const answer = await call('/v1/calls', {
    method: 'POST',
    status: 201,
    headers: bearer(made.token),
    body: { external_id: 'call-1', direction: 'incoming', status: 'missed', from: '+7 916 000-11-22' },
  });
  assert.ok(answer.inbox_lead_id || answer.deal_id);

  // переписка: каналы обязательны, событие — message.send
  const chat = await call('/integrations/links', { method: 'POST', status: 201, body: messagingBody() });
  const chatHook = db
    .prepare('SELECT events_json FROM webhook_endpoints WHERE id=?')
    .get(linkRow(chat.id).webhook_endpoint_id);
  assert.deepEqual(JSON.parse(chatHook.events_json), ['message.send']);
  assert.deepEqual(chat.channels, messagingBody().channels);

  // проверка полей
  const refused = async body => call('/integrations/links', { method: 'POST', status: 400, body });
  const keysBefore = db.prepare('SELECT COUNT(*) FROM api_keys').pluck().get();
  const hooksBefore = db.prepare('SELECT COUNT(*) FROM webhook_endpoints').pluck().get();
  await refused(linkBody({ name: '' }));
  await refused(linkBody({ name: 'x'.repeat(121) }));
  await refused(linkBody({ kind: 'email' }));
  await refused(linkBody({ channels: [{ code: 'sms', title: 'SMS' }] }));
  await refused(messagingBody({ channels: [] }));
  await refused(messagingBody({ channels: [{ code: 'Whats App', title: 'WhatsApp' }] }));
  await refused(messagingBody({ channels: [{ code: 'sms', title: '' }] }));
  await refused(messagingBody({ channels: [{ code: 'sms', title: 'x'.repeat(41) }] }));
  await refused(
    messagingBody({
      channels: [
        { code: 'sms', title: 'SMS' },
        { code: 'sms', title: 'Ещё SMS' },
      ],
    }),
  );
  await refused(
    messagingBody({ channels: Array.from({ length: 11 }, (_, i) => ({ code: `c${i}`, title: `Канал ${i}` })) }),
  );
  await refused(linkBody({ url: 'ftp://example.com/hook' }));
  await refused(linkBody({ pipeline_id: 999999 }));
  const archived = (await admin.post('/pipelines', { name: 'Архивная для подключения' }, 201)).id;
  await admin.patch(`/pipelines/${archived}`, { archived: true });
  await refused(linkBody({ pipeline_id: archived }));
  await refused(linkBody({ missed_task: 'да' }));
  // отказ ничего не оставляет
  assert.equal(db.prepare('SELECT COUNT(*) FROM api_keys').pluck().get(), keysBefore);
  assert.equal(db.prepare('SELECT COUNT(*) FROM webhook_endpoints').pluck().get(), hooksBefore);
});

test('подключение: правка, новый ключ, удаление; ключ подключения — у одного подключения', async () => {
  const made = await call('/integrations/links', { method: 'POST', status: 201, body: messagingBody() });
  const otherUrl = hookUrl.replace('/hook', '/other');
  const changed = await call(`/integrations/links/${made.id}`, {
    method: 'PATCH',
    body: { name: 'Чаты', url: otherUrl, channels: [{ code: 'sms', title: 'SMS' }], missed_task: false },
  });
  assert.equal(changed.name, 'Чаты');
  assert.deepEqual(changed.channels, [{ code: 'sms', title: 'SMS' }]);
  const row = linkRow(made.id);
  assert.equal(row.missed_task, 0);
  assert.equal(
    db.prepare('SELECT url FROM webhook_endpoints WHERE id=?').pluck().get(row.webhook_endpoint_id),
    otherUrl,
  );
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', status: 400, body: { channels: [] } });
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', status: 400, body: { kind: 'telephony' } });
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', status: 400, body: { active: 'нет' } });
  await call('/integrations/links/999999', { method: 'PATCH', status: 404, body: { name: 'Нет' } });

  // новый ключ: прежний отозван, новый показан один раз
  const rotated = await call(`/integrations/links/${made.id}/rotate-key`, { method: 'POST' });
  assert.match(rotated.token, /^tcrm_/);
  assert.notEqual(rotated.token, made.token);
  assert.ok(keyRow(row.api_key_id).revoked_at, 'прежний ключ отозван');
  const fresh = linkRow(made.id).api_key_id;
  assert.notEqual(fresh, row.api_key_id);
  assert.deepEqual(JSON.parse(keyRow(fresh).scopes_json), ['comms:write']);
  assert.equal(keyRow(fresh).token_hash, sha(rotated.token));

  // один ключ — одно подключение: второй строки с тем же ключом база не примет
  assert.throws(
    () => db.prepare("INSERT INTO integration_links (name,kind,api_key_id) VALUES ('Копия','messaging',?)").run(fresh),
    /UNIQUE/,
  );

  // удаление: подключение, его вебхук и ключ уходят вместе
  const endpoint = linkRow(made.id).webhook_endpoint_id;
  await call(`/integrations/links/${made.id}`, { method: 'DELETE' });
  assert.equal(linkRow(made.id), undefined);
  assert.equal(db.prepare('SELECT id FROM webhook_endpoints WHERE id=?').get(endpoint), undefined);
  assert.ok(keyRow(fresh).revoked_at, 'ключ подключения отозван');
  await call(`/integrations/links/${made.id}`, { method: 'DELETE', status: 404 });
});

test('выключение подключения убирает comms из /api/me', async () => {
  // подключения прошлых тестов не мешают: выключаем все
  db.prepare('UPDATE integration_links SET active=0').run();
  assert.deepEqual((await call('/me')).comms, { call: false, channels: [], mail: [] });
  const phone = await call('/integrations/links', { method: 'POST', status: 201, body: linkBody() });
  const chat = await call('/integrations/links', { method: 'POST', status: 201, body: messagingBody() });
  // второе подключение с тем же каналом: канал один раз
  const more = await call('/integrations/links', {
    method: 'POST',
    status: 201,
    body: messagingBody({
      name: 'Ещё чаты',
      channels: [
        { code: 'telegram', title: 'Telegram' },
        { code: 'sms', title: 'SMS' },
      ],
    }),
  });
  assert.deepEqual((await call('/me')).comms, {
    call: true,
    channels: [
      { code: 'whatsapp', title: 'WhatsApp' },
      { code: 'telegram', title: 'Telegram' },
      { code: 'sms', title: 'SMS' },
    ],
    mail: [],
  });
  await call(`/integrations/links/${phone.id}`, { method: 'PATCH', body: { active: false } });
  await call(`/integrations/links/${more.id}`, { method: 'PATCH', body: { active: false } });
  assert.deepEqual((await call('/me')).comms, {
    call: false,
    channels: [
      { code: 'whatsapp', title: 'WhatsApp' },
      { code: 'telegram', title: 'Telegram' },
    ],
    mail: [],
  });
  // выключенный вебхук подключения (база правлена руками) — кнопки тоже нет: действие ответило бы 409
  const setHook = active =>
    db.prepare('UPDATE webhook_endpoints SET active=? WHERE id=?').run(active, linkRow(chat.id).webhook_endpoint_id);
  setHook(0);
  assert.deepEqual((await call('/me')).comms, { call: false, channels: [], mail: [] });
  setHook(1);
  await call(`/integrations/links/${phone.id}`, { method: 'PATCH', body: { active: true } });
  // сотрудник без права менять сделки кнопок не получает
  const role = await admin.post('/roles', { name: 'Только смотрит', rights: [] }, 201);
  const credentials = { email: 'reader-comms@example.test', password: 'reader-passphrase-1' };
  await admin.post('/users', { name: 'Читатель', ...credentials, role_id: role.id }, 201);
  const reader = api.newClient();
  await reader.logIn(credentials);
  assert.deepEqual((await reader.get('/me')).comms, { call: false, channels: [], mail: [] });
  assert.equal((await call('/me')).comms.call, true);
});

test('по ключу подключения не правятся (403)', async () => {
  const made = await call('/integrations/links', { method: 'POST', status: 201, body: linkBody() });
  // личный ключ администратора: настройки интеграций по нему только читаются
  const personal = await call('/me/keys', { method: 'POST', status: 201, body: { kind: 'personal', name: 'Скрипт' } });
  const key = bearer(personal.token);
  const before = JSON.stringify(db.prepare('SELECT * FROM integration_links ORDER BY id').all());
  await call('/integrations/links', { method: 'POST', status: 403, headers: key, body: linkBody() });
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', status: 403, headers: key, body: { active: false } });
  await call(`/integrations/links/${made.id}/rotate-key`, { method: 'POST', status: 403, headers: key });
  await call(`/integrations/links/${made.id}`, { method: 'DELETE', status: 403, headers: key });
  // ключ самого подключения в настройки не входит
  await call(`/integrations/links/${made.id}`, {
    method: 'PATCH',
    status: 401,
    headers: bearer(made.token),
    body: { active: false },
  });
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM integration_links ORDER BY id').all()), before);
  // сотруднику без права «Интеграции» раздел закрыт
  const member = await api.addMember('Сотрудник подключений', { role: 'member' });
  await member.client.get('/integrations/links', 403);
});

// --- fix round 1: ключ и вебхук подключения правятся только в «Звонках и переписке» ---

test('ключ и вебхук подключения — только из «Звонков и переписки» (409), в списках — имя подключения', async () => {
  const made = await call('/integrations/links', { method: 'POST', status: 201, body: linkBody({ name: 'Манго' }) });
  const { api_key_id: keyId, webhook_endpoint_id: hookId } = linkRow(made.id);
  const keys = await call('/integrations/keys');
  assert.equal(keys.find(key => key.id === keyId).link_name, 'Манго');
  // имя подключения — ровно у ключей, которые держат подключения
  const linkOf = (column, id) =>
    db.prepare(`SELECT name FROM integration_links WHERE ${column}=?`).pluck().get(id) ?? null;
  for (const key of keys) assert.equal(key.link_name, linkOf('api_key_id', key.id), `ключ ${key.id}`);
  const hooks = await call('/integrations/webhooks');
  assert.equal(hooks.find(item => item.id === hookId).link_name, 'Манго');
  for (const item of hooks) assert.equal(item.link_name, linkOf('webhook_endpoint_id', item.id), `вебхук ${item.id}`);
  // отзыв, удаление и правка в общих списках закрыты
  const refused = await call(`/integrations/keys/${keyId}`, { method: 'DELETE', status: 409 });
  assert.match(refused.error, /Звонки и переписка/);
  assert.match(
    (await call(`/integrations/webhooks/${hookId}`, { method: 'DELETE', status: 409 })).error,
    /Звонки и переписка/,
  );
  await call(`/integrations/webhooks/${hookId}`, { method: 'PATCH', status: 409, body: { active: false } });
  assert.equal(keyRow(keyId).revoked_at, null);
  assert.equal(db.prepare('SELECT active FROM webhook_endpoints WHERE id=?').pluck().get(hookId), 1);
  // смена секрета из формы подключения идёт прежним маршрутом
  assert.match(
    (await call(`/integrations/webhooks/${hookId}/rotate-secret`, { method: 'POST' })).secret,
    /^[a-f0-9]{64}$/,
  );
  // после удаления подключения ключ — обычный отозванный
  await call(`/integrations/links/${made.id}`, { method: 'DELETE' });
  assert.equal((await call('/integrations/keys')).find(key => key.id === keyId).link_name, null);
});

// финальная проверка, M1: подключение со звонками и сообщениями не удаляется — удаление переписало бы каждую его
// строку в основном потоке (integration_id ... ON DELETE SET NULL), а разговоры пропали бы из окна чата. Ответ
// предлагает выключить; без переписки удаление проходит. Проверка и ссылка ключа — по индексу idx_deal_communications_link
test('подключение со звонками и сообщениями не удаляется: 409 с предложением выключить', async () => {
  const made = await call('/integrations/links', { method: 'POST', status: 201, body: linkBody() });
  const dealId = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id) VALUES (?,?)')
      .run('Сделка подключения', stages.find(stage => stage.kind === 'active').id).lastInsertRowid,
  );
  const comm = Number(
    db
      .prepare(
        "INSERT INTO deal_communications (deal_id,kind,direction,body,source,integration_id) VALUES (?,'call','incoming','','integration',?)",
      )
      .run(dealId, made.id).lastInsertRowid,
  );
  const refused = await call(`/integrations/links/${made.id}`, { method: 'DELETE', status: 409 });
  assert.match(refused.error, /Выключите/);
  assert.ok(linkRow(made.id), 'подключение на месте');
  assert.equal(db.prepare('SELECT integration_id FROM deal_communications WHERE id=?').pluck().get(comm), made.id);
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT 1 FROM deal_communications WHERE integration_id=? LIMIT 1')
    .all(made.id)
    .map(row => row.detail);
  assert.ok(
    plan.some(line => /USING (COVERING )?INDEX idx_deal_communications_link/.test(line)),
    plan.join(' | '),
  );
  // выключить можно
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', body: { active: false } });
  assert.equal(linkRow(made.id).active, 0);
  // без переписки — удаляется
  db.prepare('DELETE FROM deal_communications WHERE id=?').run(comm);
  await call(`/integrations/links/${made.id}`, { method: 'DELETE' });
  assert.equal(linkRow(made.id), undefined);
});

test('ключ comms:write выпускается только с подключением', async () => {
  const before = db.prepare('SELECT COUNT(*) FROM api_keys').pluck().get();
  await call('/integrations/keys', { method: 'POST', status: 400, body: { name: 'Мостик', scopes: ['comms:write'] } });
  await call('/integrations/keys', {
    method: 'POST',
    status: 400,
    body: { name: 'Мостик', scopes: ['leads:write', 'comms:write'] },
  });
  assert.equal(db.prepare('SELECT COUNT(*) FROM api_keys').pluck().get(), before);
});

test('выключение и включение подключения меняет и его вебхук', async () => {
  const made = await call('/integrations/links', { method: 'POST', status: 201, body: linkBody() });
  const hookActive = () =>
    db.prepare('SELECT active FROM webhook_endpoints WHERE id=?').pluck().get(linkRow(made.id).webhook_endpoint_id);
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', body: { active: false } });
  assert.equal(hookActive(), 0);
  assert.equal(linkRow(made.id).active, 0);
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', body: { active: true } });
  assert.equal(hookActive(), 1);
  assert.equal(linkRow(made.id).active, 1);
  // правка без active вебхук не трогает
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', body: { name: 'Без active' } });
  assert.equal(hookActive(), 1);
  await call(`/integrations/links/${made.id}`, { method: 'DELETE' });
});

test('вебхук подключения пропал: без адреса — 400, с адресом — новый вебхук в пределах 20', async () => {
  const made = await call('/integrations/links', { method: 'POST', status: 201, body: linkBody() });
  // вебхук удалён мимо экрана (до запрета или руками в базе): ссылка обнулилась
  db.prepare('DELETE FROM webhook_endpoints WHERE id=?').run(linkRow(made.id).webhook_endpoint_id);
  assert.equal(linkRow(made.id).webhook_endpoint_id, null);
  const hooks = () => db.prepare('SELECT COUNT(*) FROM webhook_endpoints').pluck().get();
  const before = hooks();
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', status: 400, body: { name: 'Без адреса' } });
  assert.equal(hooks(), before, 'вебхук с пустым адресом не заведён');
  assert.equal(db.prepare("SELECT COUNT(*) FROM webhook_endpoints WHERE url=''").pluck().get(), 0);
  // предел вебхуков действует и здесь
  const fill = db.prepare(
    "INSERT INTO webhook_endpoints (name,url,secret,events_json) VALUES ('Заполнитель',?,'s','[\"lead.created\"]')",
  );
  const fillers = [];
  while (hooks() < 20) fillers.push(fill.run(hookUrl).lastInsertRowid);
  await call(`/integrations/links/${made.id}`, { method: 'PATCH', status: 400, body: { url: hookUrl } });
  assert.equal(linkRow(made.id).webhook_endpoint_id, null);
  db.prepare('DELETE FROM webhook_endpoints WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(fillers));
  const fixed = await call(`/integrations/links/${made.id}`, { method: 'PATCH', body: { url: hookUrl } });
  assert.match(fixed.secret, /^[a-f0-9]{64}$/);
  const hook = db
    .prepare('SELECT url,events_json,active FROM webhook_endpoints WHERE id=?')
    .get(linkRow(made.id).webhook_endpoint_id);
  assert.deepEqual(
    { ...hook, events_json: JSON.parse(hook.events_json) },
    { url: hookUrl, events_json: ['call.requested'], active: 1 },
  );
  await call(`/integrations/links/${made.id}`, { method: 'DELETE' });
});

// финальная проверка, M6: в форме общего вебхука нет событий мостика — call.requested и message.send уходят только
// вебхуку своего подключения, общий адрес их не получил бы никогда
test('форма общего вебхука: только общие события, события мостика — у подключения', async () => {
  const { GENERAL_EVENTS, LINK_EVENTS } = await import('../src/webhook-events.js');
  const { WEBHOOK_EVENTS } = await import('../server/integrations/admin-routes.js');
  assert.deepEqual(LINK_EVENTS, ['call.requested', 'message.send']);
  assert.ok(!GENERAL_EVENTS.some(type => LINK_EVENTS.includes(type)));
  assert.deepEqual([...GENERAL_EVENTS, ...LINK_EVENTS].sort(), [...WEBHOOK_EVENTS].sort());
  const { readFileSync } = await import('node:fs');
  const form = readFileSync(new URL('../src/IntegrationSettings.jsx', import.meta.url), 'utf8');
  assert.match(form, /GENERAL_EVENTS\.map\(/, 'флажки событий — из общих');
  assert.doesNotMatch(form, /Object\.(entries|keys)\(eventLabels\)/, 'флажки не из всех событий');
});
