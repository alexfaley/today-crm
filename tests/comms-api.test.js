// API для мостика: POST /api/v1/calls, POST /api/v1/messages,
// PATCH /api/v1/messages/:id по ключу подключения с областью comms:write. Повтор external_id обновляет одну строку,
// пропущенный входящий от известного контакта ставит ответственному важную задачу «Перезвонить», адреса записи
// и вложений — только https, без логина, не локальные
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_LOGIN, startApi, uniq } from './api-harness.mjs';
import { keyPrefix, newKeyToken, sha256 } from '../server/integrations/api-keys.js';

const api = await startApi('comms-api');
const { db, admin, owner, stages } = api;
const activeStage = stages.find(stage => stage.kind === 'active');

// запрос по ключу: статус проверяется, ответ — JSON
async function send(token, path, { method = 'POST', body, status = 200, raw } = {}) {
  const reply = await admin.raw(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await reply.text();
  assert.equal(reply.status, status, `${method} ${path}: ${text}`);
  return text ? JSON.parse(text) : null;
}
// ключ comms:write экран и API выпускают только вместе с подключением: здесь он кладётся в базу напрямую,
// чтобы проверять подключения, записанные руками, и ключ без подключения
async function newKey(scopes) {
  if (!scopes.includes('comms:write'))
    return (await admin.post('/integrations/keys', { name: uniq('Ключ'), scopes }, 201)).token;
  const token = newKeyToken();
  db.prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json) VALUES (?,?,?,?)').run(
    uniq('Ключ'),
    sha256(token),
    keyPrefix(token),
    JSON.stringify(scopes),
  );
  return token;
}
const keyId = token => db.prepare('SELECT id FROM api_keys WHERE prefix=?').pluck().get(token.slice(0, 13));

// подключение со своим ключом comms:write
async function newLink({ kind = 'telephony', channels = [], missedTask = 1, active = 1 } = {}) {
  const token = await newKey(['comms:write']);
  const id = Number(
    db
      .prepare(
        'INSERT INTO integration_links (name,kind,channels_json,pipeline_id,missed_task,api_key_id,active) VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        uniq('Подключение'),
        kind,
        JSON.stringify(channels),
        activeStage.pipeline_id,
        missedTask,
        keyId(token),
        active,
      ).lastInsertRowid,
  );
  return { id, token };
}

// номер телефона, которого нет ни у кого из прежних тестов
let phoneSeq = 1000;
const newPhone = () => `+7 916 555-${phoneSeq++}`;
// контакт с телефоном и открытая сделка с ним; ответственный — владелец CRM
function contactWithDeal(phone = newPhone()) {
  const contactId = Number(
    db.prepare('INSERT INTO contacts (name,phone) VALUES (?,?)').run(uniq('Контакт'), phone).lastInsertRowid,
  );
  const dealId = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,contact_id,owner_id) VALUES (?,?,?,?)')
      .run(uniq('Сделка'), activeStage.id, contactId, owner.id).lastInsertRowid,
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dealId, contactId);
  return { phone, contactId, dealId };
}
const row = id => db.prepare('SELECT * FROM deal_communications WHERE id=?').get(id);
const callbackTasks = dealId =>
  db
    .prepare("SELECT * FROM tasks WHERE deal_id=? AND title='Перезвонить: пропущенный звонок' AND deleted_at IS NULL")
    .all(dealId);
const call = (link, fields) => ({
  external_id: uniq('call').replace(' ', '-'),
  direction: 'incoming',
  to: '+7 495 000-00-00',
  status: 'answered',
  ...fields,
});

test('звонок: ответ { id, deal_id }', async () => {
  const link = await newLink();
  const { phone, contactId, dealId } = contactWithDeal();
  const answer = await send(link.token, '/v1/calls', {
    status: 201,
    body: call(link, {
      from: phone,
      started_at: '2026-12-01T13:00:00+03:00',
      duration_sec: 65,
      recording_url: 'https://records.example.com/c1.mp3',
      manager: ADMIN_LOGIN.email,
    }),
  });
  assert.deepEqual(Object.keys(answer).sort(), ['deal_id', 'id']);
  assert.equal(answer.deal_id, dealId);
  const saved = row(answer.id);
  assert.equal(saved.source, 'integration');
  assert.equal(saved.integration_id, link.id);
  assert.equal(saved.kind, 'call');
  assert.equal(saved.direction, 'incoming');
  assert.equal(saved.peer, phone);
  assert.equal(saved.channel, null);
  assert.equal(saved.contact_id, contactId);
  assert.equal(saved.status, 'answered');
  assert.equal(saved.duration_sec, 65);
  assert.equal(saved.recording_url, 'https://records.example.com/c1.mp3');
  assert.equal(saved.user_id, owner.id);
  assert.equal(saved.created_at, '2026-12-01 10:00:00');
  assert.equal(saved.seen_at, saved.created_at, 'звонок не «новый»');
  assert.equal(saved.inbox_lead_id, null);
});

