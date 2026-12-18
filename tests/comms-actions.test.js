// Действия из CRM: «Позвонить» — POST /api/deals/:id/call, «Написать» —
// POST /api/deals/:id/messages. CRM сразу (вне такта очереди) шлёт мостику подключения подписанный вебхук
// call.requested или message.send; сбой доставки уходит в обычные повторы. Файлы сообщения — вложения сделки, мостику
// они уходят короткими подписанными ссылками GET /api/public/comms-files/:id. В демо оба действия выключены.
// Приёмник вебхуков — createServer из node:http, как в tests/webhook-worker.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { startApi, uniq } from './api-harness.mjs';
import { keyPrefix, newKeyToken, sha256 } from '../server/integrations/api-keys.js';

// приёмник слушает 127.0.0.1; доставка вебхуков в тестах — только с включённым обработчиком очереди
process.env.TODAY_CRM_WEBHOOK_ALLOWED_HOSTS = '127.0.0.1';
process.env.TODAY_CRM_WEBHOOK_WORKER = '1';
// без такта очереди раз в 5 с: событие может дойти только немедленной доставкой
process.env.TODAY_CRM_WEBHOOK_TICK = '0';

const api = await startApi('comms-actions');
const { db, admin, owner, stages, uploadFile } = api;
const activeStage = stages.find(stage => stage.kind === 'active');
const { oldToRights, roleForRights } = await import('../server/access/migrate.js');
const { deliverNow, processWebhookQueue } = await import('../server/integrations/webhook-queue.js');
const { CALL_REQUEST_TTL_SEC } = await import('../server/comms/actions.js');

// --- приёмник вебхуков ---
const received = []; // { path, body, headers, at }
const answers = new Map(); // путь → код ответа приёмника (по умолчанию 204)
const receiver = createServer(async (req, res) => {
  const parts = [];
  for await (const part of req) parts.push(part);
  received.push({ path: req.url, body: Buffer.concat(parts).toString(), headers: req.headers, at: Date.now() });
  res.writeHead(answers.get(req.url) ?? 204).end();
});
const port = await new Promise(ready => receiver.listen(0, '127.0.0.1', () => ready(receiver.address().port)));
after(async () => {
  receiver.closeAllConnections();
  await new Promise(closed => receiver.close(closed));
});

const sleep = ms => new Promise(wake => setTimeout(wake, ms));
async function waitFor(check, ms = 3000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(10)) if (await check()) return true;
  return false;
}
const at = path => received.filter(item => item.path === path);

// --- данные ---
let hookSeq = 0;
// адрес вебхука на приёмнике со своим путём
async function newHook(events) {
  const path = `/hook-${++hookSeq}`;
  const hook = await admin.post(
    '/integrations/webhooks',
    { name: uniq('Мостик'), url: `http://127.0.0.1:${port}${path}`, events },
    201,
  );
  return { ...hook, path };
}
// единственное активное подключение вида kind: прежние выключаются, чтобы тесты не мешали друг другу
async function onlyLink({ kind = 'telephony', channels = [], events } = {}) {
  db.prepare('UPDATE integration_links SET active=0').run();
  // адресов вебхуков не больше 20: адреса прежних подключений больше не нужны
  db.prepare(
    'DELETE FROM webhook_endpoints WHERE id IN (SELECT webhook_endpoint_id FROM integration_links WHERE active=0)',
  ).run();
  const hook = await newHook(events ?? [kind === 'telephony' ? 'call.requested' : 'message.send']);
  const id = Number(
    db
      .prepare('INSERT INTO integration_links (name,kind,channels_json,webhook_endpoint_id) VALUES (?,?,?,?)')
      .run(uniq('Подключение'), kind, JSON.stringify(channels), hook.id).lastInsertRowid,
  );
  return { id, hook };
}

let phoneSeq = 1000;
const newPhone = () => `+7 916 777-${phoneSeq++}`;
const digits = phone => '+' + phone.replace(/\D/g, '');
// контакт с телефоном и открытая сделка с ним
function contactWithDeal(phone = newPhone(), ownerId = owner.id) {
  const contactId = Number(
    db.prepare('INSERT INTO contacts (name,phone) VALUES (?,?)').run(uniq('Контакт'), phone).lastInsertRowid,
  );
  const dealId = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,contact_id,owner_id) VALUES (?,?,?,?)')
      .run(uniq('Сделка'), activeStage.id, contactId, ownerId).lastInsertRowid,
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dealId, contactId);
  return { phone, contactId, dealId };
}
const commsOf = dealId => db.prepare('SELECT * FROM deal_communications WHERE deal_id=? ORDER BY id').all(dealId);

const MEMBER_RIGHTS = oldToRights({
  role: 'member',
  deal_access: 'all',
  task_access: 'all',
  contact_access: 'all',
  company_access: 'all',
  permissions_json: '{}',
}).rights;
// сотрудник с правами участника без drop и видимостью scope; клиент уже вошёл
async function member(name, { drop = [], scope = 'all' } = {}) {
  const roleId = roleForRights(
    db,
    MEMBER_RIGHTS.filter(code => !drop.includes(code)),
    scope,
  );
  const credentials = { email: `${uniq('m').replace(/\s/g, '')}@example.test`, password: 'member-passphrase-1' };
  const user = await admin.post('/users', { name, ...credentials, role_id: roleId }, 201);
  const client = api.newClient();
  await client.logIn(credentials);
  return { user, client };
}

