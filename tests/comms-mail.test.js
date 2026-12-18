// Почта через мостик: POST /api/v1/messages с channel 'email' по ключу
// подключения почты, вложения письма POST /api/v1/messages/:id/files, письмо из CRM POST /api/deals/:id/messages
// (событие message.send мостику ящика) и итог PATCH /api/v1/messages/:id. Отсев рассылок и автоответов, личный ящик
// не сохраняет письма людей не из CRM, ответ в цепочку ложится в её сделку, адреса без контактных данных скрыты
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createRequire } from 'node:module';
import { startApi, uniq } from './api-harness.mjs';
import { keyPrefix, newKeyToken, sha256 } from '../server/integrations/api-keys.js';

const { PNG } = createRequire(import.meta.url)('../vendor/pngjs-7.0.0/lib/png.js');

process.env.TODAY_CRM_WEBHOOK_ALLOWED_HOSTS = '127.0.0.1';
process.env.TODAY_CRM_WEBHOOK_WORKER = '1';
process.env.TODAY_CRM_WEBHOOK_TICK = '0';

const api = await startApi('comms-mail');
const { db, admin, owner, stages } = api;
const activeStage = stages.find(stage => stage.kind === 'active');
const { oldToRights, roleForRights } = await import('../server/access/migrate.js');

// --- приёмник вебхуков мостика ---
const received = [];
const receiver = createServer(async (req, res) => {
  const parts = [];
  for await (const part of req) parts.push(part);
  received.push({ path: req.url, body: JSON.parse(Buffer.concat(parts).toString() || 'null') });
  res.writeHead(204).end();
});
const port = await new Promise(ready => receiver.listen(0, '127.0.0.1', () => ready(receiver.address().port)));
after(async () => {
  receiver.closeAllConnections();
  await new Promise(closed => receiver.close(closed));
});
const sleep = ms => new Promise(wake => setTimeout(wake, ms));
async function delivered(path, id) {
  for (const deadline = Date.now() + 3000; Date.now() < deadline; await sleep(10)) {
    const hit = received.find(item => item.path === path && item.body?.data?.id === id);
    if (hit) return hit.body.data;
  }
  throw new Error('событие не дошло до мостика');
}

// --- подключения почты ---
let hookSeq = 0;
// ящик со своим ключом comms:write и вебхуком message.send на приёмник
async function mailbox({
  address = `sales-${hookSeq + 1}@firma.test`,
  personal = 0,
  owner: ownerId = null,
  inbox = 1,
} = {}) {
  const path = `/mail-${++hookSeq}`;
  const hook = await admin.post(
    '/integrations/webhooks',
    { name: uniq('Мостик почты'), url: `http://127.0.0.1:${port}${path}`, events: ['message.send'] },
    201,
  );
  const token = newKeyToken();
  const keyId = Number(
    db
      .prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json) VALUES (?,?,?,?)')
      .run(uniq('Ключ'), sha256(token), keyPrefix(token), '["comms:write"]').lastInsertRowid,
  );
  const id = Number(
    db
      .prepare(
        `INSERT INTO integration_links (name,kind,channels_json,pipeline_id,webhook_endpoint_id,api_key_id,mailbox,
          mail_personal,mail_owner_id,mail_inbox) VALUES (?,'mail',?,?,?,?,?,?,?,?)`,
      )
      .run(
        uniq('Почта'),
        JSON.stringify([{ code: 'email', title: 'Почта' }]),
        activeStage.pipeline_id,
        hook.id,
        keyId,
        address,
        personal,
        ownerId,
        inbox,
      ).lastInsertRowid,
  );
  return { id, token, address, path };
}
// поверх запросов по ключу: статус проверяется, ответ — JSON
async function send(token, path, { method = 'POST', body, status = 200, headers = {}, raw } = {}) {
  const reply = await admin.raw(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await reply.text();
  assert.equal(reply.status, status, `${method} ${path}: ${text}`);
  return text ? JSON.parse(text) : null;
}
let seq = 0;
const mid = () => `m${++seq}.${Date.now()}@mail.client.test`;
const letter = (box, fields = {}) => ({
  channel: 'email',
  direction: 'incoming',
  message_id: mid(),
  to: [box.address],
  subject: 'Коммерческое предложение',
  text: 'Добрый день! Пришлите счёт.',
  ...fields,
});
const mail = (box, fields, status = 201) => send(box.token, '/v1/messages', { body: letter(box, fields), status });

// контакт с почтой и открытая сделка с ним
let mailSeq = 0;
function contactWithDeal(email = `client${++mailSeq}.${Date.now()}@client.test`) {
  const contactId = Number(
    db.prepare('INSERT INTO contacts (name,email) VALUES (?,?)').run(uniq('Ирина'), email).lastInsertRowid,
  );
  const dealId = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,contact_id,owner_id) VALUES (?,?,?,?)')
      .run(uniq('Сделка'), activeStage.id, contactId, owner.id).lastInsertRowid,
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dealId, contactId);
  return { email, contactId, dealId };
}
const row = id => db.prepare('SELECT * FROM deal_communications WHERE id=?').get(id);
const mailCount = () => db.prepare("SELECT COUNT(*) FROM deal_communications WHERE kind='email'").pluck().get();
const leadCount = () => db.prepare('SELECT COUNT(*) FROM inbox_leads').pluck().get();

const MEMBER_RIGHTS = oldToRights({
  role: 'member',
  deal_access: 'all',
  task_access: 'all',
  contact_access: 'all',
  company_access: 'all',
  permissions_json: '{}',
}).rights;
async function member(drop = []) {
  const roleId = roleForRights(
    db,
    MEMBER_RIGHTS.filter(code => !drop.includes(code)),
    'all',
  );
  const credentials = { email: `${uniq('m').replace(/\s/g, '')}@example.test`, password: 'member-passphrase-1' };
  const user = await admin.post('/users', { name: uniq('Менеджер'), ...credentials, role_id: roleId }, 201);
  const client = api.newClient();
  await client.logIn(credentials);
  return { user, client };
}
async function post(client, path, body) {
  const reply = await client.raw(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: reply.status, data: await reply.json() };
}

