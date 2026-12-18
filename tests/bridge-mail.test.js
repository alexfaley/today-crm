// Почтовый мостик tools/bridge-mail: разбор и сборка писем, клиенты IMAP и SMTP против игрушечных серверов
// на node:net и весь мостик целиком (ящик → CRM, вебхук CRM → SMTP) с поддельной CRM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMessage, decodeWords, parseAddresses, parseMessage } from '../tools/bridge-mail/mime.js';
import { connectImap } from '../tools/bridge-mail/imap.js';
import { sendMail } from '../tools/bridge-mail/smtp.js';
import { fitEvent, htmlToText, MAX_EVENT_BYTES, TRIM_MARK } from '../tools/bridge-mail/event.js';
import { fakeImap, fakeSmtp, listen } from './mail-fakes.mjs';

const crlf = text => text.replace(/\r?\n/g, '\r\n');
const b64 = text => Buffer.from(text).toString('base64');

// --- разбор писем ---

test('MIME: заголовки RFC 2047 в utf-8, windows-1251 и koi8-r', () => {
  const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]).toString('base64'); // «Привет»
  const koi = '=F0=D2=C9=D7=C5=D4'; // «Привет» в koi8-r
  assert.equal(decodeWords(`=?windows-1251?B?${cp1251}?=`), 'Привет');
  assert.equal(decodeWords(`=?koi8-r?Q?${koi}?=`), 'Привет');
  assert.equal(decodeWords(`=?UTF-8?B?${b64('Счёт ')}?= =?UTF-8?B?${b64('№ 7')}?=`), 'Счёт № 7');
  assert.equal(decodeWords('=?utf-8?Q?=D0=94=D0=B0_=D0=BD=D0=B5=D1=82?='), 'Да нет');
});

test('MIME: адреса с именами, запятыми в кавычках и закодированными именами', () => {
  assert.deepEqual(parseAddresses(`"Петрова, Ирина" <irina@x.ru>, oleg@y.ru; =?UTF-8?B?${b64('Олег')}?= <o@z.ru>`), [
    'Петрова, Ирина <irina@x.ru>',
    'oleg@y.ru',
    'Олег <o@z.ru>',
  ]);
  assert.deepEqual(parseAddresses('undisclosed-recipients:;'), []);
});

test('MIME: вложенный multipart, quoted-printable, base64 и имена файлов RFC 2231', () => {
  const raw = crlf(`From: =?UTF-8?B?${b64('Ирина Петрова')}?= <irina@client.ru>
To: sales@demo-firma.ru
Cc: Олег <oleg@client.ru>
Subject: =?windows-1251?Q?=D1=F7=E5=F2?=
Message-ID: <m1@client.ru>
In-Reply-To: <root@demo-firma.ru>
References: <root@demo-firma.ru>
 <m0@client.ru>
Date: Mon, 07 Dec 2026 10:00:00 +0300
List-Id: <news.client.ru>
Content-Type: multipart/mixed; boundary="outer"

--outer
Content-Type: multipart/alternative; boundary="inner"

--inner
Content-Type: text/plain; charset=koi8-r
Content-Transfer-Encoding: quoted-printable

=F0=D2=C9=D7=C5=D4, =
=CD=C9=D2
--inner
Content-Type: text/html; charset=utf-8

<p>Привет</p>
--inner--
--outer
Content-Type: application/pdf
Content-Disposition: attachment; filename*=UTF-8''%D0%A1%D1%87%D1%91%D1%82.pdf
Content-Transfer-Encoding: base64

${b64('%PDF-1.4 test')}
--outer
Content-Type: text/plain; name="note.txt"
Content-Disposition: attachment; filename*0="long-"; filename*1="name.txt"

заметка
--outer--
`);
  const mail = parseMessage(Buffer.from(raw, 'utf8'));
  assert.equal(mail.messageId, 'm1@client.ru');
  assert.equal(mail.inReplyTo, 'root@demo-firma.ru');
  assert.deepEqual(mail.references, ['root@demo-firma.ru', 'm0@client.ru']);
  assert.equal(mail.subject, 'Счет'); // в windows-1251 «=E5» — «е»
  assert.equal(mail.from, 'Ирина Петрова <irina@client.ru>');
  assert.deepEqual(mail.to, ['sales@demo-firma.ru']);
  assert.deepEqual(mail.cc, ['Олег <oleg@client.ru>']);
  assert.equal(mail.text, 'Привет, мир');
  assert.equal(mail.html, '<p>Привет</p>');
  assert.equal(mail.date.toISOString(), '2026-12-07T07:00:00.000Z');
  assert.equal(mail.headers.get('list-id')[0], '<news.client.ru>');
  assert.deepEqual(
    mail.attachments.map(file => [file.name, file.mime, file.data.toString('utf8')]),
    [
      ['Счёт.pdf', 'application/pdf', '%PDF-1.4 test'],
      ['long-name.txt', 'text/plain', 'заметка'],
    ],
  );
});

test('MIME: сборка письма читается обратно, перевод строки в заголовке — отказ', () => {
  const raw = buildMessage({
    from: 'sales@demo-firma.ru',
    fromName: 'Анна из «Демо»',
    to: ['irina@client.ru'],
    cc: ['oleg@client.ru'],
    subject: 'Re: Счёт на оплату по договору № 15 от 1 декабря, очень длинная тема письма',
    text: 'Добрый день!\n.\nСчёт во вложении.',
    messageId: 'abc@demo-firma.ru',
    inReplyTo: 'm1@client.ru',
    references: ['root@demo-firma.ru', 'm1@client.ru'],
    attachments: [{ name: 'Счёт №7.pdf', mime: 'application/pdf', data: Buffer.from('%PDF') }],
  });
  assert.ok(!/[\u0080-\uffff]/.test(raw.toString('latin1').split('\r\n\r\n')[0]), 'заголовки только ASCII');
  const mail = parseMessage(raw);
  assert.equal(mail.from, 'Анна из «Демо» <sales@demo-firma.ru>');
  assert.equal(mail.subject, 'Re: Счёт на оплату по договору № 15 от 1 декабря, очень длинная тема письма');
  assert.equal(mail.text, 'Добрый день!\n.\nСчёт во вложении.');
  assert.equal(mail.inReplyTo, 'm1@client.ru');
  assert.deepEqual(mail.references, ['root@demo-firma.ru', 'm1@client.ru']);
  assert.deepEqual(
    mail.attachments.map(file => [file.name, file.data.toString()]),
    [['Счёт №7.pdf', '%PDF']],
  );
  assert.throws(() =>
    buildMessage({ from: 'a@b.ru', to: ['x@y.ru\r\nBcc: spy@evil.ru'], subject: '', text: '', messageId: 'q@b.ru' }),
  );
  assert.throws(() =>
    buildMessage({
      from: 'a@b.ru',
      to: ['x@y.ru'],
      subject: 'Тема\r\nBcc: spy@evil.ru',
      text: '',
      messageId: 'q@b.ru',
    }),
  );
});