// запрос с JSON-телом: { status, data }
async function post(client, path, body) {
  const reply = await client.raw(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await reply.text();
  return { status: reply.status, data: text ? JSON.parse(text) : null };
}
const signedBy = (secret, headers, body) =>
  'sha256=' + createHmac('sha256', secret).update(`${headers['x-today-crm-timestamp']}.${body}`).digest('hex');

const noEdit = await member('Без правки сделок', { drop: ['deals.edit'] });
const noDetails = await member('Без контактов', { drop: ['see.contact_details'] });
const ownOnly = await member('Только свои', { scope: 'own' });
const noFiles = await member('Без файлов', { drop: ['see.files'] });
const noNotes = await member('Без истории', { drop: ['see.notes'] });

// --- «Позвонить» ---

test('«Позвонить» шлёт call.requested с подписью в течение 1 с', async () => {
  const { hook } = await onlyLink();
  // второй адрес подписан на то же событие, но к подключению не относится: ему вебхук не уходит
  const stranger = await newHook(['call.requested']);
  const { phone, contactId, dealId } = contactWithDeal();
  const started = Date.now();
  const { status, data } = await post(admin, `/deals/${dealId}/call`, {});
  assert.equal(status, 202, JSON.stringify(data));
  assert.match(data.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(await waitFor(() => at(hook.path).length > 0, 1000), 'вебхук не пришёл за 1 с');
  const [delivery] = at(hook.path);
  assert.ok(delivery.at - started < 1000);
  const event = JSON.parse(delivery.body);
  assert.equal(event.type, 'call.requested');
  assert.equal(delivery.headers['x-today-crm-event'], 'call.requested');
  assert.equal(delivery.headers['x-today-crm-signature'], signedBy(hook.secret, delivery.headers, delivery.body));
  const { requested_at: requestedAt, expires_at: expiresAt, ...rest } = event.data;
  assert.deepEqual(rest, {
    request_id: data.request_id,
    manager: { id: owner.id, email: 'owner@example.test', name: 'Owner' },
    to: digits(phone),
    deal_id: dealId,
    contact_id: contactId,
  });
  // время нажатия и срок запроса (финальная проверка, I3): ISO 8601 в UTC, срок — через CALL_REQUEST_TTL_SEC
  assert.match(requestedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(Math.abs(Date.parse(requestedAt) - started) < 2000);
  assert.equal(Date.parse(expiresAt) - Date.parse(requestedAt), CALL_REQUEST_TTL_SEC * 1000);
  // звонок придёт от мостика позже (POST /api/v1/calls): в ленте ничего не пишется
  assert.equal(commsOf(dealId).length, 0);
  await sleep(100);
  assert.equal(at(stranger.path).length, 0, 'чужому адресу событие подключения не уходит');
  assert.equal(at(hook.path).length, 1, 'доставка одна');
});

test('«Позвонить»: номер и контакт — только из сделки', async () => {
  const { hook } = await onlyLink();
  const { dealId } = contactWithDeal();
  const other = contactWithDeal();
  // номер другой сделки и чужой контакт — 400
  assert.equal((await post(admin, `/deals/${dealId}/call`, { to: other.phone })).status, 400);
  assert.equal((await post(admin, `/deals/${dealId}/call`, { contact_id: other.contactId })).status, 400);
  assert.equal((await post(admin, `/deals/${dealId}/call`, { to: '+7 999 000-00-00' })).status, 400);
  // второй контакт сделки и его рабочий номер — можно
  const second = Number(
    db
      .prepare('INSERT INTO contacts (name,phone,work_phone) VALUES (?,?,?)')
      .run(uniq('Второй'), '', '+7 495 123-45-67').lastInsertRowid,
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dealId, second);
  const byContact = await post(admin, `/deals/${dealId}/call`, { contact_id: second });
  assert.equal(byContact.status, 202, JSON.stringify(byContact.data));
  // набранный номер приводится к тому же виду +цифры, что номер по умолчанию
  const byNumber = await post(admin, `/deals/${dealId}/call`, { to: '8 (495) 123-45-67' });
  assert.equal(byNumber.status, 202, JSON.stringify(byNumber.data));
  // контакт и номер вместе: номер должен быть этого контакта
  const mainPhone = db
    .prepare('SELECT phone FROM contacts c JOIN deals d ON d.contact_id=c.id WHERE d.id=?')
    .pluck()
    .get(dealId);
  const disagree = await post(admin, `/deals/${dealId}/call`, { contact_id: second, to: mainPhone });
  assert.equal(disagree.status, 400, JSON.stringify(disagree.data));
  const agree = await post(admin, `/deals/${dealId}/call`, { contact_id: second, to: '+7 495 123-45-67' });
  assert.equal(agree.status, 202, JSON.stringify(agree.data));
  assert.ok(await waitFor(() => at(hook.path).length === 3));
  const events = at(hook.path).map(item => JSON.parse(item.body).data);
  assert.deepEqual(
    events.map(data => [data.to, data.contact_id]),
    [
      ['+74951234567', second],
      ['+74951234567', second],
      ['+74951234567', second],
    ],
  );
  // сделка без телефона у контактов
  const bare = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)')
      .run(uniq('Без контакта'), activeStage.id, owner.id).lastInsertRowid,
  );
  const empty = await post(admin, `/deals/${bare}/call`, {});
  assert.equal(empty.status, 400);
  assert.match(empty.data.error, /телефон/i);
});

// --- «Написать» ---

test('«Написать» создаёт запись pending и шлёт message.send', async () => {
  const { id: linkId, hook } = await onlyLink({ kind: 'messaging', channels: ['whatsapp', { code: 'telegram' }] });
  const { phone, contactId, dealId } = contactWithDeal();
  const upload = await uploadFile(admin, 'deal', dealId, 'Счёт №1.pdf', 'application/pdf', '%PDF-1.4 счёт');
  assert.equal(upload.status, 201);
  const file = await upload.json();
  const started = Date.now();
  const { status, data } = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'whatsapp',
    to: phone,
    text: '  Добрый день! Счёт во вложении  ',
    attachment_ids: [file.id],
  });
  assert.equal(status, 201, JSON.stringify(data));
  // ответ — строка ленты в том же виде, что в карточке сделки
  const card = await admin.get(`/deals/${dealId}`);
  assert.deepEqual(
    card.communications.find(row => row.id === data.id),
    data,
  );
  assert.equal(data.kind, 'message');
  assert.equal(data.direction, 'outgoing');
  assert.equal(data.status, 'pending');
  assert.equal(data.source, 'integration');
  assert.equal(data.integration_id, linkId);
  assert.equal(data.channel, 'whatsapp');
  assert.equal(data.peer, digits(phone));
  assert.equal(data.contact_id, contactId);
  assert.equal(data.user_id, owner.id);
  assert.equal(data.author, 'Owner');
  assert.equal(data.body, 'Добрый день! Счёт во вложении');
  assert.equal(data.seen_at, data.created_at);
  assert.equal(data.has_recording, false);
  assert.deepEqual(data.external_files, []);
  assert.deepEqual(
    data.attachments.map(item => item.id),
    [file.id],
  );

  assert.ok(await waitFor(() => at(hook.path).length > 0, 1000), 'вебхук не пришёл за 1 с');
  const [delivery] = at(hook.path);
  assert.ok(delivery.at - started < 1000);
  assert.equal(delivery.headers['x-today-crm-signature'], signedBy(hook.secret, delivery.headers, delivery.body));
  const event = JSON.parse(delivery.body);
  assert.equal(event.type, 'message.send');
  const { attachments, ...rest } = event.data;
  assert.deepEqual(rest, {
    id: data.id,
    channel: 'whatsapp',
    to: digits(phone),
    text: 'Добрый день! Счёт во вложении',
    manager: { id: owner.id, email: 'owner@example.test', name: 'Owner' },
    deal_id: dealId,
    reply_to: null,
  });
  assert.equal(attachments.length, 1);
  assert.deepEqual(
    { ...attachments[0], url: undefined },
    { name: 'Счёт №1.pdf', mime: 'application/pdf', size: file.byte_size, url: undefined },
  );

  // ссылка на файл: без входа, ровно этот файл, без кэша, только скачивание
  const link = new URL(attachments[0].url);
  assert.equal(link.pathname, `/api/public/comms-files/${file.id}`);
  const reply = await fetch(link);
  assert.equal(reply.status, 200);
  assert.equal(Buffer.from(await reply.arrayBuffer()).toString(), '%PDF-1.4 счёт');
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
  assert.match(reply.headers.get('content-disposition'), /^attachment; .*filename\*=UTF-8''%D0%A1%D1%87%D1%91%D1%82/);
});