test('звонок: менеджер не найден — автор пустой; чужая сделка в deal_id — 400', async () => {
  const link = await newLink();
  const { phone } = contactWithDeal();
  const answer = await send(link.token, '/v1/calls', {
    status: 201,
    body: call(link, { from: phone, manager: 'nobody@example.test' }),
  });
  assert.equal(row(answer.id).user_id, null);
  await send(link.token, '/v1/calls', { status: 400, body: call(link, { from: phone, deal_id: 99999999 }) });
  await send(link.token, '/v1/calls', { status: 400, body: call(link, { from: phone, direction: 'sideways' }) });
  await send(link.token, '/v1/calls', { status: 400, body: call(link, { from: phone, status: 'ringing' }) });
  await send(link.token, '/v1/calls', { status: 400, body: call(link, { from: phone, external_id: '' }) });
  await send(link.token, '/v1/calls', { status: 400, body: call(link, { from: phone, started_at: 'вчера' }) });
  await send(link.token, '/v1/calls', { status: 400, body: call(link, { from: phone, duration_sec: -5 }) });
});

test('звонки с незнакомого номера: одна заявка во «Входящих», оба звонка в ней', async () => {
  const link = await newLink();
  const phone = newPhone();
  const first = await send(link.token, '/v1/calls', { status: 201, body: call(link, { from: phone }) });
  const second = await send(link.token, '/v1/calls', { status: 201, body: call(link, { from: phone }) });
  assert.deepEqual(Object.keys(first).sort(), ['id', 'inbox_lead_id']);
  assert.ok(first.inbox_lead_id);
  assert.equal(second.inbox_lead_id, first.inbox_lead_id);
  assert.notEqual(second.id, first.id);
  assert.equal(row(first.id).deal_id, null);
});

test('повтор external_id обновляет статус, длительность и запись, дубля нет', async () => {
  const link = await newLink();
  const { phone, dealId } = contactWithDeal();
  const external_id = uniq('repeat').replace(' ', '-');
  // звонок «идёт»: статуса ещё нет
  const going = await send(link.token, '/v1/calls', {
    status: 201,
    body: { external_id, direction: 'incoming', from: phone },
  });
  assert.equal(row(going.id).status, null);
  const done = await send(link.token, '/v1/calls', {
    body: {
      external_id,
      direction: 'incoming',
      from: phone,
      status: 'answered',
      duration_sec: 120,
      recording_url: 'https://records.example.com/repeat.mp3',
    },
  });
  assert.deepEqual(done, { id: going.id, deal_id: dealId });
  const saved = row(going.id);
  assert.equal(saved.status, 'answered');
  assert.equal(saved.duration_sec, 120);
  assert.equal(saved.recording_url, 'https://records.example.com/repeat.mp3');
  assert.equal(db.prepare('SELECT COUNT(*) FROM deal_communications WHERE integration_id=?').pluck().get(link.id), 1);
  // тот же external_id в другом подключении — своя запись
  const other = await newLink();
  const elsewhere = await send(other.token, '/v1/calls', {
    status: 201,
    body: { external_id, direction: 'incoming', from: phone },
  });
  assert.notEqual(elsewhere.id, going.id);
});

test('пропущенный входящий от известного контакта: задача «Связаться», текст «Перезвонить: пропущенный звонок», одна на повтор', async () => {
  const link = await newLink();
  const { phone, dealId } = contactWithDeal();
  const external_id = uniq('missed').replace(' ', '-');
  const before = Date.now();
  await send(link.token, '/v1/calls', {
    status: 201,
    body: call(link, { external_id, from: phone, status: 'missed' }),
  });
  let tasks = callbackTasks(dealId);
  assert.equal(tasks.length, 1);
  const [task] = tasks;
  assert.equal(task.task_type, 'Связаться');
  assert.equal(task.important, 1, 'важная задача');
  assert.equal(task.owner_id, owner.id, 'на ответственного сделки');
  assert.equal(task.completed_at, null);
  const due = Date.parse(task.due_at);
  assert.ok(due >= before - 60000 && due <= Date.now() + 60000, `срок — сейчас: ${task.due_at}`);
  // повтор того же события
  await send(link.token, '/v1/calls', { body: call(link, { external_id, from: phone, status: 'missed' }) });
  assert.equal(callbackTasks(dealId).length, 1);
  // второй пропущенный подряд, пока задача открыта
  await send(link.token, '/v1/calls', { status: 201, body: call(link, { from: phone, status: 'missed' }) });
  assert.equal(callbackTasks(dealId).length, 1);
  // задача закрыта — следующий пропущенный ставит новую
  db.prepare('UPDATE tasks SET completed_at=CURRENT_TIMESTAMP WHERE id=?').run(task.id);
  await send(link.token, '/v1/calls', { status: 201, body: call(link, { from: phone, status: 'missed' }) });
  tasks = callbackTasks(dealId);
  assert.equal(tasks.length, 2);
  // строка в истории сделки
  assert.ok(
    db
      .prepare('SELECT event FROM activity WHERE deal_id=?')
      .pluck()
      .all(dealId)
      .some(text => text.startsWith('Поставлена важная задача «Перезвонить: пропущенный звонок»')),
  );
});