const LETTER = crlf(`From: Ирина <irina@client.ru>
To: sales@demo-firma.ru
Subject: Hello
Message-ID: <in1@client.ru>

Первое письмо
`);

// --- клиенты ---

test('IMAP: вход, папка, новые номера, письмо целиком без пометки «прочитано», копия в «Отправленные»', async t => {
  const imap = fakeImap({
    messages: [
      { uid: 3, raw: LETTER },
      { uid: 5, raw: LETTER.replace('in1', 'in2') },
    ],
  });
  const port = await listen(imap.server);
  t.after(() => imap.server.close());
  const client = await connectImap({ host: '127.0.0.1', port, security: 'none' });
  await client.login('sales@demo-firma.ru', 'secret');
  assert.deepEqual(await client.select('INBOX'), { uidValidity: 7, uidNext: 6, exists: 2 });
  assert.deepEqual(await client.uidsFrom(1), [3, 5]);
  assert.deepEqual(await client.uidsFrom(6), [], 'последнее письмо в ответе на «6:*» отброшено');
  assert.equal(await client.size(5), Buffer.byteLength(LETTER));
  const raw = await client.fetchRaw(5);
  assert.equal(parseMessage(raw).messageId, 'in2@client.ru');
  await client.append('Sent', Buffer.from('From: a@b.ru\r\n\r\nhi\r\n'));
  await client.logout();
  assert.deepEqual(imap.appended, [{ folder: 'Sent', raw: 'From: a@b.ru\r\n\r\nhi\r\n' }]);
  assert.ok(imap.log.includes('UID FETCH 5 (BODY.PEEK[])'));
  assert.ok(!imap.log.some(line => /\\Seen\)?$/.test(line) && /STORE/.test(line)), 'писем не помечает');
});

test('IMAP: неверный пароль — ошибка, перевод строки в аргументе — отказ, без шифрования к чужому адресу — отказ', async t => {
  const imap = fakeImap();
  const port = await listen(imap.server);
  t.after(() => imap.server.close());
  const client = await connectImap({ host: '127.0.0.1', port, security: 'none' });
  await assert.rejects(client.login('sales@demo-firma.ru', 'wrong'), /LOGIN/);
  await assert.rejects(client.login('x\r\nA9 DELETE INBOX', 'p'), /Перевод строки/);
  await client.logout();
  await assert.rejects(connectImap({ host: 'mail.example.com', port, security: 'none' }), /только к 127\.0\.0\.1/);
});

test('SMTP: AUTH PLAIN и LOGIN, получатели, удвоение точки; без шифрования к чужому адресу — отказ', async t => {
  for (const auth of ['PLAIN', 'LOGIN']) {
    const smtp = fakeSmtp({ auth });
    const port = await listen(smtp.server);
    t.after(() => smtp.server.close());
    const raw = Buffer.from('Subject: x\r\n\r\nстрока\r\n.точка в начале\r\n');
    await sendMail({
      host: '127.0.0.1',
      port,
      security: 'none',
      user: 'sales@demo-firma.ru',
      password: 'secret',
      from: 'sales@demo-firma.ru',
      to: ['a@b.ru', 'c@d.ru', 'a@b.ru'],
      raw,
    });
    assert.equal(smtp.mails.length, 1);
    assert.deepEqual(smtp.mails[0].to, ['a@b.ru', 'c@d.ru']);
    assert.equal(smtp.mails[0].data, 'Subject: x\r\n\r\nстрока\r\n.точка в начале');
    assert.ok(smtp.log.includes(auth === 'PLAIN' ? 'AUTH PLAIN' : 'AUTH LOGIN'));
    await assert.rejects(
      sendMail({
        host: '127.0.0.1',
        port,
        security: 'none',
        user: 'sales@demo-firma.ru',
        password: 'bad',
        from: 'sales@demo-firma.ru',
        to: ['a@b.ru'],
        raw,
      }),
      /AUTH/,
    );
  }
  await assert.rejects(
    sendMail({
      host: 'smtp.example.com',
      port: 25,
      security: 'none',
      from: 'a@b.ru',
      to: ['c@d.ru'],
      raw: Buffer.from('x'),
    }),
    /только к 127\.0\.0\.1/,
  );
  await assert.rejects(
    sendMail({
      host: '127.0.0.1',
      port: 1,
      security: 'none',
      from: 'a@b.ru',
      to: ['bad address'],
      raw: Buffer.from('x'),
    }),
    /Неверный адрес/,
  );
});

// --- мостик целиком ---

function fakeCrm() {
  const calls = [];
  let nextId = 100;
  const files = new Map([['/file/1', Buffer.from('%PDF-1.4 счёт')]]);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'GET' && files.has(req.url)) return res.writeHead(200).end(files.get(req.url));
      const call = { method: req.method, url: req.url, auth: req.headers.authorization, headers: req.headers };
      call.body = req.headers['content-type'] === 'application/json' ? JSON.parse(body.toString('utf8')) : body;
      calls.push(call);
      if (req.method === 'POST' && req.url === '/api/v1/messages') {
        if (call.body.headers?.['list-id'])
          return res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"ignored":"list"}');
        const id = nextId++;
        return res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, deal_id: 7 }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
  });
  return { server, calls };
}

function startBridge(env) {
  const child = spawn(process.execPath, ['tools/bridge-mail/server.js'], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stderr.on('data', chunk => (output += chunk));
  return new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = /listening on port (\d+)/.exec(output);
      if (match) resolve({ child, port: Number(match[1]), output: () => output });
    });
    child.on('exit', code => reject(new Error(`мостик вышел с кодом ${code}: ${output}`)));
  });
}

async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('не дождались: ' + what);
}