test('ссылка на файл сообщения: подпись, срок и само сообщение проверяются, иначе 404', async () => {
  await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  const upload = await uploadFile(admin, 'deal', dealId, 'a.txt', 'text/plain', 'файл А');
  const fileA = await upload.json();
  const fileB = await (await uploadFile(admin, 'deal', dealId, 'b.txt', 'text/plain', 'файл Б')).json();
  const { data } = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'whatsapp',
    to: phone,
    text: 'файл',
    attachment_ids: [fileA.id],
  });
  const event = await waitFor(() => received.some(item => JSON.parse(item.body).data?.id === data.id));
  assert.ok(event);
  const url = new URL(
    JSON.parse(received.find(item => JSON.parse(item.body).data?.id === data.id).body).data.attachments[0].url,
  );
  const open = path => fetch(new URL(path, url));
  assert.equal((await open(url.pathname + url.search)).status, 200);
  // с ключом открытый маршрут не отвечает
  assert.equal((await fetch(url, { headers: { Authorization: 'Bearer tcrm_x' } })).status, 401);
  const query = Object.fromEntries(url.searchParams);
  const secret = db.prepare("SELECT value FROM app_settings WHERE key='comms_file_secret'").pluck().get();
  assert.match(secret, /^[0-9a-f]{64}$/);
  const sign = (m, id, exp) => createHmac('sha256', secret).update(`${m}.${id}.${exp}`).digest('hex');
  const link = (id, { m = query.m, exp = query.exp, sig } = {}) =>
    `/api/public/comms-files/${id}?m=${m}&exp=${exp}&sig=${sig ?? sign(m, id, exp)}`;
  const now = Math.floor(Date.now() / 1000);
  // испорченная подпись, другой файл по той же подписи, без подписи
  assert.equal(
    (await open(link(fileA.id, { sig: query.sig.replace(/.$/, c => (c === '0' ? '1' : '0')) }))).status,
    404,
  );
  assert.equal((await open(link(fileB.id, { sig: query.sig }))).status, 404);
  assert.equal((await open(`/api/public/comms-files/${fileA.id}`)).status, 404);
  // верная подпись, но файла нет в этом сообщении
  assert.equal((await open(link(fileB.id))).status, 404);
  // срок истёк; срок дальше часа ссылка не получает никогда
  assert.equal((await open(link(fileA.id, { exp: now - 1 }))).status, 404);
  assert.equal((await open(link(fileA.id, { exp: now + 2 * 3600 }))).status, 404);
  // входящее сообщение с тем же номером файла — не наше
  const incoming = Number(
    db
      .prepare(
        "INSERT INTO deal_communications (deal_id,kind,direction,body,attachments_json) VALUES (?,'message','incoming','x',?)",
      )
      .run(dealId, JSON.stringify([fileA.id])).lastInsertRowid,
  );
  assert.equal((await open(link(fileA.id, { m: incoming }))).status, 404);
  assert.equal((await open(link(fileA.id))).status, 200);
});

// финальная проверка, M8: писать клиенту может только тот, кто видит переписку (see.notes), как и окно чата
// (canOpenChat): иначе сообщение уходило бы, а в ответ 201 приходил пустой ответ — строку роль не видит
test('«Написать» и «Повторить» без see.notes — 403, ничего не записано и не отправлено', async () => {
  const { hook } = await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  const events = () => db.prepare('SELECT COUNT(*) FROM webhook_events').pluck().get();
  const before = events();
  const refused = await post(noNotes.client, `/deals/${dealId}/messages`, {
    channel: 'whatsapp',
    to: phone,
    text: 'x',
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.data));
  assert.equal(commsOf(dealId).length, 0);
  assert.equal(events(), before);
  await sleep(50);
  assert.equal(at(hook.path).length, 0);
  // «Повторить» тоже: неотправленное сообщение сделки
  const failed = Number(
    db
      .prepare(
        `INSERT INTO deal_communications (deal_id,kind,direction,body,source,integration_id,channel,peer,status)
         VALUES (?,'message','outgoing','x','integration',(SELECT id FROM integration_links WHERE active=1 AND kind='messaging' LIMIT 1),'whatsapp',?,'failed')`,
      )
      .run(dealId, digits(phone)).lastInsertRowid,
  );
  assert.equal((await post(noNotes.client, `/deals/${dealId}/communications/${failed}/retry`, {})).status, 403);
  assert.equal(db.prepare('SELECT status FROM deal_communications WHERE id=?').pluck().get(failed), 'failed');
});

test('«Написать»: получатель, текст, файлы и ответ проверяются', async () => {
  const { id: linkId, hook } = await onlyLink({ kind: 'messaging', channels: ['whatsapp', 'telegram'] });
  const { phone, contactId, dealId } = contactWithDeal();
  const other = contactWithDeal();
  const send = body => post(admin, `/deals/${dealId}/messages`, { channel: 'whatsapp', text: 'Привет', ...body });
  // канала нет в подключении — 409 (нет подключения нужного вида)
  assert.equal((await send({ channel: 'viber', to: phone })).status, 409);
  // получатель не из сделки
  assert.equal((await send({ to: other.phone })).status, 400);
  assert.equal((await send({ to: '@stranger', channel: 'telegram' })).status, 400);
  assert.equal((await send({ contact_id: other.contactId })).status, 400);
  assert.equal((await send({})).status, 400);
  // текст: пустой без файлов, длиннее 4096, не строка
  assert.equal((await send({ to: phone, text: '   ' })).status, 400);
  assert.equal((await send({ to: phone, text: 'я'.repeat(4097) })).status, 400);
  assert.equal((await send({ to: phone, text: 42 })).status, 400);
  assert.equal((await send({ to: phone, text: 'я'.repeat(4096) })).status, 201);
  // файлы: чужой сделки, больше 10, не числа
  const foreign = await (await uploadFile(admin, 'deal', other.dealId, 'x.txt', 'text/plain', 'x')).json();
  assert.equal((await send({ to: phone, attachment_ids: [foreign.id] })).status, 400);
  assert.equal((await send({ to: phone, attachment_ids: Array.from({ length: 11 }, (_, i) => i + 1) })).status, 400);
  assert.equal((await send({ to: phone, attachment_ids: ['x'] })).status, 400);
  // только файл, без текста — можно
  const own = await (await uploadFile(admin, 'deal', dealId, 'y.txt', 'text/plain', 'y')).json();
  assert.equal((await send({ to: phone, text: '', attachment_ids: [own.id] })).status, 201);
  // ответ на сообщение другой сделки — 400; своей — reply_to с номером сообщения у сервиса
  const foreignMessage = Number(
    db
      .prepare(
        "INSERT INTO deal_communications (deal_id,kind,direction,body,source,integration_id,external_id,channel,peer) VALUES (?,'message','incoming','x','integration',?,?,'whatsapp',?)",
      )
      .run(other.dealId, linkId, uniq('ext'), other.phone).lastInsertRowid,
  );
  assert.equal((await send({ to: phone, reply_to_id: foreignMessage })).status, 400);
  assert.equal((await send({ to: phone, reply_to_id: 'abc' })).status, 400);
  // собеседник Telegram, уже писавший в эту сделку, и ответ без «to»: получатель — собеседник сообщения
  const incoming = Number(
    db
      .prepare(
        "INSERT INTO deal_communications (deal_id,kind,direction,body,source,integration_id,external_id,channel,peer,contact_id) VALUES (?,'message','incoming','Здравствуйте','integration',?,'tg-77','telegram','@client_tg',?)",
      )
      .run(dealId, linkId, contactId).lastInsertRowid,
  );
  received.length = 0;
  const answer = await send({ channel: 'telegram', reply_to_id: incoming, text: 'Отвечаю' });
  assert.equal(answer.status, 201, JSON.stringify(answer.data));
  assert.equal(answer.data.peer, '@client_tg');
  assert.equal(answer.data.reply_to_id, incoming);
  assert.equal(answer.data.contact_id, contactId);
  assert.ok(await waitFor(() => at(hook.path).length > 0));
  const data = JSON.parse(at(hook.path)[0].body).data;
  assert.equal(data.to, '@client_tg');
  assert.equal(data.reply_to, 'tg-77');
  // собеседник Telegram, известный по channel_peers контакта сделки, — по контакту
  db.prepare('INSERT INTO channel_peers (integration_id,channel,peer,contact_id) VALUES (?,?,?,?)').run(
    linkId,
    'telegram',
    '@known_peer',
    contactId,
  );
  const byPeer = await send({ channel: 'telegram', to: '@known_peer' });
  assert.equal(byPeer.status, 201);
  assert.equal(byPeer.data.contact_id, contactId);
  const byContact = await send({ channel: 'telegram', contact_id: contactId });
  assert.equal(byContact.status, 201);
  assert.equal(byContact.data.peer, '@known_peer');
  // письмо уходит через подключение почты: его нет — 409
  assert.equal((await send({ channel: 'email', to: phone })).status, 409);
});