test('пропущенный: «идёт», потом «пропущен» — задача одна; исходящий и звонок при заявке — без задачи', async () => {
  const link = await newLink();
  const { phone, dealId } = contactWithDeal();
  const external_id = uniq('later').replace(' ', '-');
  await send(link.token, '/v1/calls', { status: 201, body: { external_id, direction: 'incoming', from: phone } });
  assert.equal(callbackTasks(dealId).length, 0);
  await send(link.token, '/v1/calls', { body: { external_id, direction: 'incoming', from: phone, status: 'missed' } });
  assert.equal(callbackTasks(dealId).length, 1);

  const second = contactWithDeal();
  await send(link.token, '/v1/calls', {
    status: 201,
    body: call(link, { direction: 'outgoing', from: '+7 495 000-00-00', to: second.phone, status: 'missed' }),
  });
  assert.equal(callbackTasks(second.dealId).length, 0, 'исходящий без задачи');

  const before = db.prepare("SELECT COUNT(*) FROM tasks WHERE title='Перезвонить: пропущенный звонок'").pluck().get();
  const lead = await send(link.token, '/v1/calls', {
    status: 201,
    body: call(link, { from: newPhone(), status: 'missed' }),
  });
  assert.ok(lead.inbox_lead_id);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM tasks WHERE title='Перезвонить: пропущенный звонок'").pluck().get(),
    before,
    'звонок при заявке без задачи',
  );
});

test('missed_task = 0: задачи нет', async () => {
  const link = await newLink({ missedTask: 0 });
  const { phone, dealId } = contactWithDeal();
  await send(link.token, '/v1/calls', { status: 201, body: call(link, { from: phone, status: 'missed' }) });
  assert.equal(callbackTasks(dealId).length, 0);
});

test('recording_url http, с логином или на localhost → 400', async () => {
  const link = await newLink();
  const { phone } = contactWithDeal();
  for (const recording_url of [
    'http://records.example.com/a.mp3',
    'https://user:secret@records.example.com/a.mp3',
    'https://localhost/a.mp3',
    'https://127.0.0.1/a.mp3',
    'https://10.0.0.5/a.mp3',
    'ftp://records.example.com/a.mp3',
    42,
  ])
    await send(link.token, '/v1/calls', { status: 400, body: call(link, { from: phone, recording_url }) });
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM deal_communications WHERE integration_id=?').pluck().get(link.id),
    0,
    'ничего не записано',
  );
});

// список вебхуков (TODAY_CRM_WEBHOOK_ALLOWED_HOSTS, TODAY_CRM_ALLOW_LOCAL_WEBHOOKS) адреса записи и вложений не открывает:
// иначе ключ мостика читал бы внутренние адреса через поток записи. Свой список — TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS
// (только для тестов)
test('адреса записи и вложений: список вебхуков не действует, действует свой список', async () => {
  const link = await newLink();
  const files = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone } = contactWithDeal();
  const local = 'http://127.0.0.1:9/a.mp3';
  const attempt = status => [
    send(link.token, '/v1/calls', { status, body: call(link, { from: phone, recording_url: local }) }),
    send(files.token, '/v1/messages', {
      status,
      body: {
        external_id: uniq('m').replace(' ', '-'),
        direction: 'incoming',
        channel: 'whatsapp',
        peer: phone,
        attachments: [{ url: local, name: 'a.pdf' }],
      },
    }),
  ];
  const saved = { ...process.env };
  try {
    process.env.TODAY_CRM_ALLOW_LOCAL_WEBHOOKS = '1';
    process.env.TODAY_CRM_WEBHOOK_ALLOWED_HOSTS = '127.0.0.1';
    await Promise.all(attempt(400));
    delete process.env.TODAY_CRM_ALLOW_LOCAL_WEBHOOKS;
    delete process.env.TODAY_CRM_WEBHOOK_ALLOWED_HOSTS;
    process.env.TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS = '127.0.0.1';
    await Promise.all(attempt(201));
  } finally {
    for (const key of [
      'TODAY_CRM_ALLOW_LOCAL_WEBHOOKS',
      'TODAY_CRM_WEBHOOK_ALLOWED_HOSTS',
      'TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS',
    ])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  }
});