test('мостик: новые письма ящика уходят в CRM с файлами, рассылки — нет; письмо из CRM уходит по SMTP', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const imap = fakeImap({ messages: [{ uid: 1, raw: LETTER.replace('in1', 'old') }] });
  const smtp = fakeSmtp();
  const crm = fakeCrm();
  const [imapPort, smtpPort, crmPort] = [
    await listen(imap.server),
    await listen(smtp.server),
    await listen(crm.server),
  ];
  t.after(() => [imap.server, smtp.server, crm.server].forEach(server => server.close()));
  const secret = 'whsec-test';
  const bridge = await startBridge({
    CRM_URL: `http://127.0.0.1:${crmPort}`,
    CRM_KEY: 'key-test',
    WEBHOOK_SECRET: secret,
    MAILBOX: 'Sales@Demo-Firma.ru',
    PORT: '0',
    HOST: '127.0.0.1',
    POLL_SEC: '5',
    STATE_FILE: join(dir, 'state.json'),
    IMAP_HOST: '127.0.0.1',
    IMAP_PORT: String(imapPort),
    IMAP_SECURITY: 'none',
    IMAP_USER: 'sales@demo-firma.ru',
    IMAP_PASSWORD: 'secret',
    SMTP_PORT: String(smtpPort),
    SMTP_SECURITY: 'none',
    SENT_FOLDER: 'Sent',
    IMAP_SENT_FOLDER: 'Sent',
  });
  t.after(() => bridge.child.kill());

  // первый заход: старую почту не берёт, запоминает конец каждой папки
  await until(() => lastUid(dir, 'INBOX') === 1 && lastUid(dir, 'Sent') === 0, 'state после первого захода');
  assert.equal(crm.calls.length, 0);

  // новые письма: обычное с файлом и рассылка
  const withFile = crlf(`From: Ирина <irina@client.ru>
To: sales@demo-firma.ru
Cc: oleg@client.ru
Subject: =?UTF-8?B?${b64('Счёт')}?=
Message-ID: <in2@client.ru>
In-Reply-To: <root@demo-firma.ru>
Date: Wed, 07 Jan 2026 10:00:00 +0300
Content-Type: multipart/mixed; boundary="b"

--b
Content-Type: text/plain; charset=utf-8

Счёт во вложении
--b
Content-Type: application/pdf; name="schet.pdf"
Content-Transfer-Encoding: base64

${b64('%PDF-1.4')}
--b--
`);
  imap.messages.push(
    { uid: 2, raw: withFile },
    { uid: 3, raw: LETTER.replace('in1', 'news').replace('Subject', 'List-Id: <n.client.ru>\r\nSubject') },
  );
  await until(() => lastUid(dir, 'INBOX') === 3, 'обработка новых писем', 10_000);
  const posts = crm.calls.filter(call => call.url === '/api/v1/messages');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].auth, 'Bearer key-test');
  assert.deepEqual(
    { ...posts[0].body, sent_at: undefined },
    {
      channel: 'email',
      direction: 'incoming',
      message_id: 'in2@client.ru',
      from: 'Ирина <irina@client.ru>',
      to: ['sales@demo-firma.ru'],
      cc: ['oleg@client.ru'],
      subject: 'Счёт',
      text: 'Счёт во вложении',
      in_reply_to: 'root@demo-firma.ru',
      references: [],
      headers: {},
      sent_at: undefined,
    },
  );
  assert.equal(posts[0].body.sent_at, Date.parse('2026-01-07T07:00:00Z') / 1000);
  assert.deepEqual(posts[1].body.headers, { 'list-id': '<n.client.ru>' });
  const upload = crm.calls.find(call => call.url === '/api/v1/messages/100/files');
  assert.ok(upload, 'файл письма ушёл в CRM');
  assert.equal(decodeURIComponent(upload.headers['x-file-name']), 'schet.pdf');
  assert.equal(upload.body.toString(), '%PDF-1.4');
  assert.equal(crm.calls.filter(call => /\/files$/.test(call.url)).length, 1, 'у рассылки файлов не грузит');

  // вебхук: без подписи — 401
  const hook = (body, signed = true) => {
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const signature = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
    return fetch(`http://127.0.0.1:${bridge.port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Today-CRM-Timestamp': String(ts),
        'X-Today-CRM-Signature': signed ? signature : 'sha256=00',
        'X-Today-CRM-Delivery': String(Math.random()),
      },
      body: raw,
    });
  };
  const send = {
    type: 'message.send',
    data: {
      id: 55,
      channel: 'email',
      from: 'sales@demo-firma.ru',
      from_name: 'Анна',
      to: ['irina@client.ru'],
      cc: ['oleg@client.ru'],
      subject: 'Re: Счёт',
      text: 'Спасибо, получили',
      message_id: 'out1@demo-firma.ru',
      in_reply_to: 'in2@client.ru',
      references: ['root@demo-firma.ru', 'in2@client.ru'],
      attachments: [{ name: 'Акт.pdf', mime: 'application/pdf', url: `http://127.0.0.1:${crmPort}/file/1` }],
    },
  };
  assert.equal((await hook(send, false)).status, 401);
  assert.equal((await hook(send)).status, 200);
  const patch = await until(
    () => crm.calls.find(call => call.method === 'PATCH' && call.url === '/api/v1/messages/55'),
    'итог отправки',
  );
  assert.deepEqual(patch.body, { status: 'sent' });
  assert.equal(smtp.mails.length, 1);
  assert.deepEqual(smtp.mails[0].to, ['irina@client.ru', 'oleg@client.ru']);
  const sent = parseMessage(Buffer.from(smtp.mails[0].data));
  assert.equal(sent.inReplyTo, 'in2@client.ru');
  assert.equal(sent.subject, 'Re: Счёт');
  assert.equal(sent.text, 'Спасибо, получили');
  assert.deepEqual(
    sent.attachments.map(file => [file.name, file.data.toString()]),
    [['Акт.pdf', '%PDF-1.4 счёт']],
  );
  await until(() => imap.appended.length === 1, 'копия в «Отправленные»');
  assert.equal(imap.appended[0].folder, 'Sent');
  // SENT_FOLDER = IMAP_SENT_FOLDER: копию мостик читает обратно исходящим с тем же Message-ID — CRM склеивает его
  // со своей строкой (сервер — tests/comms-mail.test.js, вместе — e2e/bridge-mail.spec.js)
  await until(() => lastUid(dir, 'Sent') === 1, 'копия прочитана из «Отправленных»', 10_000);
  const echo = crm.calls.filter(
    call => call.url === '/api/v1/messages' && call.body.message_id === 'out1@demo-firma.ru',
  );
  assert.equal(echo.length, 1);
  assert.equal(echo[0].body.direction, 'outgoing');

  // письмо с чужого ящика мостик не отправляет
  assert.equal(
    (await hook({ type: 'message.send', data: { ...send.data, id: 56, from: 'boss@demo-firma.ru' } })).status,
    200,
  );
  const failed = await until(
    () => crm.calls.find(call => call.method === 'PATCH' && call.url === '/api/v1/messages/56'),
    'отказ',
  );
  assert.equal(failed.body.status, 'failed');
  assert.equal(smtp.mails.length, 1);
});

