// Окно чата:
// разговоры сделки GET /api/deals/:id/conversations (вкладки окна: контакт, канал, счётчик новых), история одного
// разговора GET /api/deals/:id/communications?thread=…&before=… страницами, «прочитано»
// POST /api/deals/:id/conversations/:thread/seen — seen_at у новых входящих разговора для всех сотрудников сразу.
// Ответ из CRM («Написать») тоже гасит новые своего разговора. Карточки воронки несут новые (comms_unseen) — один
// запрос на страницу карточек по частичному индексу idx_deal_communications_unseen
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { startApi, uniq } from './api-harness.mjs';
import { keyPrefix, newKeyToken, sha256 } from '../server/integrations/api-keys.js';

// адрес вебхука подключения — на 127.0.0.1; доставки в тесте нет (обработчик очереди выключен)
process.env.TODAY_CRM_WEBHOOK_ALLOWED_HOSTS = '127.0.0.1';

const api = await startApi('comms-seen');
const { db, admin, owner, stages, base } = api;
const activeStage = stages.find(stage => stage.kind === 'active');
const live = await import('../server/comms/live.js');
const { UNSEEN_CARDS_SQL } = await import('../server/comms/chat.js');
const { oldToRights, roleForRights } = await import('../server/access/migrate.js');

// --- данные ---

// подключение переписки: ключ мостика (события по HTTP) и вебхук message.send («Написать» из CRM)
const hook = await admin.post(
  '/integrations/webhooks',
  { name: uniq('Мостик'), url: 'http://127.0.0.1:9/hook', events: ['message.send'] },
  201,
);
const token = newKeyToken();
const keyId = Number(
  db
    .prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json) VALUES (?,?,?,?)')
    .run(uniq('Ключ'), sha256(token), keyPrefix(token), JSON.stringify(['comms:write'])).lastInsertRowid,
);
const linkId = Number(
  db
    .prepare(
      'INSERT INTO integration_links (name,kind,channels_json,pipeline_id,api_key_id,webhook_endpoint_id) VALUES (?,?,?,?,?,?)',
    )
    .run(
      'ДемоЧат',
      'messaging',
      JSON.stringify([
        { code: 'whatsapp', title: 'WhatsApp' },
        { code: 'telegram', title: 'Telegram' },
      ]),
      activeStage.pipeline_id,
      keyId,
      hook.id,
    ).lastInsertRowid,
);

let phoneSeq = 3000;
const newPhone = () => `+7 916 333-${phoneSeq++}`;
function contactIn(dealId, phone = newPhone(), name = uniq('Контакт')) {
  const id = Number(db.prepare('INSERT INTO contacts (name,phone) VALUES (?,?)').run(name, phone).lastInsertRowid);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dealId, id);
  return { id, phone, name };
}
function dealOf(ownerId = owner.id) {
  const dealId = Number(
    db.prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)').run(uniq('Сделка'), activeStage.id, ownerId)
      .lastInsertRowid,
  );
  const contact = contactIn(dealId);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(contact.id, dealId);
  return { dealId, contact };
}

// сообщение мостика по HTTP в сделку: ответ { id, deal_id }
async function bridgeMessage(dealId, peer, { channel = 'whatsapp', text = 'Добрый день' } = {}) {
  const reply = await fetch(base + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      external_id: uniq('m').replace(' ', '-'),
      direction: 'incoming',
      channel,
      peer,
      text,
      deal_id: dealId,
    }),
  });
  assert.equal(reply.status, 201, await reply.clone().text());
  return reply.json();
}
const rowOf = id => db.prepare('SELECT * FROM deal_communications WHERE id=?').get(id);

const MEMBER_RIGHTS = oldToRights({
  role: 'member',
  deal_access: 'all',
  task_access: 'all',
  contact_access: 'all',
  company_access: 'all',
  permissions_json: '{}',
}).rights;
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
const first = await member('Первый');
const second = await member('Второй');
const ownOnly = await member('Только свои', { scope: 'own' });
const noNotes = await member('Без переписки', { drop: ['see.notes'] });
const noDetails = await member('Без контактов', { drop: ['see.contact_details'] });