const shared = await mailbox({ address: 'sales@firma.test' });

test('письмо от контакта CRM: строка ленты сделки, цепочка, поля письма', async () => {
  const { email, contactId, dealId } = contactWithDeal();
  const id = mid();
  const answer = await mail(shared, {
    message_id: `<${id}>`,
    from: `Ирина Петрова <${email.toUpperCase()}>`,
    cc: ['Олег <oleg@client.test>'],
    sent_at: '2026-12-01T10:00:00+03:00',
    headers: { 'Auto-Submitted': 'no' },
  });
  assert.deepEqual(Object.keys(answer).sort(), ['deal_id', 'id']);
  assert.equal(answer.deal_id, dealId);
  const saved = row(answer.id);
  assert.equal(saved.kind, 'email');
  assert.equal(saved.channel, 'email');
  assert.equal(saved.direction, 'incoming');
  assert.equal(saved.subject, 'Коммерческое предложение');
  assert.equal(saved.body, 'Добрый день! Пришлите счёт.');
  assert.equal(saved.external_id, id);
  assert.equal(saved.thread_key, id);
  assert.equal(saved.contact_id, contactId);
  assert.equal(saved.peer, email);
  assert.equal(saved.seen_at, null, 'входящее письмо — новое');
  assert.equal(saved.created_at, '2026-12-01 07:00:00');
  assert.ok(saved.conv_key, 'вкладка «Почта» окна чата');
  const meta = JSON.parse(saved.meta_json);
  assert.deepEqual(meta.from, { name: 'Ирина Петрова', address: email });
  assert.deepEqual(meta.cc, [{ name: 'Олег', address: 'oleg@client.test' }]);
  // повтор того же письма — та же строка
  const again = await mail(shared, { message_id: id, from: email }, 200);
  assert.equal(again.id, answer.id);
});

test('рассылки, автоответы и no-reply не сохраняются: 202 { ignored }', async () => {
  const { email } = contactWithDeal();
  const before = mailCount();
  const cases = [
    [{ headers: { 'List-Id': '<news.client.test>' } }, 'list'],
    [{ headers: { 'auto-submitted': 'auto-replied' } }, 'auto'],
    [{ headers: { Precedence: 'bulk' } }, 'bulk'],
    [{ headers: { Precedence: 'junk' } }, 'bulk'],
    [{ from: 'no-reply@client.test' }, 'noreply'],
    [{ from: 'MAILER-DAEMON@client.test' }, 'noreply'],
  ];
  for (const [fields, reason] of cases) {
    const answer = await mail(shared, { from: email, ...fields }, 202);
    assert.deepEqual(answer, { ignored: reason }, JSON.stringify(fields));
  }
  assert.equal(mailCount(), before);
});

test('личный ящик: письмо человека не из CRM не сохраняется, контакта CRM — сохраняется', async () => {
  const box = await mailbox({ address: 'ivan@firma.test', personal: 1, owner: owner.id });
  const before = [mailCount(), leadCount()];
  assert.deepEqual(await mail(box, { from: 'friend@private.test', subject: 'Шашлыки в субботу' }, 202), {
    ignored: 'unknown',
  });
  // своё письмо из «Отправленных» незнакомцу — тоже нет
  assert.deepEqual(await mail(box, { direction: 'outgoing', from: box.address, to: ['friend@private.test'] }, 202), {
    ignored: 'unknown',
  });
  assert.deepEqual([mailCount(), leadCount()], before, 'ни письма, ни заявки');
  const { email, dealId } = contactWithDeal();
  const saved = await mail(box, { from: email });
  assert.equal(saved.deal_id, dealId);
  // исходящее из личного ящика контакту — автор письма хозяин ящика
  const out = await mail(box, { direction: 'outgoing', from: box.address, to: [email] });
  assert.equal(row(out.id).user_id, owner.id);
  assert.equal(row(out.id).status, 'sent');
});

test('общий ящик: незнакомый адрес — заявка «Входящих» (или ничего, если галочка снята)', async () => {
  const answer = await mail(shared, { from: 'Новый клиент <new.client@unknown.test>', subject: 'Запрос' });
  assert.ok(answer.inbox_lead_id);
  const lead = db.prepare('SELECT * FROM inbox_leads WHERE id=?').get(answer.inbox_lead_id);
  assert.match(lead.title, /^Письмо: new\.client@unknown\.test/);
  assert.equal(lead.email, 'new.client@unknown.test');
  // следующее письмо того же человека — в ту же заявку
  const next = await mail(shared, { from: 'new.client@unknown.test' });
  assert.equal(next.inbox_lead_id, answer.inbox_lead_id);
  const closed = await mailbox({ address: 'info@firma.test', inbox: 0 });
  assert.deepEqual(await mail(closed, { from: 'other@unknown.test' }, 202), { ignored: 'unknown' });
});

test('ответ в цепочку ложится в её сделку, даже с другого адреса и от контакта другой сделки', async () => {
  const first = contactWithDeal();
  const second = contactWithDeal();
  const root = mid();
  const opened = await mail(shared, { message_id: root, from: first.email });
  assert.equal(opened.deal_id, first.dealId);
  // контакт сменил адрес (новый адрес CRM не знает)
  const moved = await mail(shared, { from: 'irina.new@other.test', in_reply_to: root, references: `<${root}>` });
  assert.equal(moved.deal_id, first.dealId);
  assert.equal(row(moved.id).thread_key, root);
  assert.equal(row(moved.id).reply_to_id, opened.id);
  // отвечает контакт другой сделки — цепочка главнее
  const other = await mail(shared, { from: second.email, references: [root, 'lost@x.test'] });
  assert.equal(other.deal_id, first.dealId);
  assert.equal(row(other.id).contact_id, second.contactId);
  // в личном ящике цепочка тоже главнее незнакомого адреса
  const box = await mailbox({ address: 'anna@firma.test', personal: 1, owner: owner.id });
  const own = mid();
  await mail(box, { message_id: own, from: first.email });
  const reply = await mail(box, { from: 'irina.home@other.test', in_reply_to: own });
  assert.equal(reply.deal_id, first.dealId);
});