function lastUid(dir, folder) {
  try {
    return JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).folders[folder].lastUid;
  } catch {
    return null;
  }
}

test('мостик: направление письма — по папке; From с адресом ящика во «Входящих» — входящее, его проверяют фильтры', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // прежний вид state.json: номер последнего письма «Входящих» переносится
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ uidValidity: 7, lastUid: 1 }));
  const imap = fakeImap({ messages: [{ uid: 1, raw: LETTER }] });
  const crm = fakeCrm();
  const [imapPort, crmPort] = [await listen(imap.server), await listen(crm.server)];
  t.after(() => [imap.server, crm.server].forEach(server => server.close()));
  const bridge = await startBridge({
    CRM_URL: `http://127.0.0.1:${crmPort}`,
    CRM_KEY: 'key-test',
    WEBHOOK_SECRET: 'whsec-test',
    MAILBOX: 'sales@demo-firma.ru',
    PORT: '0',
    HOST: '127.0.0.1',
    POLL_SEC: '5',
    STATE_FILE: join(dir, 'state.json'),
    IMAP_HOST: '127.0.0.1',
    IMAP_PORT: String(imapPort),
    IMAP_SECURITY: 'none',
    IMAP_USER: 'sales@demo-firma.ru',
    IMAP_PASSWORD: 'secret',
    IMAP_SENT_FOLDER: 'Sent',
  });
  t.after(() => bridge.child.kill());
  await until(() => lastUid(dir, 'Sent') === 0, 'первый заход');
  assert.equal(lastUid(dir, 'INBOX'), 1);
  // поддельный From: письмо во «Входящих» от имени ящика, рассылка
  const forged = crlf(`From: Отдел продаж <sales@demo-firma.ru>
To: sales@demo-firma.ru
Cc: irina@client.ru
List-Id: <promo.evil.ru>
Subject: Hello
Message-ID: <forged@evil.ru>

Подделка
`);
  imap.messages.push({ uid: 2, raw: forged });
  // письмо, написанное в почтовой программе, лежит в «Отправленных»
  imap.folders.Sent.push({
    uid: 1,
    raw: crlf(`From: sales@demo-firma.ru
To: irina@client.ru
Subject: Re: Hello
Message-ID: <out-client@demo-firma.ru>
In-Reply-To: <in1@client.ru>

Ответ из почты
`),
  });
  await until(() => lastUid(dir, 'INBOX') === 2 && lastUid(dir, 'Sent') === 1, 'обе папки', 10_000);
  const posts = crm.calls.filter(call => call.url === '/api/v1/messages').map(call => call.body);
  const fake = posts.find(body => body.message_id === 'forged@evil.ru');
  assert.equal(fake.direction, 'incoming');
  assert.deepEqual(fake.headers, { 'list-id': '<promo.evil.ru>' });
  const own = posts.find(body => body.message_id === 'out-client@demo-firma.ru');
  assert.equal(own.direction, 'outgoing');
  assert.equal(own.in_reply_to, 'in1@client.ru');
  assert.equal(posts.length, 2, 'старое письмо «Входящих» не повторяется');
});

// --- размер события (финальная проверка, I4) ---
// CRM принимает тело события до 64 КБ байтов. 60 000 знаков кириллицы — около 120 КБ в UTF-8: такое письмо получало
// 413 и терялось. Мостик режет текст по байтам JSON и дописывает пометку; письмо только из HTML превращает в текст

const letterEvent = fields => ({
  channel: 'email',
  direction: 'incoming',
  message_id: 'long@client.ru',
  from: 'Ирина <irina@client.ru>',
  to: ['sales@demo-firma.ru'],
  cc: [],
  subject: 'Длинная цепочка',
  references: [],
  headers: {},
  ...fields,
});
const bytes = event => Buffer.byteLength(JSON.stringify(event));

test('размер события: 40 000 знаков кириллицы режутся по байтам, письмо только из HTML — текстом', () => {
  const small = letterEvent({ text: 'Короткое письмо' });
  assert.deepEqual(fitEvent(small), small, 'маленькое письмо не меняется');

  const long = letterEvent({ text: 'Здравствуйте, '.repeat(3000) + 'конец' });
  assert.ok(long.text.length >= 40_000);
  assert.ok(bytes(long) > 65_536, 'без обрезки письмо больше предела CRM');
  const fitted = fitEvent(long);
  assert.ok(bytes(fitted) <= MAX_EVENT_BYTES, `${bytes(fitted)} байт`);
  assert.ok(fitted.text.endsWith(TRIM_MARK));
  assert.ok(fitted.text.startsWith('Здравствуйте, Здравствуйте'));
  assert.ok(fitted.text.length > 20_000, 'обрезано не больше нужного');

  // эмодзи на границе не рвутся пополам
  const emoji = fitEvent(letterEvent({ text: '😀'.repeat(40_000) }));
  assert.ok(bytes(emoji) <= MAX_EVENT_BYTES);
  assert.doesNotMatch(JSON.stringify(emoji), /\\ud[89ab]/i);

  // письмо только из HTML с тяжёлой разметкой: в CRM уходит текст, разметка — нет
  const markup = '<div style="' + 'color:red;'.repeat(20) + '">Строка письма</div>';
  const html = letterEvent({ text: '', html: '<html><body>' + markup.repeat(500) + '</body></html>' });
  assert.ok(bytes(html) > 65_536);
  const asText = fitEvent(html);
  assert.equal(asText.html, undefined);
  assert.ok(bytes(asText) <= MAX_EVENT_BYTES);
  assert.ok(asText.text.startsWith('Строка письма\nСтрока письма'));
  assert.equal(htmlToText('<p>Счёт&nbsp;№7</p><script>x()</script><br>итог'), 'Счёт\u00a0№7\n\nитог');

  // заголовки сами больше предела — отправить нечего
  assert.equal(fitEvent(letterEvent({ text: 'x', to: Array(50).fill('a'.repeat(1300) + '@b.ru') })), null);
});