// ключ разговора — из строки ленты (present кладёт thread каждой строке мессенджера)
async function threadOf(client, dealId, messageId) {
  const rows = await client.get(`/deals/${dealId}/communications`);
  return rows.find(row => row.id === messageId).thread;
}
const conversations = (client, dealId) => client.get(`/deals/${dealId}/conversations`);
const byThread = (list, thread) => list.conversations.find(item => item.thread === thread);

// --- разговоры сделки ---

test('разговоры сделки: вкладки по контакту и каналу, счётчик новых, последнее сообщение', async () => {
  const { dealId, contact } = dealOf();
  const oleg = contactIn(dealId, newPhone(), 'Олег Кедров');
  const a1 = await bridgeMessage(dealId, contact.phone, { text: 'Пришлите КП' });
  await bridgeMessage(dealId, contact.phone, { text: 'И счёт' });
  const b1 = await bridgeMessage(dealId, '@oleg_kedr', { channel: 'telegram', text: 'Добрый день' });
  db.prepare(
    "INSERT INTO channel_peers (integration_id,channel,peer,contact_id) VALUES (?,'telegram','@oleg_kedr',?)",
  ).run(linkId, oleg.id);
  db.prepare('UPDATE deal_communications SET contact_id=? WHERE id=?').run(oleg.id, b1.id);
  const threadA = await threadOf(first.client, dealId, a1.id);
  const threadB = await threadOf(first.client, dealId, b1.id);
  const list = await conversations(first.client, dealId);
  assert.equal(list.deal.id, dealId);
  assert.ok(list.deal.name && list.deal.stage_name);
  assert.equal(list.conversations.length, 2);
  // свежий разговор — первым
  assert.equal(list.conversations[0].thread, threadB);
  const a = byThread(list, threadA);
  assert.equal(a.channel, 'whatsapp');
  assert.equal(a.contact_id, contact.id);
  assert.equal(a.contact_name, contact.name);
  assert.equal(a.link_name, 'ДемоЧат');
  assert.equal(a.unseen, 2);
  assert.ok(a.oldest_unseen_at);
  assert.equal(a.last_text, 'И счёт');
  assert.equal(byThread(list, threadB).contact_id, oleg.id);
  // контакты для «+»: каналы и то, с кем переписка уже есть
  const ira = list.contacts.find(item => item.id === contact.id);
  assert.ok(ira.has_phone);
  assert.equal(ira.phone, contact.phone);
  assert.deepEqual(
    list.contacts.find(item => item.id === oleg.id).peers.map(peer => peer.channel),
    ['telegram'],
  );
  // без контактных данных номер собеседника и телефон контакта скрыты, ключ разговора тот же
  const hidden = await conversations(noDetails.client, dealId);
  assert.equal(byThread(hidden, threadA).peer, 'скрыто');
  assert.equal(hidden.contacts.find(item => item.id === contact.id).phone, '');
  assert.equal(hidden.contacts.find(item => item.id === contact.id).has_phone, true);
  // без see.notes переписки нет совсем
  assert.deepEqual((await conversations(noNotes.client, dealId)).conversations, []);
});

test('история разговора: фильтр thread, страницы X-Next-Before, чужой ключ — 404', async () => {
  const { dealId, contact } = dealOf();
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push((await bridgeMessage(dealId, contact.phone, { text: `А${i}` })).id);
  const other = await bridgeMessage(dealId, '@someone', { channel: 'telegram', text: 'Другой разговор' });
  const thread = await threadOf(first.client, dealId, ids[0]);
  const page = await first.client.raw(`/deals/${dealId}/communications?thread=${thread}&limit=5`);
  assert.equal(page.status, 200);
  const rows = await page.json();
  assert.deepEqual(
    rows.map(row => row.id),
    ids.slice(2).reverse(),
  );
  assert.ok(rows.every(row => row.thread === thread));
  const before = page.headers.get('X-Next-Before');
  assert.equal(Number(before), ids[2]);
  const rest = await first.client.get(`/deals/${dealId}/communications?thread=${thread}&before=${before}&limit=5`);
  assert.deepEqual(
    rest.map(row => row.id),
    [ids[1], ids[0]],
  );
  assert.ok(!rows.some(row => row.id === other.id));
  // выдуманный ключ и ключ чужой сделки — 404; ключ не того вида — 400
  await first.client.get(`/deals/${dealId}/communications?thread=AAAAAAAAAAAAAAAAAAAAAA`, 404);
  const foreign = dealOf();
  await first.client.get(`/deals/${foreign.dealId}/communications?thread=${thread}`, 404);
  await first.client.get(`/deals/${dealId}/communications?thread=${encodeURIComponent('../x')}`, 400);
});