test('сообщение: канал не из channels_json подключения → 400; email — пока нет (400)', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp', 'email'] });
  const { phone } = contactWithDeal();
  const message = { external_id: 'm-channel', direction: 'incoming', peer: phone, text: 'Привет' };
  await send(link.token, '/v1/messages', { status: 400, body: { ...message, channel: 'telegram' } });
  await send(link.token, '/v1/messages', { status: 400, body: { ...message, channel: 'email' } });
  await send(link.token, '/v1/messages', { status: 400, body: message });
  await send(link.token, '/v1/messages', { status: 201, body: { ...message, channel: 'whatsapp' } });
});

test('сообщение: входящее «новое», вложения ссылками, ответ на сообщение по external_id', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp', 'telegram'] });
  const { phone, contactId, dealId } = contactWithDeal();
  const first = await send(link.token, '/v1/messages', {
    status: 201,
    body: {
      external_id: 'wa-1',
      channel: 'whatsapp',
      direction: 'incoming',
      peer: phone.replace(/\D/g, '') + '@c.us',
      text: 'Здравствуйте, пришлите счёт',
      sent_at: 1796112000,
      attachments: [{ url: 'https://files.example.com/photo.jpg', name: 'photo.jpg', mime: 'image/jpeg', size: 2048 }],
    },
  });
  assert.deepEqual(first, { id: first.id, deal_id: dealId });
  const saved = row(first.id);
  assert.equal(saved.kind, 'message');
  assert.equal(saved.channel, 'whatsapp');
  assert.equal(saved.contact_id, contactId);
  assert.equal(saved.body, 'Здравствуйте, пришлите счёт');
  assert.equal(saved.status, null);
  assert.equal(saved.seen_at, null, 'входящее — новое');
  assert.equal(saved.created_at, '2026-12-01 08:00:00');
  assert.equal(saved.attachments_json, '[]', 'файлы CRM не тронуты');
  assert.deepEqual(JSON.parse(saved.external_files_json), [
    { url: 'https://files.example.com/photo.jpg', name: 'photo.jpg', mime: 'image/jpeg', size: 2048 },
  ]);

  // исходящее, написанное менеджером в самом мессенджере, — ответ на первое
  const reply = await send(link.token, '/v1/messages', {
    status: 201,
    body: {
      external_id: 'wa-2',
      channel: 'whatsapp',
      direction: 'outgoing',
      peer: phone,
      text: 'Отправил',
      manager: String(owner.id),
      reply_to: 'wa-1',
    },
  });
  const out = row(reply.id);
  assert.equal(out.reply_to_id, first.id);
  assert.equal(out.status, 'sent');
  assert.equal(out.seen_at, out.created_at);
  assert.equal(out.user_id, owner.id);

  // неизвестный reply_to — без ошибки, без ссылки
  const orphan = await send(link.token, '/v1/messages', {
    status: 201,
    body: { external_id: 'wa-3', channel: 'whatsapp', direction: 'incoming', peer: phone, text: 'Ещё', reply_to: 'x' },
  });
  assert.equal(row(orphan.id).reply_to_id, null);

  // повтор сообщения — та же запись
  const again = await send(link.token, '/v1/messages', {
    body: { external_id: 'wa-3', channel: 'whatsapp', direction: 'incoming', peer: phone, text: 'Ещё' },
  });
  assert.equal(again.id, orphan.id);
});

test('сообщение: вложение с плохим адресом → 400', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone } = contactWithDeal();
  const base = { external_id: 'wa-bad', channel: 'whatsapp', direction: 'incoming', peer: phone, text: 'Файл' };
  for (const attachments of [
    [{ url: 'http://files.example.com/a.pdf', name: 'a.pdf' }],
    [{ url: 'https://user:pw@files.example.com/a.pdf', name: 'a.pdf' }],
    [{ url: 'https://192.168.1.10/a.pdf', name: 'a.pdf' }],
    [{ name: 'a.pdf' }],
    'https://files.example.com/a.pdf',
  ])
    await send(link.token, '/v1/messages', { status: 400, body: { ...base, attachments } });
});

