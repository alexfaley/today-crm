import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { startApi } from './api-harness.mjs';

const { admin, db, owner, addMember, pipeline, stages } = await startApi('mailings');
const { roleForRights } = await import('../server/access/migrate.js');
const { mailingTick, DUE_SQL, NEXT_SQL } = await import('../server/comms/mailing-queue.js');
const { recipientsQuery, selectRecipients, OPT_OUT_SQL } = await import('../server/comms/mailing-recipients.js');
const { threadKey } = await import('../server/comms/thread-key.js');
const stage = stages.find(s => s.kind === 'active').id;
const time = Date.parse('2026-12-16T08:00:00Z');
const tick = (sec = 0) => mailingTick(new Date(time + sec * 1000));
const make = (code, fields = {}) =>
  admin.post(
    '/integrations/links',
    {
      kind: 'messaging',
      name: code,
      channels: [{ code, title: code }],
      pipeline_id: pipeline.id,
      url: 'https://bridge.example.test/send',
      ...fields,
    },
    201,
  );
const form = link => ({
  integration_id: link.id,
  channel: link.name,
  name: 'Новости',
  text: '{имя} · {менеджер} · {сделка}',
  pause_sec: 20,
});
const create = (link, extra = {}, who = admin) => who.post('/mailings', { ...form(link), ...extra }, 201);
const act = (id, action, status = 200, who = admin) => who.post('/mailings/' + id + '/' + action, {}, status);
const launch = async link => act((await create(link)).mailing.id, 'start');
const get = id => db.prepare('SELECT * FROM mailings WHERE id=?').get(id);
const result = (id, status) => db.prepare('UPDATE deal_communications SET status=? WHERE id=?').run(status, id);
let seq = 0;
function chat(
  link,
  {
    user = owner.id,
    peer = 'tg@' + ++seq,
    contact,
    direction = 'incoming',
    deleted = false,
    days = 0,
    tag = 'VIP',
    channel = link.name,
  } = {},
) {
  const contactId =
    contact || db.prepare("INSERT INTO contacts(name,owner_id) VALUES ('Анна',?)").run(user).lastInsertRowid;
  const deal = db
    .prepare("INSERT INTO deals(name,stage_id,owner_id,contact_id,tags,deleted_at) VALUES ('Счёт',?,?,?,?,?)")
    .run(stage, user, contactId, tag, deleted ? '2025-01-01' : null).lastInsertRowid;
  const key = threadKey(link.id, channel, peer);
  db.prepare(
    `INSERT INTO deal_communications (deal_id,kind,direction,source,integration_id,channel,peer,conv_key,body,created_at)
    VALUES (?,'message',?,'integration',?,?,?,?,'Текст',datetime('now',?))`,
  ).run(deal, direction, link.id, channel, peer, key, '-' + days + ' days');
  return { deal, key, contactId, peer, path: '/deals/' + deal + '/mailing-contact?thread=' + key };
}

test('только входящие живых видимых сделок, тот же аккаунт, фильтры, отказ и повторная проверка', async () => {
  const link = await make('eligible');
  const { user, client } = await addMember('Менеджер');
  // Редактор ролей запрещает сочетание настроек интеграций с узкой видимостью. Проверяем защиту и на старой роли.
  db.prepare('UPDATE users SET role_id=? WHERE id=?').run(
    roleForRights(db, ['settings.integrations', 'deals.edit', 'see.notes'], 'own'),
    user.id,
  );
  const mine = { user: user.id, days: 5 };
  const first = chat(link, mine);
  chat(link, { ...mine, direction: 'outgoing' });
  chat(link, { ...mine, deleted: true });
  chat(link, { ...mine, channel: 'foreign' });
  chat(link, { days: 5 });
  const prefs = await client.get(first.path);
  assert.equal(prefs.blocked, false);
  const block = blocked => client.put(first.path, { blocked, contact_id: first.contactId });
  await block(true);
  assert.equal((await create(link, {}, client)).count, 0);
  await block(false);
  chat(link, { ...mine, days: 8 });
  chat(link, { ...mine, days: 1 });
  chat(link, { ...mine, tag: 'VIP2' });
  const filters = {
    pipeline_id: pipeline.id,
    stage_id: stage,
    owner_id: user.id,
    tag: 'vip',
    min_days: 3,
    max_days: 6,
  };
  const { mailing, items, count } = await create(link, { filters }, client);
  assert.equal(count, 1);
  assert.deepEqual(items, [{ deal_id: first.deal, deal_name: 'Счёт', contact_name: 'Анна' }]);
  await act(mailing.id, 'start', 404);
  await act(mailing.id, 'start', 200, client);
  chat(link, mine);
  await block(true);
  assert.equal(tick(), undefined);
  assert.equal(get(mailing.id).skipped, 1);
  assert.equal(get(mailing.id).state, 'done');
});