// мостик целиком: CRM отвечает 413 на тело больше 64 КБ, 500 — на одно «больное» письмо. Длинное письмо доходит
// обрезанным; «больное» после MAIL_ATTEMPTS заходов уходит в «мёртвые» (сырой EML в dead/) со строкой в журнале
// и следом в state.json, письма за ним идут дальше
test('мостик: длинное письмо доходит обрезанным, письмо с постоянным 500 после N заходов — в «мёртвые» со следом', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ folders: { INBOX: { uidValidity: 7, lastUid: 1 } } }));
  const imap = fakeImap({ messages: [{ uid: 1, raw: LETTER }] });
  const calls = [];
  const crm = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (body.length > 65_536) return res.writeHead(413).end('{"error":"Событие больше 64 КБ"}');
      const json = JSON.parse(body.toString('utf8'));
      calls.push(json);
      if (json.message_id === 'broken@client.ru') return res.writeHead(500).end('{"error":"сбой"}');
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: calls.length, deal_id: 7 }));
    });
  });
  const [imapPort, crmPort] = [await listen(imap.server), await listen(crm)];
  t.after(() => [imap.server, crm].forEach(server => server.close()));
  const bridge = await startBridge({
    CRM_URL: `http://127.0.0.1:${crmPort}`,
    CRM_KEY: 'key-test',
    WEBHOOK_SECRET: 'whsec-test',
    MAILBOX: 'sales@demo-firma.ru',
    PORT: '0',
    HOST: '127.0.0.1',
    POLL_SEC: '1',
    CRM_ATTEMPTS: '1',
    MAIL_ATTEMPTS: '3',
    STATE_FILE: join(dir, 'state.json'),
    IMAP_HOST: '127.0.0.1',
    IMAP_PORT: String(imapPort),
    IMAP_SECURITY: 'none',
    IMAP_USER: 'sales@demo-firma.ru',
    IMAP_PASSWORD: 'secret',
  });
  t.after(() => bridge.child.kill());
  const letter = (id, text) =>
    crlf(`From: Ирина <irina@client.ru>
To: sales@demo-firma.ru
Subject: Hello
Message-ID: <${id}@client.ru>
Content-Type: text/plain; charset=utf-8

${text}
`);
  imap.messages.push(
    { uid: 2, raw: letter('long', 'Здравствуйте, '.repeat(3000)) },
    { uid: 3, raw: letter('broken', 'Сломанное письмо') },
    { uid: 4, raw: letter('after', 'Письмо после сломанного') },
  );
  await until(() => lastUid(dir, 'INBOX') === 4, 'все письма', 20_000);
  const long = calls.find(body => body.message_id === 'long@client.ru');
  assert.ok(long, 'длинное письмо дошло');
  assert.ok(long.text.endsWith(TRIM_MARK));
  assert.equal(calls.filter(body => body.message_id === 'broken@client.ru').length, 3, 'три захода');
  assert.ok(
    calls.some(body => body.message_id === 'after@client.ru'),
    'письмо за сломанным дошло',
  );
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  assert.deepEqual(
    state.skipped.map(item => [item.folder, item.uid, item.message_id]),
    [['INBOX', 3, 'broken@client.ru']],
  );
  assert.match(state.skipped[0].reason, /после 3 заходов.*500/);
  assert.equal(state.skipped[0].file, join(dir, 'dead', 'incoming-INBOX-7-3.eml'));
  assert.equal(readFileSync(state.skipped[0].file, 'utf8'), letter('broken', 'Сломанное письмо'));
  assert.match(bridge.output(), /Письмо broken@client\.ru \(UID 3\) не принято CRM: после 3 заходов/);
});

// --- сбои CRM, мёртвые письма, файлы только с адреса CRM, картинки подписи, имя в From, TLS ---

// поддельная CRM, ответ которой на POST /api/v1/messages решает answer(тело, номер вызова); null — 201
function scriptedCrm(answer) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const call = { method: req.method, url: req.url };
      call.body = req.headers['content-type'] === 'application/json' ? JSON.parse(body.toString('utf8')) : body;
      calls.push(call);
      if (req.method === 'POST' && req.url === '/api/v1/messages') {
        const status = answer(call.body, calls.filter(item => item.url === req.url).length);
        if (status) return res.writeHead(status).end(JSON.stringify({ error: `ответ ${status}` }));
        return res
          .writeHead(201, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ id: calls.length, deal_id: 7 }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
  });
  return { server, calls };
}
const plainLetter = (id, text = 'Текст письма') =>
  crlf(`From: Ирина <irina@client.ru>
To: sales@demo-firma.ru
Subject: Hello
Message-ID: <${id}@client.ru>
Content-Type: text/plain; charset=utf-8

${text}
`);
const bridgeEnv = (dir, imapPort, crmPort, extra = {}) => ({
  CRM_URL: `http://127.0.0.1:${crmPort}`,
  CRM_KEY: 'key-test',
  WEBHOOK_SECRET: 'whsec-test',
  MAILBOX: 'sales@demo-firma.ru',
  PORT: '0',
  HOST: '127.0.0.1',
  POLL_SEC: '1',
  CRM_ATTEMPTS: '1',
  STATE_FILE: join(dir, 'state.json'),
  IMAP_HOST: '127.0.0.1',
  IMAP_PORT: String(imapPort),
  IMAP_SECURITY: 'none',
  IMAP_USER: 'sales@demo-firma.ru',
  IMAP_PASSWORD: 'secret',
  ...extra,
});
const readState = dir => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));