// сообщение, отправленное из CRM через подключение (его потом подтверждает мостик)
const sentFromCrm = (linkId, dealId) =>
  Number(
    db
      .prepare(
        "INSERT INTO deal_communications (deal_id,kind,direction,body,source,integration_id,channel,peer,status) VALUES (?,'message','outgoing','Счёт во вложении','integration',?,'whatsapp','+79165550000','pending')",
      )
      .run(dealId, linkId).lastInsertRowid,
  );

test('PATCH статуса: sent → delivered → read; failed с текстом ошибки', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { dealId } = contactWithDeal();
  const id = sentFromCrm(link.id, dealId);
  const patch = (body, status = 200) => send(link.token, `/v1/messages/${id}`, { method: 'PATCH', body, status });
  assert.deepEqual(await patch({ status: 'sent' }), { id, status: 'sent' });
  assert.deepEqual(await patch({ status: 'delivered' }), { id, status: 'delivered' });
  assert.deepEqual(await patch({ status: 'read' }), { id, status: 'read' });
  // поздний «доставлено» после «прочитано» — не понижает
  assert.deepEqual(await patch({ status: 'delivered' }), { id, status: 'read' });
  assert.deepEqual(await patch({ status: 'failed', error: 'поздно' }), { id, status: 'read' });
  assert.equal(row(id).status, 'read');
  await patch({ status: 'lost' }, 400);

  const failed = sentFromCrm(link.id, dealId);
  assert.deepEqual(
    await send(link.token, `/v1/messages/${failed}`, {
      method: 'PATCH',
      body: { status: 'failed', error: 'Номер не в WhatsApp' },
    }),
    { id: failed, status: 'failed' },
  );
  assert.equal(row(failed).error_text, 'Номер не в WhatsApp');
});

test('PATCH чужого сообщения (другое подключение) → 404', async () => {
  const mine = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const theirs = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { dealId } = contactWithDeal();
  const id = sentFromCrm(theirs.id, dealId);
  await send(mine.token, `/v1/messages/${id}`, { method: 'PATCH', body: { status: 'read' }, status: 404 });
  await send(mine.token, '/v1/messages/99999999', { method: 'PATCH', body: { status: 'read' }, status: 404 });
  assert.equal(row(id).status, 'pending');
});

test('ключ без comms:write → 403; ключ comms:write на /api/v1/deals → 403', async () => {
  const leadsKey = await newKey(['leads:write', 'deals:read']);
  const { phone } = contactWithDeal();
  await send(leadsKey, '/v1/calls', { status: 403, body: call(null, { from: phone }) });
  await send(leadsKey, '/v1/channel-status', { status: 403, body: { channel: 'whatsapp', status: 'online' } });
  await send(leadsKey, '/v1/messages', { status: 403, body: { external_id: 'x', channel: 'whatsapp' } });
  await send(leadsKey, '/v1/messages/1', { method: 'PATCH', status: 403, body: { status: 'read' } });
  const link = await newLink();
  await send(link.token, '/v1/deals', { method: 'GET', status: 403 });
  await send(link.token, '/v1/pipelines', { method: 'GET', status: 403 });
  await send(null, '/v1/calls', { status: 401, body: call(null, { from: phone }) });
  // ключ comms:write без подключения
  const loose = await newKey(['comms:write']);
  await send(loose, '/v1/calls', { status: 403, body: call(null, { from: phone }) });
  await send(loose, '/v1/channel-status', { status: 403, body: { channel: 'whatsapp', status: 'online' } });
});

test('событие от выключенного подключения → 403', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp'], active: 0 });
  const { phone, dealId } = contactWithDeal();
  await send(link.token, '/v1/calls', { status: 403, body: call(link, { from: phone }) });
  await send(link.token, '/v1/messages', {
    status: 403,
    body: { external_id: 'off', channel: 'whatsapp', direction: 'incoming', peer: phone, text: 'x' },
  });
  const id = sentFromCrm(link.id, dealId);
  await send(link.token, `/v1/messages/${id}`, { method: 'PATCH', status: 403, body: { status: 'read' } });
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM deal_communications WHERE integration_id=? AND id<>?').pluck().get(link.id, id),
    0,
  );
});

test('тело события больше 64 КБ → 413', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone } = contactWithDeal();
  const body = {
    external_id: 'big',
    channel: 'whatsapp',
    direction: 'incoming',
    peer: phone,
    text: 'я'.repeat(40 * 1024),
  };
  await send(link.token, '/v1/messages', { status: 413, body });
  // меньше предела — принимается
  await send(link.token, '/v1/messages', { status: 201, body: { ...body, text: 'я'.repeat(16 * 1024) } });
});