test('входящее с адресом ящика в From: входящее, фильтры работают, хозяину личного ящика не приписывается', async () => {
  // направление решает папка, где мостик взял письмо (tools/bridge-mail): From подделать может кто угодно
  const { email, dealId } = contactWithDeal();
  assert.deepEqual(
    await mail(shared, { from: shared.address, cc: [email], headers: { 'List-Id': '<promo.evil.test>' } }, 202),
    { ignored: 'list' },
  );
  const root = mid();
  await mail(shared, { message_id: root, from: email });
  const forged = await mail(shared, { from: `Отдел продаж <${shared.address}>`, in_reply_to: root });
  assert.equal(forged.deal_id, dealId);
  assert.equal(row(forged.id).direction, 'incoming');
  assert.equal(row(forged.id).user_id, null);
  const box = await mailbox({ address: 'olga@firma.test', personal: 1, owner: owner.id });
  const before = mailCount();
  assert.deepEqual(await mail(box, { from: box.address, to: [box.address], cc: [email] }, 202), { ignored: 'unknown' });
  assert.equal(mailCount(), before);
});

test('текст письма: HTML без разметки, скрипты и стили выброшены', async () => {
  const { email } = contactWithDeal();
  const answer = await mail(shared, {
    from: email,
    text: '',
    html: '<html><head><style>p{color:red}</style><script>alert(1)</script></head><body><p>Цена&nbsp;&mdash; 100&#8381;</p><p>Ок<br>Спасибо &lt;b&gt;</p><img src=x onerror=alert(2)></body></html>',
  });
  assert.equal(row(answer.id).body, 'Цена — 100₽\nОк\nСпасибо <b>');
});

test('проверка события: канал, номер письма, адреса', async () => {
  const { email } = contactWithDeal();
  await mail(shared, { message_id: '' }, 400);
  await mail(shared, { from: 'не адрес' }, 400);
  await mail(shared, { from: email, to: ['a@b.test', 'плохой'] }, 400);
  await mail(shared, { from: email, direction: 'outgoing', status: 'delivered' }, 400);
  await mail(shared, { from: email, channel: 'whatsapp' }, 400);
  // письмо в подключение мессенджера — 400
  const token = newKeyToken();
  const keyId = Number(
    db
      .prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json) VALUES (?,?,?,?)')
      .run(uniq('Ключ'), sha256(token), keyPrefix(token), '["comms:write"]').lastInsertRowid,
  );
  db.prepare("INSERT INTO integration_links (name,kind,channels_json,api_key_id) VALUES (?,'messaging',?,?)").run(
    uniq('Чат'),
    JSON.stringify([{ code: 'whatsapp', title: 'WhatsApp' }]),
    keyId,
  );
  await send(token, '/v1/messages', { body: letter(shared, { from: email }), status: 400 });
});

// --- вложения ---