test('мостик: 401, 403, 404 — пауза ящика, письмо не пропадает и уходит, когда CRM снова пускает', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ folders: { INBOX: { uidValidity: 7, lastUid: 1 } } }));
  const imap = fakeImap({ messages: [{ uid: 1, raw: LETTER }] });
  // ключ выпущен заново, потом подключение выключено, потом адрес не тот; четвёртый заход CRM принимает
  const refusals = [401, 403, 404];
  const crm = scriptedCrm((body, n) => refusals[n - 1] ?? null);
  const [imapPort, crmPort] = [await listen(imap.server), await listen(crm.server)];
  t.after(() => [imap.server, crm.server].forEach(server => server.close()));
  imap.messages.push({ uid: 2, raw: plainLetter('keep') }, { uid: 3, raw: plainLetter('next') });
  const bridge = await startBridge(bridgeEnv(dir, imapPort, crmPort, { PAUSE_MAX_SEC: '2' }));
  t.after(() => bridge.child.kill());
  await until(() => lastUid(dir, 'INBOX') === 3, 'письма после восстановления', 20_000);
  const posts = crm.calls.filter(call => call.url === '/api/v1/messages').map(call => call.body.message_id);
  assert.deepEqual(posts, ['keep@client.ru', 'keep@client.ru', 'keep@client.ru', 'keep@client.ru', 'next@client.ru']);
  assert.deepEqual(readState(dir).skipped, [], 'ничего не пропущено');
  assert.ok(!existsSync(join(dir, 'dead')), 'мёртвых писем нет');
  const log = bridge.output();
  for (const status of refusals) assert.match(log, new RegExp(`CRM НЕ ПРИНИМАЕТ МОСТИК \\(${status}\\)`));
  // пауза растёт: 1 с, 2 с, дальше не больше PAUSE_MAX_SEC
  assert.match(log, /следующая попытка через 1 с[\s\S]*через 2 с[\s\S]*через 2 с/);
  assert.match(log, /CRM снова принимает мостик/);
});

test('мостик: письмо, которое CRM не берёт (422), — в «мёртвые» со следом; --resend подаёт его заново', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ folders: { INBOX: { uidValidity: 7, lastUid: 1 } } }));
  const imap = fakeImap({ messages: [{ uid: 1, raw: LETTER }] });
  let fixed = false;
  const crm = scriptedCrm(body => (body.message_id === 'bad@client.ru' && !fixed ? 422 : null));
  const [imapPort, crmPort] = [await listen(imap.server), await listen(crm.server)];
  t.after(() => [imap.server, crm.server].forEach(server => server.close()));
  const bad = plainLetter('bad', 'Письмо, которое CRM пока не берёт');
  imap.messages.push({ uid: 2, raw: bad }, { uid: 3, raw: plainLetter('after') });
  const env = bridgeEnv(dir, imapPort, crmPort);
  const bridge = await startBridge(env);
  await until(() => lastUid(dir, 'INBOX') === 3, 'оба письма', 10_000);
  bridge.child.kill();
  assert.ok(
    crm.calls.some(call => call.body.message_id === 'after@client.ru'),
    'письмо за мёртвым дошло',
  );
  const file = join(dir, 'dead', 'incoming-INBOX-7-2.eml');
  assert.equal(readFileSync(file, 'utf8'), bad, 'сырое письмо сохранено целиком');
  const [trace] = readState(dir).skipped;
  assert.deepEqual([trace.folder, trace.uid, trace.message_id, trace.file], ['INBOX', 2, 'bad@client.ru', file]);
  assert.match(trace.reason, /422/);
  assert.match(bridge.output(), /Письмо bad@client\.ru \(UID 2\) не принято CRM: .*422.*Сохранено в /);

  // CRM починили: письмо подаётся заново из файла, файл помечается .sent
  fixed = true;
  const child = spawn(process.execPath, ['tools/bridge-mail/server.js', '--resend', file], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => (output += chunk));
  child.stderr.on('data', chunk => (output += chunk));
  const code = await new Promise(resolve => child.on('exit', resolve));
  assert.equal(code, 0, output);
  assert.match(output, /принято CRM/);
  const again = crm.calls.filter(call => call.body?.message_id === 'bad@client.ru');
  assert.equal(again.length, 2);
  assert.equal(again[1].body.direction, 'incoming');
  assert.ok(existsSync(file + '.sent') && !existsSync(file));
});

test('мостик: письмо, на котором CRM раз за разом отвечает 502, — громкая строка каждые STUCK_WARN заходов, письмо не пропадает', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ folders: { INBOX: { uidValidity: 7, lastUid: 1 } } }));
  const imap = fakeImap({ messages: [{ uid: 1, raw: LETTER }] });
  // CRM падает именно на этом письме, прокси отвечает 502; седьмой заход CRM письмо принимает
  const crm = scriptedCrm((body, n) => (n <= 6 ? 502 : null));
  const [imapPort, crmPort] = [await listen(imap.server), await listen(crm.server)];
  t.after(() => [imap.server, crm.server].forEach(server => server.close()));
  imap.messages.push({ uid: 2, raw: plainLetter('stuck') }, { uid: 3, raw: plainLetter('after') });
  const bridge = await startBridge(bridgeEnv(dir, imapPort, crmPort, { STUCK_WARN: '3' }));
  t.after(() => bridge.child.kill());
  await until(() => /ПИСЬМО ДЕРЖИТ ПОЧТУ ЯЩИКА[^\n]*3 заходов/.test(bridge.output()), 'строка после 3 заходов', 15_000);
  const held = readState(dir).folders.INBOX;
  assert.equal(held.lastUid, 1, 'письмо держит очередь, lastUid на месте');
  assert.deepEqual([held.held.uid, held.held.count], [2, 3]);
  await until(() => lastUid(dir, 'INBOX') === 3, 'письма после того, как CRM приняла', 20_000);
  const log = bridge.output();
  assert.match(
    log,
    /!!! ПИСЬМО ДЕРЖИТ ПОЧТУ ЯЩИКА: stuck@client\.ru \(папка INBOX, UID 2\) — 3 заходов подряд за \d+ мин/,
  );
  assert.match(log, /UID 2\) — 6 заходов подряд/);
  assert.doesNotMatch(log, /— [12457] заходов подряд/, 'строка только каждые STUCK_WARN заходов');
  const posts = crm.calls.filter(call => call.url === '/api/v1/messages').map(call => call.body.message_id);
  assert.deepEqual(posts, [...Array(7).fill('stuck@client.ru'), 'after@client.ru']);
  const state = readState(dir);
  assert.deepEqual(state.skipped, [], 'ничего не пропущено');
  assert.equal(state.folders.INBOX.held, undefined, 'счёт ожидания снят');
  assert.ok(!existsSync(join(dir, 'dead')), 'мёртвых писем нет');
});