test('личный ключ сотрудника на маршрутах мостика → 403, даже записанный в подключение', async () => {
  const personal = await admin.post('/me/keys', { kind: 'personal', name: uniq('Личный') }, 201);
  const { phone, dealId } = contactWithDeal();
  const message = { external_id: 'p-1', channel: 'whatsapp', direction: 'incoming', peer: phone, text: 'x' };
  // все маршруты отказывают; сообщение из CRM в подключении linkId не меняется
  const refused = async linkId => {
    await send(personal.token, '/v1/calls', { status: 403, body: call(null, { from: phone }) });
    await send(personal.token, '/v1/channel-status', { status: 403, body: { channel: 'whatsapp', status: 'online' } });
    await send(personal.token, '/v1/messages', { status: 403, body: message });
    const id = sentFromCrm(linkId, dealId);
    await send(personal.token, `/v1/messages/${id}`, { method: 'PATCH', status: 403, body: { status: 'read' } });
    assert.equal(row(id).status, 'pending');
    const rows = db.prepare('SELECT COUNT(*) FROM deal_communications WHERE integration_id=?').pluck().get(linkId);
    assert.equal(rows, 1, 'по личному ключу ничего не записано');
  };
  await refused((await newLink({ kind: 'messaging', channels: ['whatsapp'] })).id);
  // личный ключ, по ошибке записанный ключом подключения
  const linkOfPersonal = Number(
    db
      .prepare(
        "INSERT INTO integration_links (name,kind,channels_json,pipeline_id,api_key_id) VALUES (?,'messaging','[\"whatsapp\"]',?,?)",
      )
      .run(uniq('Подключение'), activeStage.pipeline_id, personal.id).lastInsertRowid,
  );
  await refused(linkOfPersonal);
});

test('PATCH external_id: номер сервиса у сообщения из CRM — reply_to и повтор POST находят ту же запись', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone, dealId } = contactWithDeal();
  const id = sentFromCrm(link.id, dealId);
  const patch = (body, status = 200) => send(link.token, `/v1/messages/${id}`, { method: 'PATCH', body, status });
  assert.deepEqual(await patch({ status: 'sent', external_id: 'wa-crm-1' }), { id, status: 'sent' });
  assert.equal(row(id).external_id, 'wa-crm-1');
  // уже записанный номер не меняется
  await patch({ external_id: 'wa-crm-other' });
  assert.equal(row(id).external_id, 'wa-crm-1');
  // ответ клиента цитатой на сообщение из CRM
  const reply = await send(link.token, '/v1/messages', {
    status: 201,
    body: {
      external_id: 'wa-in-1',
      channel: 'whatsapp',
      direction: 'incoming',
      peer: phone,
      text: 'Получил',
      reply_to: 'wa-crm-1',
    },
  });
  assert.equal(row(reply.id).reply_to_id, id);
  // мостик прислал то же сообщение событием POST: та же запись, статус поднят
  const again = await send(link.token, '/v1/messages', {
    body: {
      external_id: 'wa-crm-1',
      channel: 'whatsapp',
      direction: 'outgoing',
      peer: phone,
      text: 'Счёт',
      status: 'delivered',
    },
  });
  assert.equal(again.id, id);
  assert.equal(row(id).status, 'delivered');
  assert.equal(
    db
      .prepare('SELECT COUNT(*) FROM deal_communications WHERE external_id=? AND integration_id=?')
      .pluck()
      .get('wa-crm-1', link.id),
    1,
  );
  // номер, занятый другой записью подключения, — 409, запись без номера остаётся без него
  const second = sentFromCrm(link.id, dealId);
  await send(link.token, `/v1/messages/${second}`, { method: 'PATCH', body: { external_id: 'wa-in-1' }, status: 409 });
  assert.equal(row(second).external_id, null);
  // тот же номер в другом подключении не мешает
  const other = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const foreign = sentFromCrm(other.id, dealId);
  await send(other.token, `/v1/messages/${foreign}`, { method: 'PATCH', body: { external_id: 'wa-crm-1' } });
  assert.equal(row(foreign).external_id, 'wa-crm-1');
  // пустой PATCH — 400
  await patch({}, 400);
  // номер заняла строка, которую проверка не увидела (здесь её кладёт временный триггер прямо перед записью номера):
  // уникальный индекс — тот же 409, без 500
  const raced = sentFromCrm(link.id, dealId);
  db.exec(`CREATE TEMP TRIGGER race_external BEFORE UPDATE OF external_id ON deal_communications
    WHEN NEW.external_id='wa-race' BEGIN
      UPDATE deal_communications SET external_id='wa-race' WHERE id=${second};
    END`);
  try {
    const reply = await send(link.token, `/v1/messages/${raced}`, {
      method: 'PATCH',
      body: { external_id: 'wa-race' },
      status: 409,
    });
    assert.equal(reply.error, 'external_id уже занят другим событием подключения');
  } finally {
    db.exec('DROP TRIGGER race_external');
  }
  assert.equal(row(raced).external_id, null);
  assert.equal(row(second).external_id, null, 'транзакция откатилась целиком');
});