const upload = (box, id, name, content, type = 'application/pdf') =>
  admin.raw(`/v1/messages/${id}/files`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${box.token}`,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(name),
      'X-File-Type': type,
    },
    body: Buffer.from(content),
  });

test('вложения письма: файл сделки, имя без пути, повтор — тот же файл, чужое письмо — 404', async () => {
  const { email, dealId } = contactWithDeal();
  const { id } = await mail(shared, { from: email });
  const first = await upload(shared, id, '../../etc/Счёт №5.pdf', '%PDF-1.4 счёт');
  assert.equal(first.status, 201);
  const file = await first.json();
  assert.equal(file.filename, 'Счёт №5.pdf');
  const stored = db.prepare('SELECT * FROM attachments WHERE id=?').get(file.id);
  assert.equal(stored.entity_type, 'deal');
  assert.equal(stored.entity_id, dealId);
  assert.doesNotMatch(stored.stored_name, /[./\\]/);
  assert.deepEqual(JSON.parse(row(id).attachments_json), [file.id]);
  const again = await upload(shared, id, 'Счёт №5.pdf', '%PDF-1.4 счёт');
  assert.equal(again.status, 200);
  assert.equal((await again.json()).id, file.id);
  // HTML-файл ложится файлом для скачивания, показать его как страницу нельзя
  const page = await upload(shared, id, 'page.html', '<script>alert(1)</script>', 'text/html');
  assert.equal(page.status, 201);
  assert.equal(
    db
      .prepare('SELECT mime_type FROM attachments WHERE id=?')
      .pluck()
      .get((await page.json()).id),
    'application/octet-stream',
  );
  assert.equal((await upload(shared, id, 'пусто.txt', '')).status, 400);
  assert.equal((await upload(shared, id, '', 'x')).status, 400);
  // письмо другого ящика — как несуществующее
  const other = await mailbox({ address: 'other-box@firma.test' });
  assert.equal((await upload(other, id, 'a.txt', 'x')).status, 404);
  assert.equal((await upload(shared, 99999999, 'a.txt', 'x')).status, 404);
  // лента карточки показывает файл письма
  const card = await admin.get(`/deals/${dealId}`);
  const entry = card.communications.find(item => item.id === id);
  assert.equal(entry.attachments.length, 2);
});

test('вложения письма: повтор той же картинки после пересохранения — тот же файл, без второй копии', async () => {
  // PNG и JPEG пересохраняются (server/upload-store.js), размер хранимого файла другой — повтор мостика узнаётся
  // по сырому файлу
  const { email } = contactWithDeal();
  const { id } = await mail(shared, { from: email });
  // несжатый PNG: после пересохранения он меньше
  const picture = new PNG({ width: 24, height: 24 });
  picture.data.fill(200);
  const png = PNG.sync.write(picture, { deflateLevel: 0 });
  const first = await upload(shared, id, 'фото.png', png, 'image/png');
  assert.equal(first.status, 201);
  const file = await first.json();
  const again = await upload(shared, id, 'фото.png', png, 'image/png');
  assert.equal(again.status, 200);
  assert.equal((await again.json()).id, file.id);
  assert.deepEqual(JSON.parse(row(id).attachments_json), [file.id]);
  assert.notEqual(db.prepare('SELECT byte_size FROM attachments WHERE id=?').pluck().get(file.id), png.length);
  // другая картинка с тем же именем — новый файл
  picture.data.fill(100);
  const other = PNG.sync.write(picture, { deflateLevel: 0 });
  const second = await upload(shared, id, 'фото.png', other, 'image/png');
  assert.equal(second.status, 201);
  assert.equal(JSON.parse(row(id).attachments_json).length, 2);
});

// файлы, легшие до отпечатков (raw_files в meta_json нет), повтор старого письма не задваивает:
// сверка по имени и размеру, у пересохранённой картинки — по имени; совпавшему файлу отпечаток дописывается
test('вложения письма: файл без отпечатка — повтор узнаётся по имени и размеру, отпечаток дописывается', async () => {
  const { email } = contactWithDeal();
  const { id } = await mail(shared, { from: email });
  const picture = new PNG({ width: 24, height: 24 });
  picture.data.fill(150);
  const png = PNG.sync.write(picture, { deflateLevel: 0 });
  const pdf = (await (await upload(shared, id, 'Счёт.pdf', '%PDF-1.4 счёт')).json()).id;
  const photo = (await (await upload(shared, id, 'фото.png', png, 'image/png')).json()).id;
  // как до отпечатков: в письме только номера файлов
  db.prepare("UPDATE deal_communications SET meta_json=json_remove(meta_json,'$.raw_files') WHERE id=?").run(id);
  const again = await upload(shared, id, 'Счёт.pdf', '%PDF-1.4 счёт');
  assert.equal(again.status, 200);
  assert.equal((await again.json()).id, pdf);
  const photoAgain = await upload(shared, id, 'фото.png', png, 'image/png');
  assert.equal(photoAgain.status, 200);
  assert.equal((await photoAgain.json()).id, photo);
  assert.deepEqual(JSON.parse(row(id).attachments_json), [pdf, photo]);
  assert.equal(Object.keys(JSON.parse(row(id).meta_json).raw_files).length, 2, 'отпечатки дописаны');
  // тот же файл с другим содержимым и размером — новый
  const changed = await upload(shared, id, 'Счёт.pdf', '%PDF-1.4 исправленный счёт');
  assert.equal(changed.status, 201);
  assert.equal(JSON.parse(row(id).attachments_json).length, 3);
});

test('вложения письма: заявка «Входящих» — 409, больше 15 МБ — 413, больше 20 файлов — 400', async () => {
  const lead = await mail(shared, { from: `stranger${Date.now()}@unknown.test` });
  assert.ok(lead.inbox_lead_id);
  assert.equal((await upload(shared, lead.id, 'a.pdf', 'x')).status, 409);
  const { email } = contactWithDeal();
  const { id } = await mail(shared, { from: email });
  const big = await upload(shared, id, 'big.bin', Buffer.alloc(15 * 1024 * 1024 + 10));
  assert.equal(big.status, 413);
  assert.match((await big.json()).error, /15 МБ/);
  for (let n = 0; n < 20; n += 1) assert.equal((await upload(shared, id, `f${n}.txt`, `файл ${n}`)).status, 201);
  assert.equal((await upload(shared, id, 'f20.txt', 'лишний')).status, 400);
});

// письмо сделки в корзине — файлу некуда лечь, 404, файл не сохраняется. Проверка
// после очистки картинки идёт тем же запросом MAIL_ROW_SQL, что и первая
test('вложения письма: сделка в корзине — 404, файл не ложится', async () => {
  const { email, dealId } = contactWithDeal();
  const { id } = await mail(shared, { from: email });
  db.prepare("UPDATE deals SET deleted_at=datetime('now') WHERE id=?").run(dealId);
  const files = () =>
    db.prepare("SELECT COUNT(*) FROM attachments WHERE entity_type='deal' AND entity_id=?").pluck().get(dealId);
  const reply = await upload(shared, id, 'a.pdf', '%PDF-1.4');
  assert.equal(reply.status, 404);
  assert.equal(files(), 0);
  db.prepare('UPDATE deals SET deleted_at=NULL WHERE id=?').run(dealId);
  assert.equal(
    (await upload(shared, id, 'a.pdf', '%PDF-1.4')).status,
    201,
    'сделка из корзины вернулась — файл ложится',
  );
  assert.equal(files(), 1);
});

// файлов больше 1 МБ в памяти одновременно — не больше трёх на маршрут, четвёртый — 429
// с Retry-After до чтения тела; маленькие идут; место освобождается с ответом
test('вложения письма: не больше трёх больших тел сразу, лишнему — 429 с Retry-After', async () => {
  const { BIG_BODIES_MAX, BIG_BODY_BYTES, BIG_BODY_RETRY_SEC } = await import('../server/comms/mail-files.js');
  const { email } = contactWithDeal();
  const { id } = await mail(shared, { from: email });
  const size = BIG_BODY_BYTES * 2;
  // большой файл, который грузится медленно: заголовки и первый байт, остальное — по команде
  const slow = name => {
    const req = httpRequest(`${api.base}/v1/messages/${id}/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${shared.token}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(size),
        'X-File-Name': encodeURIComponent(name),
        'X-File-Type': 'application/octet-stream',
      },
    });
    const done = new Promise((resolve, reject) => {
      req.on('response', res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
    });
    req.write(Buffer.alloc(1, 1));
    return { finish: () => req.end(Buffer.alloc(size - 1, 1)), done };
  };
  const held = [];
  for (let n = 0; n < BIG_BODIES_MAX; n += 1) held.push(slow(`big-${n}.bin`));
  // сервер успевает принять заголовки всех трёх
  for (let wait = 0; wait < 50; wait += 1) await sleep(10);
  const extra = await upload(shared, id, 'extra.bin', Buffer.alloc(size, 2), 'application/octet-stream');
  assert.equal(extra.status, 429);
  assert.equal(extra.headers.get('retry-after'), String(BIG_BODY_RETRY_SEC));
  assert.equal((await upload(shared, id, 'small.pdf', '%PDF-1.4 small')).status, 201, 'маленький файл идёт');
  held.forEach(item => item.finish());
  assert.deepEqual(await Promise.all(held.map(item => item.done)), [201, 201, 201]);
  assert.equal(
    (await upload(shared, id, 'extra.bin', Buffer.alloc(size, 2), 'application/octet-stream')).status,
    201,
    'место освободилось',
  );
});