// --- прочитано ---

test('seen гасит новые у всех сотрудников', async () => {
  const { dealId, contact } = dealOf();
  const a1 = await bridgeMessage(dealId, contact.phone, { text: 'Раз' });
  const a2 = await bridgeMessage(dealId, contact.phone, { text: 'Два' });
  const b1 = await bridgeMessage(dealId, '@other_peer', { channel: 'telegram', text: 'Другой' });
  const threadA = await threadOf(first.client, dealId, a1.id);
  const threadB = await threadOf(first.client, dealId, b1.id);
  assert.equal(byThread(await conversations(second.client, dealId), threadA).unseen, 2);
  const { last } = await first.client.get('/comms/wait');
  const answer = await first.client.post(`/deals/${dealId}/conversations/${threadA}/seen`, {});
  assert.deepEqual(answer, { ok: true, seen: 2 });
  assert.ok(rowOf(a1.id).seen_at && rowOf(a2.id).seen_at);
  assert.equal(rowOf(b1.id).seen_at, null);
  // у второго сотрудника счётчик тоже погас, другой разговор не тронут
  const after = await conversations(second.client, dealId);
  assert.equal(byThread(after, threadA).unseen, 0);
  assert.equal(byThread(after, threadB).unseen, 1);
  // ждущие запросы узнают о прочтении
  const wait = await second.client.get(`/comms/wait?after=${last}`);
  assert.ok(wait.events.some(event => event.what === 'seen' && event.deal_id === dealId));
  // повтор — без новых, без события
  assert.deepEqual(await first.client.post(`/deals/${dealId}/conversations/${threadA}/seen`, {}), {
    ok: true,
    seen: 0,
  });
  assert.equal(live.liveStats().ring > 0, true);
});

test('ответ из CRM гасит новые разговора', async () => {
  const { dealId, contact } = dealOf();
  // входящее с номером в другом написании: «+7 916 …» и исходящее «+7916…» — один разговор
  const incoming = await bridgeMessage(dealId, contact.phone, { text: 'Когда счёт?' });
  const telegram = await bridgeMessage(dealId, '@tg_peer', { channel: 'telegram', text: 'Привет' });
  const sent = await first.client.post(
    `/deals/${dealId}/messages`,
    { channel: 'whatsapp', contact_id: contact.id, text: 'Сегодня пришлю' },
    201,
  );
  assert.equal(sent.thread, await threadOf(first.client, dealId, incoming.id));
  // ключ разговора записан столбцом при записи: у сообщения мостика и у «Написать» (исправление 1)
  assert.equal(rowOf(incoming.id).conv_key, sent.thread);
  assert.equal(rowOf(sent.id).conv_key, sent.thread);
  assert.ok(rowOf(incoming.id).seen_at, 'ответ гасит входящее своего разговора');
  assert.equal(rowOf(telegram.id).seen_at, null, 'другой разговор остаётся новым');
});

test('без права видеть сделку seen — 404; без see.notes — 404; гостю и по ключу — нет', async () => {
  const { dealId, contact } = dealOf();
  const incoming = await bridgeMessage(dealId, contact.phone, { text: 'Здравствуйте' });
  const thread = await threadOf(first.client, dealId, incoming.id);
  await ownOnly.client.post(`/deals/${dealId}/conversations/${thread}/seen`, {}, 404);
  await ownOnly.client.get(`/deals/${dealId}/conversations`, 404);
  await noNotes.client.post(`/deals/${dealId}/conversations/${thread}/seen`, {}, 404);
  await first.client.post(`/deals/${dealId}/conversations/AAAAAAAAAAAAAAAAAAAAAA/seen`, {}, 404);
  await first.client.post(`/deals/${dealId}/conversations/${encodeURIComponent('a b')}/seen`, {}, 400);
  assert.equal(rowOf(incoming.id).seen_at, null);
});

// --- карточки воронки ---