// --- права и подключение ---

test('без deals.edit → 403, невидимая сделка → 404', async () => {
  await onlyLink();
  const { phone, dealId } = contactWithDeal();
  for (const [path, body] of [
    [`/deals/${dealId}/call`, {}],
    [`/deals/${dealId}/messages`, { channel: 'whatsapp', to: phone, text: 'x' }],
  ]) {
    const denied = await post(noEdit.client, path, body);
    assert.equal(denied.status, 403, JSON.stringify(denied.data));
    assert.equal(denied.data.error, 'Нет прав на это действие');
    // «только свои»: чужая сделка — как несуществующая
    assert.equal((await post(ownOnly.client, path, body)).status, 404);
  }
  assert.equal(commsOf(dealId).length, 0);
});

test('без контактных данных: номер не задаётся руками, но контакт сделки доступен, номер в ответе скрыт', async () => {
  const { hook } = await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, contactId, dealId } = contactWithDeal();
  // свой номер руками — нельзя: по ответу нельзя проверять, чей это номер
  const typed = await post(noDetails.client, `/deals/${dealId}/messages`, {
    channel: 'whatsapp',
    to: phone,
    text: 'x',
  });
  assert.equal(typed.status, 403);
  const sent = await post(noDetails.client, `/deals/${dealId}/messages`, {
    channel: 'whatsapp',
    contact_id: contactId,
    text: 'Здравствуйте',
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.equal(sent.data.peer, 'скрыто');
  assert.ok(await waitFor(() => at(hook.path).length > 0));
  assert.equal(JSON.parse(at(hook.path)[0].body).data.to, digits(phone));
  // звонок контакту сделки без номера в теле — можно
  await onlyLink();
  assert.equal((await post(noDetails.client, `/deals/${dealId}/call`, {})).status, 202);
  assert.equal((await post(noDetails.client, `/deals/${dealId}/call`, { to: phone })).status, 403);
});

test('нет активного подключения нужного вида → 409', async () => {
  const { phone, dealId } = contactWithDeal();
  const message = { channel: 'whatsapp', to: phone, text: 'x' };
  // только мессенджер: звонить некуда
  await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  assert.equal((await post(admin, `/deals/${dealId}/call`, {})).status, 409);
  // только телефония: писать некуда
  await onlyLink();
  assert.equal((await post(admin, `/deals/${dealId}/messages`, message)).status, 409);
  // подключение есть, но его вебхук выключен или не подписан на событие
  const { hook } = await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  // вебхук подключения выключается только вместе с ним: здесь — правкой базы, как после сбоя
  db.prepare('UPDATE webhook_endpoints SET active=0 WHERE id=?').run(hook.id);
  assert.equal((await post(admin, `/deals/${dealId}/messages`, message)).status, 409);
  await onlyLink({ kind: 'messaging', channels: ['whatsapp'], events: ['deal.created'] });
  assert.equal((await post(admin, `/deals/${dealId}/messages`, message)).status, 409);
  // подключение выключено
  await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  db.prepare('UPDATE integration_links SET active=0').run();
  const off = await post(admin, `/deals/${dealId}/messages`, message);
  assert.equal(off.status, 409);
  assert.ok(off.data.error);
  assert.equal(commsOf(dealId).length, 0);
});

test('сбой доставки уходит в обычные повторы', async () => {
  const { hook } = await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  answers.set(hook.path, 500);
  const { phone, dealId } = contactWithDeal();
  const { status, data } = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'whatsapp',
    to: phone,
    text: 'x',
  });
  assert.equal(status, 201);
  const delivery = () => db.prepare('SELECT * FROM webhook_deliveries WHERE endpoint_id=?').get(hook.id);
  // попытка засчитывается при захвате строки, итог — после ответа приёмника
  assert.ok(await waitFor(() => delivery()?.last_error, 1000), JSON.stringify(delivery()));
  const row = delivery();
  assert.equal(row.attempts, 1);
  assert.equal(row.status, 'pending');
  assert.equal(row.last_error, 'HTTP 500');
  assert.equal(row.response_status, 500);
  // следующая попытка — по обычному расписанию (через 5 с), сообщение ждёт итога от мостика
  assert.ok(row.next_attempt_at > Date.now() + 3000);
  assert.equal(commsOf(dealId).find(item => item.id === data.id).status, 'pending');
});

// финальная проверка, I3: «Позвонить» живёт CALL_REQUEST_TTL_SEC. Мостик лежал дольше — запрос не доставляется
// (иначе телефон клиента зазвонит, когда менеджер уже ушёл), повтор по расписанию не назначается дальше срока,
// «Повторить» в настройках вебхуков устаревший запрос не возвращает в очередь
test('«Позвонить»: просроченный запрос не доставляется, повтор не идёт дальше срока, «Повторить» — 409', async () => {
  const { hook } = await onlyLink();
  const event = (requested, payload = {}) =>
    Number(
      db.prepare("INSERT INTO webhook_events (event_type,payload_json) VALUES ('call.requested',?)").run(
        JSON.stringify({
          request_id: uniq('stale'),
          requested_at: new Date(requested).toISOString(),
          expires_at: new Date(requested + CALL_REQUEST_TTL_SEC * 1000).toISOString(),
          ...payload,
        }),
      ).lastInsertRowid,
    );
  const deliveryOf = eventId =>
    db.prepare('SELECT * FROM webhook_deliveries WHERE endpoint_id=? AND event_id=?').get(hook.id, eventId);

  // срок вышел, пока доставка ждала очереди: приёмнику ничего не уходит, доставка — «не доставлено»
  const stale = event(Date.now() - (CALL_REQUEST_TTL_SEC + 5) * 1000);
  await deliverNow(db, stale);
  await processWebhookQueue(db);
  await sleep(50);
  assert.equal(at(hook.path).length, 0, 'устаревший запрос не доставлен');
  assert.equal(deliveryOf(stale).status, 'failed');
  assert.match(deliveryOf(stale).last_error, /срок/i);

  // «Повторить» устаревший запрос звонка — 409, доставка остаётся «не доставлено»
  const retry = await admin.raw(`/integrations/webhooks/${hook.id}/deliveries/${deliveryOf(stale).id}/retry`, {
    method: 'POST',
  });
  assert.equal(retry.status, 409);
  assert.match((await retry.json()).error, /устарел/);
  assert.equal(deliveryOf(stale).status, 'failed');

  // приёмник отвечает 500, а до конца срока меньше паузы до следующей попытки (через 30 с после второй) —
  // доставка сразу «не доставлено», повтора нет
  answers.set(hook.path, 500);
  try {
    const late = event(Date.now() - (CALL_REQUEST_TTL_SEC - 10) * 1000);
    db.prepare('UPDATE webhook_deliveries SET attempts=1 WHERE event_id=?').run(late);
    await deliverNow(db, late);
    assert.equal(at(hook.path).length, 1);
    assert.equal(deliveryOf(late).status, 'failed');
    assert.match(deliveryOf(late).last_error, /HTTP 500/);
  } finally {
    answers.delete(hook.path);
  }
});