// --- письмо из CRM ---

test('письмо из CRM контакту: строка pending, message.send мостику ящика, итог PATCH', async () => {
  const { email, contactId, dealId } = contactWithDeal();
  const reply = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    contact_id: contactId,
    subject: 'Счёт',
    text: 'Высылаю счёт.',
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.data));
  const saved = row(reply.data.id);
  assert.equal(saved.kind, 'email');
  assert.equal(saved.status, 'pending');
  assert.equal(saved.subject, 'Счёт');
  assert.equal(saved.thread_key, saved.external_id);
  const data = await delivered(shared.path, reply.data.id);
  assert.equal(data.channel, 'email');
  assert.equal(data.from, 'sales@firma.test');
  assert.deepEqual(data.to, [email]);
  assert.deepEqual(data.cc, []);
  assert.equal(data.subject, 'Счёт');
  assert.equal(data.text, 'Высылаю счёт.');
  assert.equal(data.message_id, saved.external_id);
  assert.match(data.message_id, /@firma\.test$/);
  assert.equal(data.in_reply_to, null);
  assert.equal(data.deal_id, dealId);
  // у почты нет «доставлено»
  await send(shared.token, `/v1/messages/${reply.data.id}`, {
    method: 'PATCH',
    body: { status: 'delivered' },
    status: 400,
  });
  await send(shared.token, `/v1/messages/${reply.data.id}`, { method: 'PATCH', body: { status: 'sent' } });
  assert.equal(row(reply.data.id).status, 'sent');
  // ответ клиента на письмо из CRM — в ту же цепочку и сделку
  const answer = await mail(shared, { from: email, in_reply_to: data.message_id, references: [data.message_id] });
  assert.equal(answer.deal_id, dealId);
  assert.equal(row(answer.id).thread_key, saved.thread_key);
});

test('копия письма из CRM в «Отправленных» (SENT_FOLDER = IMAP_SENT_FOLDER): мостик читает её снова, строка одна', async () => {
  const { email, contactId, dealId } = contactWithDeal();
  const sent = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    contact_id: contactId,
    subject: 'Счёт',
    text: 'Высылаю счёт.',
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  const data = await delivered(shared.path, sent.data.id);
  const before = mailCount();
  // копия пришла раньше итога PATCH: строка та же, статус поднимается до «отправлено»
  const early = await mail(
    shared,
    {
      direction: 'outgoing',
      message_id: data.message_id,
      from: data.from,
      to: [email],
      subject: 'Счёт',
      text: 'Высылаю счёт.',
    },
    200,
  );
  assert.equal(early.id, sent.data.id);
  await send(shared.token, `/v1/messages/${sent.data.id}`, { method: 'PATCH', body: { status: 'sent' } });
  // и после итога — тоже та же строка
  const late = await mail(
    shared,
    {
      direction: 'outgoing',
      message_id: data.message_id,
      from: data.from,
      to: [email],
      subject: 'Счёт',
      text: 'Высылаю счёт.',
    },
    200,
  );
  assert.equal(late.id, sent.data.id);
  assert.equal(mailCount(), before, 'второй строки нет');
  assert.equal(row(sent.data.id).status, 'sent');
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM deal_communications WHERE external_id=?').pluck().get(data.message_id),
    1,
  );
});