test('мостик: папка «мёртвых» не пишется — громкая строка с путём, письмо остаётся в очереди и уходит в «мёртвые» потом', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ folders: { INBOX: { uidValidity: 7, lastUid: 1 } } }));
  // на месте папки — файл: mkdir не создаст её ни у кого, root тоже (права в CI не помеха)
  const deadDir = join(dir, 'dead');
  writeFileSync(deadDir, 'не папка');
  const imap = fakeImap({ messages: [{ uid: 1, raw: LETTER }] });
  const crm = scriptedCrm(body => (body.message_id === 'bad@client.ru' ? 422 : null));
  const [imapPort, crmPort] = [await listen(imap.server), await listen(crm.server)];
  t.after(() => [imap.server, crm.server].forEach(server => server.close()));
  imap.messages.push({ uid: 2, raw: plainLetter('bad') }, { uid: 3, raw: plainLetter('after') });
  const bridge = await startBridge(bridgeEnv(dir, imapPort, crmPort, { DEAD_DIR: deadDir }));
  t.after(() => bridge.child.kill());
  const loud = new RegExp(
    `!!! ПАПКА МЁРТВЫХ ПИСЕМ НЕ ПИШЕТСЯ: ${deadDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(`,
    'g',
  );
  await until(() => (bridge.output().match(loud) || []).length >= 2, 'громкая строка два захода', 15_000);
  assert.equal(lastUid(dir, 'INBOX'), 1, 'lastUid не сдвинулся');
  assert.deepEqual(readState(dir).skipped ?? [], [], 'следа без файла нет');
  assert.ok(!crm.calls.some(call => call.body?.message_id === 'after@client.ru'), 'письма после него ждут');
  assert.match(bridge.output(), /Письмо bad@client\.ru \(UID 2\) CRM не приняла \(.*422.*\); оно остаётся в очереди/);
  assert.doesNotMatch(bridge.output(), /Проверка ящика: E/, 'одна громкая строка на заход, без дубля');

  // место освободили: письмо ложится в «мёртвые», почта идёт дальше
  rmSync(deadDir);
  await until(() => lastUid(dir, 'INBOX') === 3, 'почта пошла', 15_000);
  assert.ok(existsSync(join(deadDir, 'incoming-INBOX-7-2.eml')));
  assert.ok(crm.calls.some(call => call.body?.message_id === 'after@client.ru'));
});

test('мостик: файл письма из CRM — только с адреса CRM, чужой адрес — отказ и строка в журнале', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const imap = fakeImap();
  const smtp = fakeSmtp();
  const crm = fakeCrm();
  const stranger = [];
  const other = http.createServer((req, res) => {
    stranger.push(req.url);
    res.writeHead(200).end('чужой файл');
  });
  const [imapPort, smtpPort, crmPort, otherPort] = [
    await listen(imap.server),
    await listen(smtp.server),
    await listen(crm.server),
    await listen(other),
  ];
  t.after(() => [imap.server, smtp.server, crm.server, other].forEach(server => server.close()));
  const bridge = await startBridge(
    bridgeEnv(dir, imapPort, crmPort, { POLL_SEC: '60', SMTP_PORT: String(smtpPort), SMTP_SECURITY: 'none' }),
  );
  t.after(() => bridge.child.kill());
  const hook = async data => {
    const raw = JSON.stringify({ type: 'message.send', data });
    const ts = Math.floor(Date.now() / 1000);
    const signature = 'sha256=' + createHmac('sha256', 'whsec-test').update(`${ts}.${raw}`).digest('hex');
    const reply = await fetch(`http://127.0.0.1:${bridge.port}/webhook`, {
      method: 'POST',
      headers: { 'X-Today-CRM-Timestamp': String(ts), 'X-Today-CRM-Signature': signature },
      body: raw,
    });
    assert.equal(reply.status, 200);
    return until(
      () => crm.calls.find(call => call.method === 'PATCH' && call.url === `/api/v1/messages/${data.id}`),
      'итог отправки',
    );
  };
  const base = {
    channel: 'email',
    from: 'sales@demo-firma.ru',
    to: ['irina@client.ru'],
    subject: 'Счёт',
    text: 'Счёт во вложении',
    message_id: 'files@demo-firma.ru',
  };
  let id = 60;
  for (const url of [
    `http://127.0.0.1:${otherPort}/file/1`,
    `http://localhost:${crmPort}/file/1`,
    'file:///etc/passwd',
  ])
    assert.equal(
      (await hook({ ...base, id: ++id, attachments: [{ name: 'Счёт.pdf', url }] })).body.status,
      'failed',
      url,
    );
  assert.deepEqual(stranger, [], 'чужой адрес мостик не открывал');
  assert.equal(smtp.mails.length, 0);
  assert.match(bridge.output(), /Файл «Счёт\.pdf»: ссылка не на адрес CRM \(http:\/\/127\.0\.0\.1:\d+\) — отказ/);
  // свой адрес — файл скачан и ушёл с письмом
  const ok = await hook({
    ...base,
    id: 70,
    attachments: [{ name: 'Счёт.pdf', url: `http://127.0.0.1:${crmPort}/file/1` }],
  });
  assert.equal(ok.body.status, 'sent');
  assert.equal(parseMessage(Buffer.from(smtp.mails[0].data)).attachments[0].name, 'Счёт.pdf');
});

test('MIME: картинки подписи (inline с cid: из HTML) — не вложения, обычные файлы с Content-ID — вложения', () => {
  const png = b64('\x89PNG logo');
  const raw = crlf(`From: Ирина <irina@client.ru>
To: sales@demo-firma.ru
Subject: Logo
Message-ID: <logo@client.ru>
Content-Type: multipart/mixed; boundary="mix"

--mix
Content-Type: multipart/related; boundary="rel"

--rel
Content-Type: multipart/alternative; boundary="alt"

--alt
Content-Type: text/plain; charset=utf-8

Текст письма
--alt
Content-Type: text/html; charset=utf-8

<p>Текст письма</p><img src="cid:logo@client.ru"><img src='CID:sign%20two@client.ru'>
--alt--
--rel
Content-Type: image/png; name="logo.png"
Content-Disposition: inline; filename="logo.png"
Content-ID: <logo@client.ru>
Content-Transfer-Encoding: base64

${png}
--rel
Content-Type: image/png
Content-ID: <sign two@client.ru>
Content-Transfer-Encoding: base64

${png}
--rel
Content-Type: image/png; name="photo.png"
Content-Disposition: inline; filename="photo.png"
Content-ID: <photo@client.ru>
Content-Transfer-Encoding: base64

${png}
--rel--
--mix
Content-Type: application/pdf; name="kp.pdf"
Content-Disposition: attachment; filename="kp.pdf"
Content-ID: <logo@client.ru>
Content-Transfer-Encoding: base64

${b64('%PDF-1.4')}
--mix--
`);
  const mail = parseMessage(Buffer.from(raw, 'utf8'));
  // logo.png и безымянная картинка — внутри HTML; photo.png не упомянута в HTML, kp.pdf — «attachment»
  assert.deepEqual(
    mail.attachments.map(file => file.name),
    ['photo.png', 'kp.pdf'],
  );
  assert.ok(mail.attachments.every(file => !('cid' in file)));
});