test('время события: больше 10 минут в будущем и ISO без пояса → 400', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone } = contactWithDeal();
  const soon = Math.floor(Date.now() / 1000) + 5 * 60;
  const late = Math.floor(Date.now() / 1000) + 11 * 60;
  for (const started_at of [
    late,
    String(late),
    new Date(late * 1000).toISOString(),
    '2026-12-01T10:00:00',
    '2026-12-01 10:00:00',
    '2026-12-01',
  ])
    await send(link.token, '/v1/calls', { status: 400, body: call(link, { from: phone, started_at }) });
  await send(link.token, '/v1/messages', {
    status: 400,
    body: { external_id: 'late', channel: 'whatsapp', direction: 'incoming', peer: phone, text: 'x', sent_at: late },
  });
  // часы мостика спешат на 5 минут — принимается; пояс +03:00 переводится в UTC
  await send(link.token, '/v1/calls', { status: 201, body: call(link, { from: phone, started_at: soon }) });
  const zoned = await send(link.token, '/v1/calls', {
    status: 201,
    body: call(link, { from: phone, started_at: '2026-12-01T12:30:00.250+03:00' }),
  });
  assert.equal(row(zoned.id).created_at, '2026-12-01 09:30:00');
});

test('исходящее сообщение с failed: текст ошибки в error_text', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const { phone } = contactWithDeal();
  const failed = await send(link.token, '/v1/messages', {
    status: 201,
    body: {
      external_id: 'wa-fail',
      channel: 'whatsapp',
      direction: 'outgoing',
      peer: phone,
      text: 'Не дошло',
      status: 'failed',
      error: 'Номер не в WhatsApp',
    },
  });
  assert.equal(row(failed.id).status, 'failed');
  assert.equal(row(failed.id).error_text, 'Номер не в WhatsApp');
  // у входящего и у удачного исходящего error не пишется
  const fine = await send(link.token, '/v1/messages', {
    status: 201,
    body: {
      external_id: 'wa-ok',
      channel: 'whatsapp',
      direction: 'outgoing',
      peer: phone,
      text: 'Ок',
      error: 'лишнее',
    },
  });
  assert.equal(row(fine.id).error_text, null);
});

// принятие заявки: звонки и сообщения заявки переходят в сделку той же транзакцией, собеседник мессенджера
// запоминается (channel_peers) — следующее сообщение от него ложится в сделку, а не в новую заявку
const acceptLead = async leadId => (await admin.post(`/inbox/${leadId}/accept`, { stage_id: activeStage.id })).deal_id;
const dealEvents = dealId => db.prepare('SELECT event FROM activity WHERE deal_id=? ORDER BY id').pluck().all(dealId);
const message = (channel, peer, fields = {}) => ({
  external_id: uniq('msg').replace(' ', '-'),
  channel,
  direction: 'incoming',
  peer,
  text: 'Здравствуйте',
  ...fields,
});

test('принятие заявки переносит её звонки и сообщения в сделку (deal_id задан, inbox_lead_id NULL)', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['whatsapp'] });
  const phone = newPhone();
  const missed = await send(link.token, '/v1/calls', {
    status: 201,
    body: call(link, { from: phone, status: 'missed' }),
  });
  const chat = await send(link.token, '/v1/messages', {
    status: 201,
    body: message('whatsapp', phone.replace(/\D/g, '') + '@c.us'),
  });
  assert.equal(chat.inbox_lead_id, missed.inbox_lead_id, 'звонок и сообщение с одного номера — одна заявка');
  const dealId = await acceptLead(missed.inbox_lead_id);
  const contactId = db.prepare('SELECT contact_id FROM deals WHERE id=?').pluck().get(dealId);
  assert.ok(contactId, 'контакт сделки заведён по номеру заявки');
  for (const id of [missed.id, chat.id]) {
    const moved = row(id);
    assert.equal(moved.deal_id, dealId);
    assert.equal(moved.inbox_lead_id, null);
    assert.equal(moved.contact_id, contactId);
  }
  assert.equal(row(chat.id).seen_at, null, 'непрочитанное сообщение остаётся новым и в сделке');
  assert.ok(dealEvents(dealId).includes('Перенесено из заявки звонков и сообщений: 2'), dealEvents(dealId).join(' | '));
  // следующий звонок с того же номера — сразу в сделку
  const next = await send(link.token, '/v1/calls', { status: 201, body: call(link, { from: phone }) });
  assert.deepEqual(next, { id: next.id, deal_id: dealId });
});