test('«Ответить» и «Ответить всем»: получатели из письма, тема Re:, цепочка', async () => {
  const { email, dealId } = contactWithDeal();
  const root = mid();
  const incoming = await mail(shared, {
    message_id: root,
    subject: 'Договор',
    from: email,
    to: ['sales@firma.test', 'Бухгалтерия <buh@client.test>'],
    cc: ['boss@client.test'],
  });
  const one = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    reply_to_id: incoming.id,
    text: 'Ок',
  });
  assert.equal(one.status, 201, JSON.stringify(one.data));
  const first = await delivered(shared.path, one.data.id);
  assert.deepEqual(first.to, [email]);
  assert.deepEqual(first.cc, []);
  assert.equal(first.subject, 'Re: Договор');
  assert.equal(first.in_reply_to, root);
  assert.deepEqual(first.references, [root]);
  assert.equal(row(one.data.id).thread_key, root);
  assert.equal(row(one.data.id).reply_to_id, incoming.id);
  const all = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    reply_to_id: incoming.id,
    reply_all: true,
    text: 'Всем',
  });
  const second = await delivered(shared.path, all.data.id);
  assert.deepEqual(second.cc.sort(), ['boss@client.test', 'buh@client.test']);
  // ответ на «Re: …» не наращивает приставку
  const re = await mail(shared, { from: email, subject: 'Re: Договор', in_reply_to: first.message_id });
  const third = await post(admin, `/deals/${dealId}/messages`, { channel: 'email', reply_to_id: re.id, text: 'Ещё' });
  assert.equal((await delivered(shared.path, third.data.id)).subject, 'Re: Договор');
  // лента: письмо знает размер своей цепочки и её тему
  const page = await admin.get(`/deals/${dealId}/communications`);
  const entry = page.find(item => item.id === third.data.id);
  assert.equal(entry.thread_count, 5);
  assert.equal(entry.thread_subject, 'Договор');
  assert.equal(entry.thread_first, false);
  assert.equal(page.filter(item => item.kind === 'email' && item.thread_first).length, 1, 'первое письмо цепочки одно');
  assert.equal(entry.mail.from.address, 'sales@firma.test');
  assert.ok(!('meta_json' in entry) && !('thread_key' in entry));
  assert.ok(entry.thread, 'ключ вкладки «Почта»');
  // правило темы — общее с браузером (src/mail-subject.js): на пересланное отвечают «Re: Fwd: …»
  const fwd = await mail(shared, { from: email, subject: 'Fwd: Акт' });
  const fourth = await post(admin, `/deals/${dealId}/messages`, { channel: 'email', reply_to_id: fwd.id, text: 'Ок' });
  assert.equal((await delivered(shared.path, fourth.data.id)).subject, 'Re: Fwd: Акт');
});

// цепочка, оказавшаяся в двух сделках (первая ушла в корзину, ответ лёг в новую сделку
// контакта), — в карточке каждой сделки размер и тема только её писем
test('цепочка в двух сделках: размер и тема — по письмам этой сделки', async () => {
  const { email, contactId, dealId: oldDeal } = contactWithDeal();
  const root = mid();
  await mail(shared, { message_id: root, from: email, subject: 'Старый договор' });
  await mail(shared, { from: email, subject: 'Re: Старый договор', in_reply_to: root, references: [root] });
  db.prepare("UPDATE deals SET deleted_at=datetime('now') WHERE id=?").run(oldDeal);
  const newDeal = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,contact_id,owner_id) VALUES (?,?,?,?)')
      .run(uniq('Сделка'), activeStage.id, contactId, owner.id).lastInsertRowid,
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(newDeal, contactId);
  const late = await mail(shared, {
    from: email,
    subject: 'Re: Re: Старый договор, новый счёт',
    in_reply_to: root,
    references: [root],
  });
  assert.equal(late.deal_id, newDeal, 'ответ в цепочку сделки из корзины лёг в живую сделку контакта');
  assert.equal(row(late.id).thread_key, root, 'номер цепочки тот же');
  const [entry] = (await admin.get(`/deals/${newDeal}/communications`)).filter(item => item.id === late.id);
  assert.equal(entry.thread_count, 1);
  assert.equal(entry.thread_first, true);
  assert.equal(entry.thread_subject, 'Re: Re: Старый договор, новый счёт');
  const old = db.prepare('SELECT * FROM deal_communications WHERE deal_id=? ORDER BY id').all(oldDeal);
  const { withMailThreads } = await import('../server/comms/mail.js');
  const counted = withMailThreads(db, old);
  assert.deepEqual(
    counted.map(item => [item.thread_count, item.thread_subject]),
    [
      [2, 'Старый договор'],
      [2, 'Старый договор'],
    ],
  );
});

// письмо без номера цепочки и ключа разговора (записано до почты в окне чата, загрузчиком)
// — «Ответить» уходит отправителю с темой «Re: …» и заводит новый разговор ящика
test('ответ на письмо без номера цепочки: отправителю, «Re:», новая цепочка и разговор ящика', async () => {
  const { email, dealId } = contactWithDeal();
  const legacy = await mail(shared, { from: email, subject: 'Счёт за ноябрь' });
  db.prepare('UPDATE deal_communications SET thread_key=NULL,conv_key=NULL WHERE id=?').run(legacy.id);
  const reply = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    reply_to_id: legacy.id,
    text: 'Ок',
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.data));
  const data = await delivered(shared.path, reply.data.id);
  assert.deepEqual(data.to, [email]);
  assert.equal(data.subject, 'Re: Счёт за ноябрь');
  const saved = row(reply.data.id);
  assert.equal(saved.thread_key, saved.external_id, 'новая цепочка');
  assert.ok(saved.conv_key, 'разговор ящика');
  assert.equal(reply.data.thread, saved.conv_key);
});

test('адреса руками: только адреса сделки и только с контактными данными', async () => {
  const { email, dealId } = contactWithDeal();
  const stranger = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    to: ['someone@else.test'],
    subject: 'Привет',
    text: 'Текст',
  });
  assert.equal(stranger.status, 400);
  const typed = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    to: [email.toUpperCase()],
    subject: 'Привет',
    text: 'Текст',
  });
  assert.equal(typed.status, 201, JSON.stringify(typed.data));
  // адрес, который только пришёл в копии письма (его выбрал отправитель), руками не пишется: только «Ответить всем»
  const letter = await mail(shared, { from: email, cc: ['chosen.by.sender@else.test'] });
  const cced = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    to: [email],
    cc: ['chosen.by.sender@else.test'],
    subject: 'Привет',
    text: 'Текст',
  });
  assert.equal(cced.status, 400, JSON.stringify(cced.data));
  // в ответе адрес из этой переписки можно вписать руками
  const replyTyped = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    reply_to_id: letter.id,
    to: ['chosen.by.sender@else.test'],
    text: 'Текст',
  });
  assert.equal(replyTyped.status, 201, JSON.stringify(replyTyped.data));
  const replyAll = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    reply_to_id: letter.id,
    reply_all: true,
    text: 'Текст',
  });
  assert.equal(replyAll.status, 201, JSON.stringify(replyAll.data));
  assert.deepEqual((await delivered(shared.path, replyAll.data.id)).cc, ['chosen.by.sender@else.test']);
  const blind = await member(['see.contact_details']);
  const hidden = await post(blind.client, `/deals/${dealId}/messages`, {
    channel: 'email',
    to: [email],
    subject: 'Привет',
    text: 'Текст',
  });
  assert.equal(hidden.status, 403);
  // без контактных данных — контакту сделки, адрес он не видит
  const { contactId } = { contactId: db.prepare('SELECT contact_id FROM deals WHERE id=?').pluck().get(dealId) };
  const byContact = await post(blind.client, `/deals/${dealId}/messages`, {
    channel: 'email',
    contact_id: contactId,
    subject: 'Привет',
    text: 'Текст',
  });
  assert.equal(byContact.status, 201, JSON.stringify(byContact.data));
  assert.equal(byContact.data.peer, 'скрыто');
  assert.equal(byContact.data.mail.to[0].address, 'скрыто');
  assert.equal((await delivered(shared.path, byContact.data.id)).to[0], email);
});