test('MIME: ASCII-имя со спецзнаками в From — в кавычках по RFC 5322, не-ASCII — словами RFC 2047', () => {
  const build = fromName =>
    buildMessage({
      from: 'sales@demo-firma.ru',
      fromName,
      to: ['a@b.ru'],
      subject: 's',
      text: 't',
      messageId: 'x@b.ru',
    });
  const header = raw => /^From: (.*)$/m.exec(raw.toString('latin1'))[1].trim();
  assert.equal(header(build('Anna Petrova')), 'Anna Petrova <sales@demo-firma.ru>');
  assert.equal(header(build('Petrova, Anna')), '"Petrova, Anna" <sales@demo-firma.ru>');
  const tricky = 'Anna "Boss" <boss@evil.ru>, \\ Sales; Dept.';
  assert.equal(header(build(tricky)), '"Anna \\"Boss\\" <boss@evil.ru>, \\\\ Sales; Dept." <sales@demo-firma.ru>');
  const mail = parseMessage(build(tricky));
  assert.equal(mail.from, `${tricky} <sales@demo-firma.ru>`, 'читается обратно одним адресом');
  assert.match(header(build('Анна, отдел продаж')), /^=\?UTF-8\?B\?[^ ]+\?= <sales@demo-firma\.ru>$/);
  assert.equal(parseMessage(build('Анна, отдел продаж')).from, 'Анна, отдел продаж <sales@demo-firma.ru>');
});

// --- TLS и STARTTLS: без внешней сети, сервер-заглушка видит, началось ли рукопожатие TLS (ClientHello: 0x16 0x03) ---

function tlsProbe({ greeting = null, answer = () => null } = {}) {
  const log = [];
  const server = net.createServer(socket => {
    if (greeting) socket.write(greeting);
    socket.on('data', chunk => {
      if (chunk[0] === 0x16 && chunk[1] === 0x03) {
        log.push('TLS');
        return socket.destroy();
      }
      for (const line of chunk.toString('latin1').split('\r\n').filter(Boolean)) {
        log.push(line.replace(/^(\S+ LOGIN|AUTH PLAIN) .*/, '$1'));
        const out = answer(line);
        if (out) socket.write(out);
      }
    });
    socket.on('error', () => {});
  });
  return { server, log };
}

test('IMAP: tls — сразу рукопожатие, starttls — команда и рукопожатие до входа, отказ STARTTLS и неизвестный режим — ошибка', async t => {
  const direct = tlsProbe();
  const port = await listen(direct.server);
  t.after(() => direct.server.close());
  await assert.rejects(connectImap({ host: '127.0.0.1', port, security: 'tls', timeoutMs: 5000 }));
  assert.deepEqual(direct.log, ['TLS'], 'до TLS ни одной команды открытым текстом');

  const upgrade = tlsProbe({
    greeting: '* OK ready\r\n',
    answer: line => (/^A1 STARTTLS$/.test(line) ? 'A1 OK begin TLS\r\n' : null),
  });
  const upgradePort = await listen(upgrade.server);
  t.after(() => upgrade.server.close());
  await assert.rejects(connectImap({ host: '127.0.0.1', port: upgradePort, security: 'starttls', timeoutMs: 5000 }));
  assert.deepEqual(upgrade.log, ['A1 STARTTLS', 'TLS']);

  const refused = tlsProbe({
    greeting: '* OK ready\r\n',
    answer: line => (/^A1 STARTTLS$/.test(line) ? 'A1 BAD STARTTLS not supported\r\n' : null),
  });
  const refusedPort = await listen(refused.server);
  t.after(() => refused.server.close());
  await assert.rejects(
    connectImap({ host: '127.0.0.1', port: refusedPort, security: 'starttls', timeoutMs: 5000 }),
    /STARTTLS/,
  );
  assert.deepEqual(refused.log, ['A1 STARTTLS'], 'пароль не ушёл');

  // опечатка в режиме не должна молча стать соединением без шифрования
  for (const security of ['ssl', 'TLS', '']) {
    await assert.rejects(connectImap({ host: 'imap.example.com', port: 993, security }), /режим/, security);
  }
});

test('SMTP: tls — сразу рукопожатие, starttls — EHLO, STARTTLS и рукопожатие до AUTH, без STARTTLS у сервера — отказ', async t => {
  const mail = {
    user: 'sales@demo-firma.ru',
    password: 'secret',
    from: 'a@b.ru',
    to: ['c@d.ru'],
    raw: Buffer.from('x'),
  };
  const direct = tlsProbe();
  const port = await listen(direct.server);
  t.after(() => direct.server.close());
  await assert.rejects(sendMail({ ...mail, host: '127.0.0.1', port, security: 'tls', timeoutMs: 5000 }));
  assert.deepEqual(direct.log, ['TLS']);

  const ehlo = starttls => line => {
    if (/^EHLO /.test(line)) return `250-fake\r\n${starttls ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN\r\n`;
    if (line === 'STARTTLS') return '220 go ahead\r\n';
    return '500 unknown\r\n';
  };
  const upgrade = tlsProbe({ greeting: '220 fake\r\n', answer: ehlo(true) });
  const upgradePort = await listen(upgrade.server);
  t.after(() => upgrade.server.close());
  await assert.rejects(
    sendMail({ ...mail, host: '127.0.0.1', port: upgradePort, security: 'starttls', timeoutMs: 5000 }),
  );
  assert.deepEqual(upgrade.log, ['EHLO bridge-mail', 'STARTTLS', 'TLS']);

  const plain = tlsProbe({ greeting: '220 fake\r\n', answer: ehlo(false) });
  const plainPort = await listen(plain.server);
  t.after(() => plain.server.close());
  await assert.rejects(
    sendMail({ ...mail, host: '127.0.0.1', port: plainPort, security: 'starttls', timeoutMs: 5000 }),
    /STARTTLS/,
  );
  assert.deepEqual(plain.log, ['EHLO bridge-mail'], 'без STARTTLS пароль не ушёл');

  for (const security of ['ssl', 'TLS', ''])
    await assert.rejects(sendMail({ ...mail, host: 'smtp.example.com', port: 465, security }), /режим/, security);
});