test('счётчик карточек — один запрос на страницу, план SEARCH', async () => {
  const { dealId, contact } = dealOf();
  const quiet = dealOf();
  await bridgeMessage(dealId, contact.phone, { text: 'Первое' });
  await bridgeMessage(dealId, contact.phone, { text: 'Второе' });
  // запросы, выполненные сервером: у всех выражений better-sqlite3 общий прототип
  const probe = new Database(':memory:');
  const proto = Object.getPrototypeOf(probe.prepare('SELECT 1'));
  probe.close();
  const original = proto.all;
  let runs = 0;
  proto.all = function (...args) {
    if (this.source === UNSEEN_CARDS_SQL) runs++;
    return original.apply(this, args);
  };
  try {
    const board = await first.client.get(`/deals/board?pipeline_id=${activeStage.pipeline_id}&per=200`);
    assert.equal(runs, 1, 'доска: один запрос новых на все карточки');
    const cards = board.stages.flatMap(stage => stage.items);
    const card = cards.find(item => item.id === dealId);
    assert.equal(card.comms_unseen.count, 2);
    assert.equal(card.comms_unseen.channel, 'whatsapp');
    assert.ok(card.comms_unseen.oldest);
    assert.equal(cards.find(item => item.id === quiet.dealId).comms_unseen, null);
    runs = 0;
    const column = await first.client.get(
      `/deals?pipeline_id=${activeStage.pipeline_id}&stage_id=${activeStage.id}&order=board&limit=100&offset=0`,
    );
    assert.equal(runs, 1, 'страница колонки: один запрос новых');
    assert.equal(column.find(item => item.id === dealId).comms_unseen.count, 2);
  } finally {
    proto.all = original;
  }
  // без see.notes новых на карточке нет
  const hidden = await noNotes.client.get(
    `/deals?pipeline_id=${activeStage.pipeline_id}&stage_id=${activeStage.id}&order=board&limit=100&offset=0`,
  );
  assert.equal(hidden.find(item => item.id === dealId).comms_unseen, null);
  // план: частичный индекс новых по номеру сделки
  const plan = db
    .prepare('EXPLAIN QUERY PLAN ' + UNSEEN_CARDS_SQL)
    .all({ ids: JSON.stringify([dealId]) })
    .map(row => row.detail);
  assert.ok(
    plan.some(line => /^SEARCH \w+ USING (COVERING )?INDEX idx_deal_communications_unseen \(deal_id=\?\)/.test(line)),
    plan.join(' | '),
  );
  assert.ok(!plan.some(line => /^SCAN (?!json_each)/.test(line)), plan.join(' | '));
});

// --- карточка контакта (исправление 1) ---

test('карточка контакта: значки каналов — сделка разговора и новые; без see.notes — null', async () => {
  const { dealId, contact } = dealOf();
  const later = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)')
      .run(uniq('Сделка'), activeStage.id, owner.id).lastInsertRowid,
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(later, contact.id);
  const first1 = await bridgeMessage(dealId, contact.phone, { text: 'Раз' });
  await bridgeMessage(dealId, contact.phone, { text: 'Два' });
  await bridgeMessage(later, contact.phone, { text: 'Три' });
  const chats = async client => (await client.get(`/contacts/${contact.id}`)).comms_chat;
  // новые в двух сделках: окно откроется на самом раннем непрочитанном, счётчик — все новые канала
  assert.deepEqual(await chats(first.client), [{ channel: 'whatsapp', deal_id: dealId, unseen: 3 }]);
  const thread = await threadOf(first.client, dealId, first1.id);
  await first.client.post(`/deals/${dealId}/conversations/${thread}/seen`, {});
  assert.deepEqual(await chats(first.client), [{ channel: 'whatsapp', deal_id: later, unseen: 1 }]);
  const laterThread = await threadOf(
    first.client,
    later,
    (await first.client.get(`/deals/${later}/communications`))[0].id,
  );
  await first.client.post(`/deals/${later}/conversations/${laterThread}/seen`, {});
  // новых нет: сделка последнего сообщения
  assert.deepEqual(await chats(first.client), [{ channel: 'whatsapp', deal_id: later, unseen: 0 }]);
  // переписка — часть see.notes
  assert.equal(await chats(noNotes.client), null);
});