test('deliverNow не доставляет дважды, даже вместе с тактом очереди', async () => {
  const { hook } = await onlyLink();
  const eventId = Number(
    db
      .prepare("INSERT INTO webhook_events (event_type,payload_json) VALUES ('call.requested',?)")
      .run(JSON.stringify({ request_id: 'twice' })).lastInsertRowid,
  );
  await Promise.all([
    deliverNow(db, eventId),
    deliverNow(db, eventId),
    processWebhookQueue(db),
    deliverNow(db, eventId),
  ]);
  await sleep(100);
  const mine = at(hook.path).filter(item => JSON.parse(item.body).data.request_id === 'twice');
  assert.equal(mine.length, 1);
  assert.equal(
    db
      .prepare('SELECT status FROM webhook_deliveries WHERE endpoint_id=? AND event_id=?')
      .pluck()
      .get(hook.id, eventId),
    'delivered',
  );
});

test('«Позвонить» и «Написать» — только из браузера: личный ключ с deals.edit получает 403', async () => {
  const { hook } = await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  const { token } = await admin.post('/me/keys', { kind: 'personal', name: uniq('Ключ') }, 201);
  const events = () => db.prepare('SELECT COUNT(*) FROM webhook_events').pluck().get();
  const before = events();
  for (const [path, body] of [
    [`/deals/${dealId}/call`, {}],
    [`/deals/${dealId}/messages`, { channel: 'whatsapp', to: phone, text: 'x' }],
  ]) {
    const reply = await fetch(`${api.base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    assert.equal(reply.status, 403, path);
    assert.equal((await reply.json()).error, 'Звонить и писать клиенту можно только из браузера');
  }
  assert.equal(commsOf(dealId).length, 0);
  assert.equal(events(), before);
  await sleep(50);
  assert.equal(at(hook.path).length, 0);
});

test('сделка в корзине — 404 на оба действия', async () => {
  await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(dealId);
  assert.equal((await post(admin, `/deals/${dealId}/call`, {})).status, 404);
  assert.equal(
    (await post(admin, `/deals/${dealId}/messages`, { channel: 'whatsapp', to: phone, text: 'x' })).status,
    404,
  );
  assert.equal(commsOf(dealId).length, 0);
});

test('файлы к сообщению — только с правом видеть файлы; ссылка — от публичного адреса CRM', async () => {
  const { hook } = await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  const file = await (await uploadFile(admin, 'deal', dealId, 'c.txt', 'text/plain', 'c')).json();
  const message = { channel: 'whatsapp', to: phone, text: 'x', attachment_ids: [file.id] };
  const denied = await post(noFiles.client, `/deals/${dealId}/messages`, message);
  assert.equal(denied.status, 403, JSON.stringify(denied.data));
  assert.equal(commsOf(dealId).length, 0);
  // без файлов тот же сотрудник пишет
  assert.equal(
    (await post(noFiles.client, `/deals/${dealId}/messages`, { ...message, attachment_ids: [] })).status,
    201,
  );
  // «Публичный адрес CRM» задан — ссылка от него, а не от адреса запроса
  await admin.patch('/settings', { public_url: 'https://crm.example.test' });
  try {
    const sent = await post(admin, `/deals/${dealId}/messages`, message);
    assert.equal(sent.status, 201);
    assert.ok(await waitFor(() => at(hook.path).some(item => JSON.parse(item.body).data.id === sent.data.id)));
    const event = at(hook.path).find(item => JSON.parse(item.body).data.id === sent.data.id);
    assert.match(
      JSON.parse(event.body).data.attachments[0].url,
      /^https:\/\/crm\.example\.test\/api\/public\/comms-files\//,
    );
  } finally {
    await admin.patch('/settings', { public_url: '' });
  }
});

test('в демо (VITE_PUBLIC_DEMO=1) оба маршрута отвечают «В демо звонки и отправка выключены»', async () => {
  await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  const previous = process.env.VITE_PUBLIC_DEMO;
  process.env.VITE_PUBLIC_DEMO = '1';
  try {
    for (const [path, body] of [
      [`/deals/${dealId}/call`, {}],
      [`/deals/${dealId}/messages`, { channel: 'whatsapp', to: phone, text: 'x' }],
    ]) {
      const reply = await post(admin, path, body);
      assert.equal(reply.status, 403);
      assert.equal(reply.data.error, 'В демо звонки и отправка выключены');
    }
  } finally {
    if (previous === undefined) delete process.env.VITE_PUBLIC_DEMO;
    else process.env.VITE_PUBLIC_DEMO = previous;
  }
  assert.equal(commsOf(dealId).length, 0);
});

// --- лента сделки: «Итог звонка», «Повторить», привязка переписки к контакту, звонки заявки ---

// звонок из подключения прямо в базе: тело пустое, итог менеджер пишет потом
function bridgeCall(dealId, fields = {}) {
  return Number(
    db
      .prepare(
        `INSERT INTO deal_communications (deal_id,kind,direction,body,source,status,peer,duration_sec)
         VALUES (?,'call','incoming','','integration',?,?,?)`,
      )
      .run(dealId, fields.status ?? 'answered', fields.peer ?? '+79160000000', fields.duration ?? 61).lastInsertRowid,
  );
}
const patch = (client, path, body) =>
  client
    .raw(path, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async reply => ({ status: reply.status, data: await reply.json() }));
const lastEvent = dealId =>
  db.prepare('SELECT event FROM activity WHERE deal_id=? ORDER BY id DESC LIMIT 1').pluck().get(dealId);

test('«Итог звонка»: текст и файлы звонка записываются, событие в истории; у письма — только «важное»', async () => {
  const { dealId } = contactWithDeal();
  const callId = bridgeCall(dealId);
  const file = await (await uploadFile(admin, 'deal', dealId, 'Скриншот 10-22.png', 'image/png', 'png')).json();
  const saved = await patch(admin, `/deals/${dealId}/communications/${callId}`, {
    body: '  Договорились прислать КП до пятницы  ',
    attachment_ids: [file.id],
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const row = db.prepare('SELECT body,attachments_json,important FROM deal_communications WHERE id=?').get(callId);
  assert.equal(row.body, 'Договорились прислать КП до пятницы');
  assert.deepEqual(JSON.parse(row.attachments_json), [file.id]);
  assert.equal(row.important, 0);
  assert.equal(lastEvent(dealId), 'Итог звонка записан');
  const card = await admin.get(`/deals/${dealId}`);
  const shown = card.communications.find(item => item.id === callId);
  assert.equal(shown.body, 'Договорились прислать КП до пятницы');
  assert.deepEqual(
    shown.attachments.map(item => item.id),
    [file.id],
  );
  // «важное» по-прежнему отдельно, итог не трогает
  assert.equal((await patch(admin, `/deals/${dealId}/communications/${callId}`, { important: true })).status, 200);
  assert.equal(db.prepare('SELECT body FROM deal_communications WHERE id=?').pluck().get(callId), row.body);
  // пусто, неверные поля, чужие файлы, слишком длинно — 400
  for (const body of [
    {},
    { body: 5 },
    { body: 'x'.repeat(10001) },
    { important: 'да' },
    { attachment_ids: 'x' },
    { attachment_ids: [99999999] },
  ])
    assert.equal(
      (await patch(admin, `/deals/${dealId}/communications/${callId}`, body)).status,
      400,
      JSON.stringify(body),
    );
  // письмо: текст не меняется (прежнее правило отметки «важное»), без отметки — 400
  const mail = await admin.post(
    `/deals/${dealId}/communications`,
    { kind: 'email', direction: 'incoming', body: 'Письмо' },
    201,
  );
  assert.equal((await patch(admin, `/deals/${dealId}/communications/${mail.id}`, { body: 'Другое' })).status, 400);
  assert.equal(
    (await patch(admin, `/deals/${dealId}/communications/${mail.id}`, { important: true, body: 'Другое' })).status,
    200,
  );
  assert.equal(db.prepare('SELECT body FROM deal_communications WHERE id=?').pluck().get(mail.id), 'Письмо');
  // запись другой сделки — 404
  const other = contactWithDeal();
  assert.equal((await patch(admin, `/deals/${other.dealId}/communications/${callId}`, { body: 'x' })).status, 404);
});

test('«Итог звонка»: без deals.edit — 403, чужая сделка — 404, файлы — только с правом загрузки', async () => {
  const { dealId } = contactWithDeal();
  const callId = bridgeCall(dealId);
  assert.equal((await patch(noEdit.client, `/deals/${dealId}/communications/${callId}`, { body: 'x' })).status, 403);
  assert.equal((await patch(ownOnly.client, `/deals/${dealId}/communications/${callId}`, { body: 'x' })).status, 404);
  const noUpload = await member('Без загрузки', { drop: ['files.upload'] });
  const file = await (await uploadFile(admin, 'deal', dealId, 's.png', 'image/png', 'png')).json();
  assert.equal(
    (await patch(noUpload.client, `/deals/${dealId}/communications/${callId}`, { attachment_ids: [file.id] })).status,
    403,
  );
  assert.equal(
    (await patch(noUpload.client, `/deals/${dealId}/communications/${callId}`, { body: 'Перезвонить в пятницу' }))
      .status,
    200,
  );
});

test('«Итог звонка» без контактных данных: показанный текст со «скрыто» не стирает номер', async () => {
  const { dealId, phone } = contactWithDeal();
  const callId = bridgeCall(dealId);
  db.prepare('UPDATE deal_communications SET body=? WHERE id=?').run(`Новый номер ${phone}`, callId);
  const shown = (await noDetails.client.get(`/deals/${dealId}`)).communications.find(item => item.id === callId);
  assert.match(shown.body, /скрыто/);
  assert.equal(
    (await patch(noDetails.client, `/deals/${dealId}/communications/${callId}`, { body: shown.body })).status,
    200,
  );
  assert.equal(
    db.prepare('SELECT body FROM deal_communications WHERE id=?').pluck().get(callId),
    `Новый номер ${phone}`,
  );
  assert.equal(
    (await patch(noDetails.client, `/deals/${dealId}/communications/${callId}`, { body: shown.body + ' срочно' }))
      .status,
    409,
  );
});

// неотправленное сообщение: запись «Написать» и ответ мостика failed
async function failedMessage(dealId, phone) {
  const sent = await post(admin, `/deals/${dealId}/messages`, { channel: 'whatsapp', to: phone, text: 'Счёт' });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  db.prepare("UPDATE deal_communications SET status='failed',error_text='сервис не ответил' WHERE id=?").run(
    sent.data.id,
  );
  return sent.data.id;
}

test('«Повторить»: неотправленное сообщение снова pending и уходит мостику тем же событием message.send', async () => {
  const { hook } = await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  const file = await (await uploadFile(admin, 'deal', dealId, 'Счёт.pdf', 'application/pdf', '%PDF')).json();
  const sent = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'whatsapp',
    to: phone,
    text: 'Счёт',
    attachment_ids: [file.id],
  });
  assert.ok(await waitFor(() => at(hook.path).length === 1));
  db.prepare("UPDATE deal_communications SET status='failed',error_text='сервис не ответил' WHERE id=?").run(
    sent.data.id,
  );
  const retried = await post(admin, `/deals/${dealId}/communications/${sent.data.id}/retry`, {});
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  assert.equal(retried.data.status, 'pending');
  assert.equal(retried.data.error_text, null);
  const row = db.prepare('SELECT status,error_text FROM deal_communications WHERE id=?').get(sent.data.id);
  assert.deepEqual({ ...row }, { status: 'pending', error_text: null });
  assert.ok(await waitFor(() => at(hook.path).length === 2, 1000), 'повтор не ушёл за 1 с');
  const [first, second] = at(hook.path).map(item => JSON.parse(item.body).data);
  assert.equal(second.id, sent.data.id);
  assert.equal(second.text, 'Счёт');
  assert.equal(second.to, digits(phone));
  // ссылка на файл — свежая, от момента повтора
  assert.equal(second.attachments.length, 1);
  assert.ok(
    Number(new URL(second.attachments[0].url).searchParams.get('exp')) >=
      Number(new URL(first.attachments[0].url).searchParams.get('exp')),
  );
  // отправленное и доставленное не повторяются
  assert.equal((await post(admin, `/deals/${dealId}/communications/${sent.data.id}/retry`, {})).status, 409);
  // входящее и звонок — не найдены
  const callId = bridgeCall(dealId);
  assert.equal((await post(admin, `/deals/${dealId}/communications/${callId}/retry`, {})).status, 404);
});

test('«Повторить»: права как у «Написать» — deals.edit, только из браузера, видимая сделка', async () => {
  await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  const id = await failedMessage(dealId, phone);
  const path = `/deals/${dealId}/communications/${id}/retry`;
  assert.equal((await post(noEdit.client, path, {})).status, 403);
  assert.equal((await post(ownOnly.client, path, {})).status, 404);
  const { token } = await admin.post('/me/keys', { kind: 'personal', name: uniq('Ключ') }, 201);
  const byKey = await fetch(`${api.base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: '{}',
  });
  assert.equal(byKey.status, 403);
  assert.equal(db.prepare('SELECT status FROM deal_communications WHERE id=?').pluck().get(id), 'failed');
  // подключение выключили — 409, сообщение остаётся неотправленным
  db.prepare('UPDATE integration_links SET active=0').run();
  assert.equal((await post(admin, path, {})).status, 409);
  assert.equal(db.prepare('SELECT status FROM deal_communications WHERE id=?').pluck().get(id), 'failed');
});

test('«Повторить» не меняет подключение: своё выключено или удалено — 409, даже если канал есть у другого', async () => {
  const { id: ownLink } = await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  const id = await failedMessage(dealId, phone);
  // второе подключение с тем же каналом и подпиской на message.send
  const otherHook = await newHook(['message.send']);
  db.prepare('INSERT INTO integration_links (name,kind,channels_json,webhook_endpoint_id) VALUES (?,?,?,?)').run(
    uniq('Другое подключение'),
    'messaging',
    '["whatsapp"]',
    otherHook.id,
  );
  db.prepare('UPDATE integration_links SET active=0 WHERE id=?').run(ownLink);
  const path = `/deals/${dealId}/communications/${id}/retry`;
  assert.equal((await post(admin, path, {})).status, 409);
  const row = () => db.prepare('SELECT status,integration_id FROM deal_communications WHERE id=?').get(id);
  assert.deepEqual({ ...row() }, { status: 'failed', integration_id: ownLink });
  // подключение удалили совсем — тоже 409
  db.prepare('UPDATE deal_communications SET integration_id=NULL WHERE id=?').run(id);
  assert.equal((await post(admin, path, {})).status, 409);
  assert.equal(row().status, 'failed');
  await sleep(50);
  assert.equal(at(otherHook.path).length, 0);
});

// ключ мостика подключения: мостик присылает сообщения по /api/v1/messages
function bridgeKey(linkId) {
  const token = newKeyToken();
  const keyId = Number(
    db
      .prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json) VALUES (?,?,?,?)')
      .run(uniq('Ключ мостика'), sha256(token), keyPrefix(token), '["comms:write"]').lastInsertRowid,
  );
  db.prepare('UPDATE integration_links SET api_key_id=?,pipeline_id=? WHERE id=?').run(
    keyId,
    activeStage.pipeline_id,
    linkId,
  );
  return token;
}
const bridgeMessage = (token, body) =>
  fetch(`${api.base}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ direction: 'incoming', channel: 'telegram', ...body }),
  }).then(async reply => ({ status: reply.status, data: await reply.json() }));

// ключ разговора строки ленты так, как его видит сотрудник (поле thread от present.js)
async function threadOf(client, dealId, messageId) {
  const shown = (await client.get(`/deals/${dealId}`)).communications.find(item => item.id === messageId);
  return shown?.thread;
}
const linkPath = (dealId, thread) => `/deals/${dealId}/conversations/${encodeURIComponent(thread)}/link-contact`;
const peerContact = (linkId, channel, peer) =>
  db
    .prepare('SELECT contact_id FROM channel_peers WHERE integration_id=? AND channel=? AND peer=?')
    .pluck()
    .all(linkId, channel, peer);

test('привязка переписки к контакту руками: channel_peers, строки разговора, следующее сообщение — к контакту', async () => {
  const { id: linkId } = await onlyLink({ kind: 'messaging', channels: [{ code: 'telegram', title: 'Telegram' }] });
  const token = bridgeKey(linkId);
  const { contactId, dealId } = contactWithDeal();
  const handle = `@${uniq('oleg').replace(/\s/g, '_')}`;
  // незнакомый ник: сообщение пришло в сделку по deal_id от мостика, контакта нет
  const first = await bridgeMessage(token, {
    external_id: uniq('m'),
    peer: handle,
    text: 'КП посмотрел',
    deal_id: dealId,
  });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const second = await bridgeMessage(token, {
    external_id: uniq('m'),
    peer: handle,
    text: 'Ещё вопрос',
    deal_id: dealId,
  });
  assert.equal(second.status, 201);
  assert.equal(db.prepare('SELECT contact_id FROM deal_communications WHERE id=?').pluck().get(first.data.id), null);

  const thread = await threadOf(admin, dealId, first.data.id);
  assert.ok(thread, 'у сообщения подключения нет ключа разговора');
  assert.equal(await threadOf(admin, dealId, second.data.id), thread);
  const linked = await post(admin, linkPath(dealId, thread), { contact_id: contactId });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  assert.equal(linked.data.changed, 2);
  assert.deepEqual(peerContact(linkId, 'telegram', handle), [contactId]);
  assert.deepEqual(
    db
      .prepare('SELECT contact_id FROM deal_communications WHERE deal_id=? AND peer=? ORDER BY id')
      .pluck()
      .all(dealId, handle),
    [contactId, contactId],
  );
  assert.match(lastEvent(dealId), /^Переписка Telegram привязана к контакту/);
  // следующее сообщение без deal_id — сразу в сделку контакта, не новой заявкой
  const next = await bridgeMessage(token, { external_id: uniq('m'), peer: handle, text: 'Договор подпишем' });
  assert.equal(next.status, 201, JSON.stringify(next.data));
  assert.equal(next.data.deal_id, dealId);
  assert.ok(!next.data.inbox_lead_id);
  assert.equal(
    db.prepare('SELECT contact_id FROM deal_communications WHERE id=?').pluck().get(next.data.id),
    contactId,
  );
});

test('два скрытых собеседника: два разных ключа разговора, привязывается ровно выбранный', async () => {
  const { id: linkId } = await onlyLink({ kind: 'messaging', channels: ['telegram'] });
  const token = bridgeKey(linkId);
  const { contactId, dealId } = contactWithDeal();
  const anna = `@${uniq('anna').replace(/\s/g, '_')}`;
  const boris = `@${uniq('boris').replace(/\s/g, '_')}`;
  const send = (peer, text) => bridgeMessage(token, { external_id: uniq('m'), peer, text, deal_id: dealId });
  const a1 = (await send(anna, 'Здравствуйте')).data.id;
  const a2 = (await send(anna, 'Жду счёт')).data.id;
  const b1 = (await send(boris, 'Я от Анны')).data.id; // писал последним
  const shown = (await noDetails.client.get(`/deals/${dealId}`)).communications.filter(item =>
    [a1, a2, b1].includes(item.id),
  );
  // сотрудник без контактных данных видит обоих как «скрыто», а разговоры у них разные
  assert.deepEqual(
    shown.map(item => item.peer),
    ['скрыто', 'скрыто', 'скрыто'],
  );
  const key = id => shown.find(item => item.id === id).thread;
  assert.ok(key(a1) && key(b1));
  assert.equal(key(a1), key(a2));
  assert.notEqual(key(a1), key(b1));
  // ключ непрозрачен и одинаков для всех ролей
  assert.ok(!key(a1).includes(anna.slice(1)));
  assert.equal(await threadOf(admin, dealId, a1), key(a1));

  const linked = await post(noDetails.client, linkPath(dealId, key(a1)), { contact_id: contactId });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  assert.equal(linked.data.changed, 2);
  const contactOf = id => db.prepare('SELECT contact_id FROM deal_communications WHERE id=?').pluck().get(id);
  assert.deepEqual([contactOf(a1), contactOf(a2), contactOf(b1)], [contactId, contactId, null]);
  assert.deepEqual(peerContact(linkId, 'telegram', anna), [contactId]);
  assert.deepEqual(peerContact(linkId, 'telegram', boris), []);
});

test('номер собеседника в разных написаниях — один разговор: входящее «+7 916 …» и исходящее «+7916…»', async () => {
  const { id: linkId } = await onlyLink({ kind: 'messaging', channels: ['whatsapp'] });
  const token = bridgeKey(linkId);
  const { phone, contactId, dealId } = contactWithDeal();
  const incoming = await bridgeMessage(token, {
    channel: 'whatsapp',
    external_id: uniq('m'),
    peer: phone,
    text: 'Пришлите КП',
    deal_id: dealId,
  });
  assert.equal(incoming.status, 201, JSON.stringify(incoming.data));
  const outgoing = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'whatsapp',
    to: phone,
    text: 'Отправила',
  });
  assert.equal(outgoing.status, 201, JSON.stringify(outgoing.data));
  const peers = db
    .prepare('SELECT peer FROM deal_communications WHERE id IN (?,?) ORDER BY id')
    .pluck()
    .all(incoming.data.id, outgoing.data.id);
  assert.notEqual(peers[0], peers[1]);
  const thread = await threadOf(noDetails.client, dealId, incoming.data.id);
  assert.equal(await threadOf(noDetails.client, dealId, outgoing.data.id), thread);
  const linked = await post(admin, linkPath(dealId, thread), { contact_id: contactId });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  assert.equal(linked.data.changed, 2);
});

test('привязка руками важнее запомненной: собеседник был за контактом А, привязали к Б — следующее сообщение у Б', async () => {
  const { id: linkId } = await onlyLink({ kind: 'messaging', channels: ['telegram'] });
  const token = bridgeKey(linkId);
  const { contactId: contactA, dealId } = contactWithDeal();
  const contactB = Number(
    db.prepare('INSERT INTO contacts (name,phone) VALUES (?,?)').run(uniq('Контакт Б'), newPhone()).lastInsertRowid,
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dealId, contactB);
  const handle = `@${uniq('vera').replace(/\s/g, '_')}`;
  const first = await bridgeMessage(token, {
    external_id: uniq('m'),
    peer: handle,
    text: 'Добрый день',
    deal_id: dealId,
  });
  const thread = await threadOf(admin, dealId, first.data.id);
  assert.equal((await post(admin, linkPath(dealId, thread), { contact_id: contactA })).status, 200);
  assert.deepEqual(peerContact(linkId, 'telegram', handle), [contactA]);
  // ошиблись контактом — поправили руками
  const fixed = await post(admin, linkPath(dealId, thread), { contact_id: contactB });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.data));
  assert.deepEqual(peerContact(linkId, 'telegram', handle), [contactB]);
  assert.equal(
    db.prepare('SELECT contact_id FROM deal_communications WHERE id=?').pluck().get(first.data.id),
    contactB,
  );
  const next = await bridgeMessage(token, { external_id: uniq('m'), peer: handle, text: 'Счёт получила' });
  assert.equal(next.status, 201, JSON.stringify(next.data));
  assert.equal(next.data.deal_id, dealId);
  assert.equal(db.prepare('SELECT contact_id FROM deal_communications WHERE id=?').pluck().get(next.data.id), contactB);
});

test('привязка к контакту: только контакт этой сделки, только переписка сделки из подключения, только из браузера', async () => {
  const { id: linkId } = await onlyLink({ kind: 'messaging', channels: ['telegram'] });
  const token = bridgeKey(linkId);
  const { dealId } = contactWithDeal();
  const other = contactWithDeal();
  const handle = `@${uniq('anna').replace(/\s/g, '_')}`;
  const message = await bridgeMessage(token, { external_id: uniq('m'), peer: handle, text: 'Привет', deal_id: dealId });
  const thread = await threadOf(admin, dealId, message.data.id);
  const path = linkPath(dealId, thread);
  const contactId = db.prepare('SELECT contact_id FROM deals WHERE id=?').pluck().get(dealId);
  assert.equal((await post(admin, path, { contact_id: other.contactId })).status, 400);
  assert.equal((await post(admin, path, {})).status, 400);
  assert.equal((await post(noEdit.client, path, { contact_id: other.contactId })).status, 403);
  assert.equal((await post(ownOnly.client, path, { contact_id: other.contactId })).status, 404);
  // ключ разговора чужой сделки и выдуманный — не найдены
  assert.equal((await post(admin, linkPath(other.dealId, thread), { contact_id: other.contactId })).status, 404);
  assert.equal((await post(admin, linkPath(dealId, 'abc'), { contact_id: contactId })).status, 404);
  // по ключу сотрудника (MCP, скрипт) — нельзя: связь с клиентом меняет только человек в браузере
  const { token: personal } = await admin.post('/me/keys', { kind: 'personal', name: uniq('Ключ') }, 201);
  const byKey = await fetch(`${api.base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${personal}` },
    body: JSON.stringify({ contact_id: contactId }),
  });
  assert.equal(byKey.status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) FROM channel_peers WHERE peer=?').pluck().get(handle), 0);
  // звонок — не переписка: ключа разговора у него нет
  const callId = bridgeCall(dealId);
  assert.equal(await threadOf(admin, dealId, callId), undefined);
});

test('звонки и переписка заявки «Входящих»: страницей, по праву раздела, номер по видимости', async () => {
  const phone = newPhone();
  const leadId = Number(
    db
      .prepare("INSERT INTO inbox_leads (pipeline_id,title,phone,source,peer_key) VALUES (?,?,?,'ДемоТел',?)")
      .run(activeStage.pipeline_id, `Звонок: ${phone}`, phone, 'phone:' + digits(phone).slice(1)).lastInsertRowid,
  );
  const insert = db.prepare(
    `INSERT INTO deal_communications (inbox_lead_id,kind,direction,body,source,status,peer,channel,duration_sec)
     VALUES (?,?,'incoming',?,'integration',?,?,?,?)`,
  );
  const missed = Number(insert.run(leadId, 'call', '', 'missed', phone, null, null).lastInsertRowid);
  insert.run(leadId, 'call', '', 'answered', phone, null, 108);
  insert.run(leadId, 'message', 'Нужен сайт для кофейни', null, phone, 'whatsapp', null);
  const reply = await admin.raw(`/inbox/${leadId}/communications`);
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('x-total-count'), '3');
  const rows = await reply.json();
  assert.deepEqual(
    rows.map(row => [row.kind, row.status]),
    [
      ['call', 'missed'],
      ['call', 'answered'],
      ['message', null],
    ],
  );
  assert.equal(rows[0].id, missed);
  assert.equal(rows[0].peer, phone);
  assert.equal(rows[0].has_recording, false);
  // в списке заявок — источник звонков и переписки
  const [listed] = (
    await admin.get(`/inbox?pipeline_id=${activeStage.pipeline_id}&state=pending&q=${encodeURIComponent(phone)}`)
  ).filter(item => item.id === leadId);
  // в списке заявок — источник по первому звонку: направление и пропущенный (значок красный)
  assert.equal(listed.comms_source, 'call-missed');
  const outPhone = newPhone();
  const outLead = Number(
    db
      .prepare("INSERT INTO inbox_leads (pipeline_id,title,phone,source,peer_key) VALUES (?,?,?,'ДемоТел',?)")
      .run(activeStage.pipeline_id, `Звонок: ${outPhone}`, outPhone, 'phone:' + digits(outPhone).slice(1))
      .lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO deal_communications (inbox_lead_id,kind,direction,body,source,status,peer)
     VALUES (?,'call','outgoing','','integration','answered',?)`,
  ).run(outLead, outPhone);
  const [outListed] = (
    await admin.get(`/inbox?pipeline_id=${activeStage.pipeline_id}&state=pending&q=${encodeURIComponent(outPhone)}`)
  ).filter(item => item.id === outLead);
  assert.equal(outListed.comms_source, 'call-out');
  // без контактных данных — номер «скрыто»; без раздела «Входящие» — 403; нет заявки — 404
  const hidden = await noDetails.client.get(`/inbox/${leadId}/communications`);
  assert.equal(hidden[0].peer, 'скрыто');
  const noInbox = await member('Без входящих', { drop: ['section.inbox'] });
  assert.equal((await noInbox.client.raw(`/inbox/${leadId}/communications`)).status, 403);
  assert.equal((await admin.raw('/inbox/99999999/communications')).status, 404);
});