// «Ответить всем» с правкой «Кому» и «Копии» — адреса, которые уже участвуют в этой
// переписке этой сделки (from, to, cc любого её письма), можно; чужой адрес — 400 с адресом в тексте
test('ответ с правкой «Кому» и «Копии»: адреса этой переписки можно, остальные — 400', async () => {
  const { email, dealId } = contactWithDeal();
  const root = mid();
  await mail(shared, {
    message_id: root,
    from: email,
    subject: 'Смета',
    cc: ['Бухгалтер <buh.thread@client.test>'],
  });
  const later = await mail(shared, {
    from: email,
    subject: 'Re: Смета',
    in_reply_to: root,
    references: [root],
    cc: ['director.thread@client.test'],
  });
  // адрес из первого письма переписки — в ответ на второе, руками в «Копию»
  const ok = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    reply_to_id: later.id,
    reply_all: true,
    to: [email],
    cc: ['director.thread@client.test', 'BUH.thread@client.test'],
    text: 'Отвечаю всем',
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  const sent = await delivered(shared.path, ok.data.id);
  assert.deepEqual(sent.cc.sort(), ['buh.thread@client.test', 'director.thread@client.test']);
  const stranger = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    reply_to_id: later.id,
    reply_all: true,
    to: [email],
    cc: ['director.thread@client.test', 'outsider@else.test'],
    text: 'Отвечаю всем',
  });
  assert.equal(stranger.status, 400);
  assert.match(stranger.data.error, /outsider@else\.test не из этой сделки и не из этой переписки/);
  // та же цепочка в другой сделке не открывает её адреса: в новой сделке без писем цепочки адрес чужой
  const other = contactWithDeal();
  const foreign = await mail(shared, { from: other.email, subject: 'Другое' });
  const crossed = await post(admin, `/deals/${other.dealId}/messages`, {
    channel: 'email',
    reply_to_id: foreign.id,
    to: [other.email],
    cc: ['director.thread@client.test'],
    text: 'Текст',
  });
  assert.equal(crossed.status, 400, JSON.stringify(crossed.data));
  // без «Ответить» правило прежнее: только адреса сделки
  const fresh = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    to: [email],
    cc: ['director.thread@client.test'],
    subject: 'Новое',
    text: 'Текст',
  });
  assert.equal(fresh.status, 400);
  assert.match(fresh.data.error, /director\.thread@client\.test не из этой сделки:/);
});

test('личный ящик: пишет только хозяин; чужие видят только общие ящики в /api/me', async () => {
  const someone = await member();
  const box = await mailbox({ address: 'boss@firma.test', personal: 1, owner: someone.user.id });
  const mine = (await someone.client.get('/me')).comms.mail.map(item => item.mailbox);
  assert.ok(mine.includes('boss@firma.test') && mine.includes('sales@firma.test'));
  const theirs = (await admin.get('/me')).comms.mail.map(item => item.mailbox);
  assert.ok(!theirs.includes('boss@firma.test'));
  const { contactId, dealId } = contactWithDeal();
  const refused = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    link_id: box.id,
    contact_id: contactId,
    subject: 'Тема',
    text: 'Текст',
  });
  assert.equal(refused.status, 400);
  const own = await post(someone.client, `/deals/${dealId}/messages`, {
    channel: 'email',
    link_id: box.id,
    contact_id: contactId,
    subject: 'Тема',
    text: 'Текст',
  });
  assert.equal(own.status, 201, JSON.stringify(own.data));
  assert.equal((await delivered(box.path, own.data.id)).from, 'boss@firma.test');
});

// финальная проверка: ответ на письмо чужого личного ящика не уходит молча с первого доступного ящика — клиент
// получил бы ответ с другого адреса, чем писал. 409 «Ящик недоступен», в ленте и у мостика ничего нет
test('«Ответить» на письмо ящика, с которого писать нельзя: 409 «Ящик недоступен», запасной ящик не берётся', async () => {
  const someone = await member();
  const box = await mailbox({ address: 'private@firma.test', personal: 1, owner: someone.user.id });
  const { email, dealId } = contactWithDeal();
  const incoming = await mail(box, { from: email, to: [box.address], subject: 'Лично' });
  const before = mailCount();
  const refused = await post(admin, `/deals/${dealId}/messages`, {
    channel: 'email',
    reply_to_id: incoming.id,
    text: 'Ответ',
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.data));
  assert.equal(refused.data.error, 'Ящик недоступен');
  assert.equal(mailCount(), before, 'письмо не записано');
  // хозяин ящика отвечает со своего ящика
  const own = await post(someone.client, `/deals/${dealId}/messages`, {
    channel: 'email',
    reply_to_id: incoming.id,
    text: 'Ответ',
  });
  assert.equal(own.status, 201, JSON.stringify(own.data));
  assert.equal((await delivered(box.path, own.data.id)).from, 'private@firma.test');
});