test('нет загрузки списков, проверка полей, ролей, назначения, личного ключа и повторного запуска', async () => {
  const link = await make('rights'),
    { client, user } = await addMember('Другой');
  chat(link);
  for (const extra of [
    { recipients: [1] },
    { filters: { peer: '@client' } },
    { pause_sec: 19 },
    { start_time: '24:00' },
    { filters: { min_days: 4, max_days: 3 } },
  ])
    await admin.post('/mailings', { ...form(link), ...extra }, 400);
  await client.get('/mailings', 403);
  await client.post('/mailings', form(link), 403);
  const { mailing } = await create(link, { pause_sec: undefined });
  assert.deepEqual([mailing.pause_sec, mailing.start_time, mailing.end_time], [60, '10:00', '20:00']);
  const key = await admin.post('/me/keys', { kind: 'personal', name: 'Проверка' }, 201);
  const headers = { Authorization: 'Bearer ' + key.token };
  assert.equal((await admin.raw('/mailings/' + mailing.id + '/start', { method: 'POST', headers })).status, 403);
  const senders = sender_ids => admin.patch('/integrations/links/' + link.id, { sender_ids });
  await senders([user.id]);
  assert.ok(!(await admin.get('/mailings/accounts')).some(l => l.integration_id === link.id));
  await admin.post('/mailings', form(link), 403);
  await act(mailing.id, 'start', 403);
  await senders([]);
  await act(mailing.id, 'start');
  await act(mailing.id, 'start', 409);
  await act((await create(link)).mailing.id, 'start', 409);
  await senders([user.id]);
  await act(mailing.id, 'stop', 403);
  assert.equal(tick(), undefined);
  assert.equal(get(mailing.id).reason, 'access');
  await senders([]);
  await act(mailing.id, 'stop');
});