test('принятие записывает channel_peers для мессенджера без номера', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['telegram'] });
  const peer = `@newbie_${phoneSeq++}`;
  const first = await send(link.token, '/v1/messages', { status: 201, body: message('telegram', peer) });
  assert.ok(first.inbox_lead_id);
  const dealId = await acceptLead(first.inbox_lead_id);
  const contact = db
    .prepare('SELECT c.id,c.name FROM deals d JOIN contacts c ON c.id=d.contact_id WHERE d.id=?')
    .get(dealId);
  assert.ok(contact, 'у заявки из мессенджера без номера контакт заводится по собеседнику');
  assert.equal(contact.name, peer);
  assert.equal(
    db
      .prepare('SELECT contact_id FROM channel_peers WHERE integration_id=? AND channel=? AND peer=?')
      .pluck()
      .get(link.id, 'telegram', peer),
    contact.id,
  );
  assert.equal(row(first.id).deal_id, dealId);
  // второе сообщение того же собеседника — в сделку, новой заявки нет
  const leads = db.prepare('SELECT COUNT(*) FROM inbox_leads').pluck().get();
  const second = await send(link.token, '/v1/messages', { status: 201, body: message('telegram', peer) });
  assert.deepEqual(second, { id: second.id, deal_id: dealId });
  assert.equal(row(second.id).contact_id, contact.id);
  assert.equal(db.prepare('SELECT COUNT(*) FROM inbox_leads').pluck().get(), leads);
});

test('отклонение оставляет записи при заявке', async () => {
  const link = await newLink({ kind: 'messaging', channels: ['telegram'] });
  const peer = `@rejected_${phoneSeq++}`;
  const chat = await send(link.token, '/v1/messages', { status: 201, body: message('telegram', peer) });
  const callRow = await send(link.token, '/v1/calls', { status: 201, body: call(link, { from: newPhone() }) });
  for (const saved of [chat, callRow]) {
    assert.deepEqual(await admin.post(`/inbox/${saved.inbox_lead_id}/reject`, {}, 200), { ok: true });
    assert.equal(db.prepare('SELECT status FROM inbox_leads WHERE id=?').pluck().get(saved.inbox_lead_id), 'rejected');
    const kept = row(saved.id);
    assert.equal(kept.inbox_lead_id, saved.inbox_lead_id);
    assert.equal(kept.deal_id, null);
  }
  assert.equal(db.prepare('SELECT COUNT(*) FROM channel_peers WHERE integration_id=?').pluck().get(link.id), 0);
});

test('принятие заявки только с собеседником мессенджера без права contacts.create → 403, всё остаётся при заявке', async () => {
  const role = await admin.post(
    '/roles',
    {
      name: uniq('Без контактов'),
      kind: 'staff',
      deal_scope: 'all',
      pipeline_scope: 'all',
      rights: ['section.inbox', 'deals.create'],
    },
    201,
  );
  const credentials = { email: `${uniq('noc').replace(/\s/g, '')}@example.test`, password: 'member-password' };
  await admin.post('/users', { name: uniq('Без контактов'), ...credentials, role_id: role.id }, 201);
  const member = api.newClient();
  await member.logIn(credentials);
  const link = await newLink({ kind: 'messaging', channels: ['telegram'] });
  const peer = `@nocontact_${phoneSeq++}`;
  const chat = await send(link.token, '/v1/messages', { status: 201, body: message('telegram', peer) });
  const deals = db.prepare('SELECT COUNT(*) FROM deals').pluck().get();
  const answer = await member.post(`/inbox/${chat.inbox_lead_id}/accept`, { stage_id: activeStage.id }, 403);
  assert.equal(answer.error, 'Нет прав на создание контакта');
  assert.equal(db.prepare('SELECT status FROM inbox_leads WHERE id=?').pluck().get(chat.inbox_lead_id), 'pending');
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals').pluck().get(), deals);
  const kept = row(chat.id);
  assert.equal(kept.inbox_lead_id, chat.inbox_lead_id);
  assert.equal(kept.deal_id, null);
  assert.equal(db.prepare('SELECT COUNT(*) FROM channel_peers WHERE integration_id=?').pluck().get(link.id), 0);
});