test('без контактных данных адреса письма в ленте скрыты, имена видны', async () => {
  const { email, dealId } = contactWithDeal();
  await mail(shared, { from: `Ирина <${email}>`, cc: ['Олег <oleg@client.test>'] });
  const blind = await member(['see.contact_details']);
  const [entry] = (await blind.client.get(`/deals/${dealId}/communications`)).filter(item => item.kind === 'email');
  assert.deepEqual(entry.mail.from, { name: 'Ирина', address: 'скрыто' });
  assert.deepEqual(entry.mail.cc, [{ name: 'Олег', address: 'скрыто' }]);
  assert.equal(entry.peer, 'скрыто');
  const seen = await admin.get(`/deals/${dealId}/communications`);
  assert.equal(seen.find(item => item.kind === 'email').mail.from.address, email);
});

test('вкладка «Почта» окна чата: разговор ящика, история, «прочитано»', async () => {
  const { email, dealId } = contactWithDeal();
  await mail(shared, { from: email, subject: 'Первое' });
  await mail(shared, { from: email, subject: 'Второе' });
  const info = await admin.get(`/deals/${dealId}/conversations`);
  const tab = info.conversations.find(item => item.channel === 'email');
  assert.ok(tab);
  assert.equal(tab.unseen, 2);
  assert.ok(info.contacts[0].has_email);
  const history = await admin.get(`/deals/${dealId}/communications?thread=${tab.thread}`);
  assert.deepEqual(
    history.map(item => item.subject),
    ['Второе', 'Первое'],
  );
  const seen = await admin.post(`/deals/${dealId}/conversations/${tab.thread}/seen`, {});
  assert.equal(seen.seen, 2);
});

test('подключение почты в настройках: ящик, личный, заявки; кнопка в /api/me', async () => {
  const [pipeline] = await admin.get('/pipelines');
  const made = await admin.post(
    '/integrations/links',
    {
      name: 'Почта отдела',
      kind: 'mail',
      mailbox: 'Team@Firma.test',
      url: 'https://bridge.example.com/mail',
      pipeline_id: pipeline.id,
      inbox_unknown: false,
    },
    201,
  );
  assert.equal(made.kind, 'mail');
  assert.equal(made.mailbox, 'team@firma.test');
  assert.deepEqual(made.channels, [{ code: 'email', title: 'Почта' }]);
  assert.equal(made.personal, false);
  assert.equal(made.inbox_unknown, false);
  assert.ok(made.token && made.secret);
  assert.ok((await admin.get('/me')).comms.mail.some(item => item.mailbox === 'team@firma.test'));
  await admin.post(
    '/integrations/links',
    { name: 'Плохой', kind: 'mail', mailbox: 'нет', url: 'https://bridge.example.com/m', pipeline_id: pipeline.id },
    400,
  );
  await admin.post(
    '/integrations/links',
    {
      name: 'Личный без хозяина',
      kind: 'mail',
      mailbox: 'x@firma.test',
      personal: true,
      url: 'https://bridge.example.com/m',
      pipeline_id: pipeline.id,
    },
    400,
  );
  const personal = await admin.patch(`/integrations/links/${made.id}`, { personal: true, owner_id: owner.id });
  assert.equal(personal.personal, true);
  assert.equal(personal.owner_id, owner.id);
  await admin.del(`/integrations/links/${made.id}`);
});

test('миграция: integration_links до почты пересобирается, строки и связи на месте', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-mail-migrate-'));
  try {
    const path = join(dir, 'old.db');
    const { createDb } = await import('../server/db.js');
    const fresh = createDb(path);
    // контакт — через createDb: триггеры защиты от дублей зовут функции, которых у голого соединения нет
    fresh.prepare("INSERT INTO contacts (id,name) VALUES (5,'Олег')").run();
    fresh.close();
    // старая таблица: CHECK без 'mail' и без колонок ящика
    const raw = new Database(path);
    raw.pragma('foreign_keys = OFF');
    raw.exec(`DROP TABLE integration_links;
      CREATE TABLE integration_links (id INTEGER PRIMARY KEY, name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('telephony','messaging')), channels_json TEXT NOT NULL DEFAULT '[]',
        pipeline_id INTEGER REFERENCES pipelines(id) ON DELETE SET NULL,
        missed_task INTEGER NOT NULL DEFAULT 1 CHECK(missed_task IN (0,1)),
        webhook_endpoint_id INTEGER REFERENCES webhook_endpoints(id) ON DELETE SET NULL,
        api_key_id INTEGER REFERENCES api_keys(id) ON DELETE SET NULL,
        active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE UNIQUE INDEX idx_integration_links_key ON integration_links(api_key_id) WHERE api_key_id IS NOT NULL;
      INSERT INTO integration_links (id,name,kind,channels_json) VALUES (7,'ДемоЧат','messaging','["whatsapp"]');
      INSERT INTO channel_peers (integration_id,channel,peer,contact_id) VALUES (7,'whatsapp','+79160000000',5);`);
    raw.close();
    const db2 = createDb(path);
    try {
      const sql = db2.prepare("SELECT sql FROM sqlite_master WHERE name='integration_links'").pluck().get();
      assert.match(sql, /'mail'/);
      assert.equal(db2.prepare('SELECT name FROM integration_links WHERE id=7').pluck().get(), 'ДемоЧат');
      assert.equal(db2.prepare('SELECT COUNT(*) FROM channel_peers').pluck().get(), 1);
      assert.ok(db2.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_integration_links_key'").get());
      assert.equal(db2.pragma('foreign_key_check').length, 0);
      db2.prepare("INSERT INTO integration_links (name,kind,mailbox) VALUES ('Почта','mail','a@b.test')").run();
    } finally {
      db2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