test('время Москвы, задержка, пауза, новый процесс, лимит до завтра, остановка, фиксация и сутки без повторов', async () => {
  const link = await make('schedule', { daily_limit: 1 });
  chat(link);
  chat(link);
  const item = chat(link);
  chat(link, { contact: item.contactId });
  const { id, total } = await launch(link);
  assert.equal(total, 3);
  chat(link);
  assert.equal(tick(-7200), undefined);
  assert.equal(get(id).reason, 'hours');
  const first = tick();
  assert.ok(first);
  assert.ok(get(id).next_ms >= time + 20000 && get(id).next_ms <= time + 30000);
  assert.equal(tick(2), undefined);
  const response = await admin.raw('/v1/messages/' + first, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + link.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'sent' }),
  });
  assert.equal(response.status, 200);
  assert.equal(get(id).sent, 1);
  await act(id, 'pause');
  assert.equal(tick(50), undefined);
  await act(id, 'resume');
  assert.equal(tick(60), undefined);
  assert.equal(get(id).reason, 'limit');
  assert.equal(get(id).next_ms, time + 23 * 3600000);
  assert.equal(selectRecipients({ user: owner }, get(id), time + 3600000).length, 3);
  assert.equal(tick(22 * 3600), undefined);
  execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
    import {db} from './server/index.js';
    import {mailingTick} from './server/comms/mailing-queue.js';
    if (!mailingTick(new Date(${time + 23 * 3600000}))) process.exitCode=1;
    db.close();`,
  ]);
  const rows = db
    .prepare('SELECT message_id,conv_key FROM mailing_recipients WHERE mailing_id=? AND message_id IS NOT NULL')
    .all(id);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].conv_key, rows[1].conv_key);
  await act(id, 'stop');
  result(rows[1].message_id, 'sent');
  assert.equal(tick(48 * 3600), undefined);
  assert.equal(get(id).state, 'stopped');
  await act(id, 'resume', 409);
});

test('метка только в ленте, автор, подстановки, повтор, ошибки мостика и вебхука останавливают серию на пятой', async () => {
  const link = await make('failures');
  for (let i = 0; i < 6; i++) chat(link);
  const { id } = await launch(link);
  const message = tick();
  const row = db.prepare('SELECT * FROM deal_communications WHERE id=?').get(message);
  assert.equal(row.subject, 'mailing');
  assert.equal(row.user_id, owner.id);
  assert.equal(row.status, 'pending');
  assert.equal(row.body, 'Анна · Owner · Счёт');
  const payload = () =>
    JSON.parse(
      db
        .prepare("SELECT payload_json FROM webhook_events WHERE event_type='message.send' ORDER BY id DESC LIMIT 1")
        .pluck()
        .get(),
    );
  const sent = payload();
  assert.equal(sent.text, row.body);
  assert.equal(sent.manager.id, owner.id);
  assert.equal(sent.to, row.peer);
  assert.ok(!('subject' in sent));
  result(message, 'failed');
  await admin.post('/deals/' + row.deal_id + '/communications/' + message + '/retry', {});
  assert.deepEqual(payload(), sent);
  result(message, 'sent');
  assert.equal(get(id).errors, 0);
  for (let i = 1; i <= 5; i++) {
    const current = tick(i * 31);
    assert.ok(current);
    if (i === 2)
      db.prepare(
        "UPDATE webhook_deliveries SET status='failed' WHERE event_id=(SELECT event_id FROM mailing_recipients WHERE message_id=?)",
      ).run(current);
    else result(current, 'failed');
  }
  assert.equal(get(id).errors, 5);
  assert.equal(get(id).state, 'paused');
  assert.equal(get(id).reason, 'errors');
  assert.equal(tick(300), undefined);
  await act(id, 'stop');
});

test('состояние аккаунта, отсутствие связи и повторный вход', async () => {
  const link = await make('offline');
  chat(link);
  const { id } = await launch(link);
  for (const status of ['offline', 'reauth', 'online']) {
    db.prepare(`UPDATE integration_links SET channels_json=? WHERE id=?`).run(
      JSON.stringify([{ code: link.name, status, status_at: '2026-12-16 07:45:00' }]),
      link.id,
    );
    assert.equal(tick(), undefined);
    assert.equal(get(id).reason, status === 'reauth' ? status : 'offline');
    await act(id, 'resume');
  }
  await act(id, 'stop');
});

test('один клиент в двух аккаунтах, сутки с момента отправки, отбор на старте и повторная проверка', async () => {
  const first = await make('contact1'),
    second = await make('contact2');
  const item = chat(first);
  chat(second, { contact: item.contactId });
  const a = await launch(first);
  const b = await launch(second);
  const sent = tick();
  assert.ok(sent);
  assert.equal(tick(), undefined);
  assert.equal(get(b.id).skipped, 1);
  result(sent, 'sent');
  assert.equal(get(a.id).state, 'done');
  assert.equal(selectRecipients({ user: owner }, b, time + 86400000 - 1).length, 0);
  assert.equal(selectRecipients({ user: owner }, b, time + 86400000).length, 1);
});

test('правка только в черновике, удаление входящего и сделки, отложенная доставка и откат при сбое', async () => {
  const link = await make('draft');
  chat(link);
  chat(link);
  const stale = chat(link);
  const removed = chat(link);
  const { mailing } = await create(link);
  const path = '/mailings/' + mailing.id;
  const changed = await admin.put(path, { ...form(link), name: 'Новый текст' });
  assert.equal(changed.mailing.name, 'Новый текст');
  await act(mailing.id, 'start');
  await admin.put(path, form(link), 409);
  db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(removed.deal);
  db.prepare('DELETE FROM deal_communications WHERE deal_id=?').run(stale.deal);
  assert.equal(tick(), undefined);
  assert.equal(tick(1), undefined);
  assert.equal(get(mailing.id).skipped, 2);
  db.exec(`CREATE TEMP TRIGGER fail_mailing BEFORE INSERT ON webhook_events
    WHEN NEW.event_type='message.send' BEGIN SELECT RAISE(ABORT,'тест отката'); END`);
  try {
    assert.throws(() => tick(2), /тест отката/);
  } finally {
    db.exec('DROP TRIGGER fail_mailing');
  }
  assert.equal(db.prepare('SELECT sent FROM messenger_daily WHERE integration_id=?').get(link.id), undefined);
  assert.equal(
    db.prepare("SELECT id FROM deal_communications WHERE integration_id=? AND subject='mailing'").get(link.id),
    undefined,
  );
  const sent = tick(3);
  assert.ok(sent);
  assert.equal(tick(60), undefined);
  assert.equal(get(mailing.id).reason, 'pending');
  result(sent, 'sent');
  const next = tick(66);
  assert.ok(next);
  assert.equal(tick(1900), undefined);
  assert.equal(get(mailing.id).reason, 'timeout');
  await act(mailing.id, 'stop');
});

test('2 000 уникальных получателей, первые 20, страницы и планы индексов', async () => {
  const link = await make('large');
  db.transaction(() => {
    for (let i = 0; i < 2003; i++) chat(link);
  })();
  const last = chat(link);
  chat(link, { peer: last.peer });
  const { mailing, count, items } = await create(link);
  assert.equal(count, 2000);
  assert.equal(items.length, 20);
  await act(mailing.id, 'start');
  const url = '/mailings/' + mailing.id + '/recipients?limit=30';
  const page = await admin.raw(url);
  assert.equal(page.headers.get('x-total-count'), '2000');
  assert.equal(page.headers.get('x-next-offset'), '30');
  assert.equal((await page.json()).length, 30);
  assert.equal((await admin.get(url + '&offset=1998')).length, 2);
  const req = { user: owner };
  for (const { sql, params } of [
    recipientsQuery(req, mailing, time),
    recipientsQuery(req, mailing, time, { deal_id: last.deal, conv_key: last.key, contact_id: last.contactId }),
    { sql: OPT_OUT_SQL, params: { deal: last.deal, thread: last.key } },
    { sql: DUE_SQL, params: [time] },
    { sql: NEXT_SQL, params: [mailing.id, 'waiting'] },
  ]) {
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(params)
      .map(r => r.detail)
      .join('\n');
    assert.doesNotMatch(plan, /SCAN |TEMP B-TREE/);
    assert.match(plan, /SEARCH /);
  }
  await act(mailing.id, 'stop');
});
