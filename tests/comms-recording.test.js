// Запись звонка и вложения сервиса: GET /api/communications/:id/recording
// и GET /api/communications/:id/files/:n. Адрес сервиса (часто с токеном) не уходит в браузер ни в одном ответе: в ленте
// вместо recording_url — has_recording, вместо external_files_json — external_files [{ n, name, mime, size }]. CRM
// сама запрашивает адрес (проверка при каждом запросе, без перенаправлений), отдаёт поток с Range, без кэша, с пределом
// 50 МБ и пределом потоков: 2 на сотрудника (429) и 20 на всю CRM (503). Демо-записи demo:<файл> — только в образе демо.
// Внешний сервис — createServer из node:http, как в tests/webhook-worker.test.js
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { startApi, uniq } from './api-harness.mjs';

// сервис записи слушает 127.0.0.1: тест разрешает этот адрес и имя media.test списком записи и вложений (только для
// тестов; список вебхуков сюда не действует — отдельный тест ниже)
const MEDIA_HOSTS = '127.0.0.1,media.test';
process.env.TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS = MEDIA_HOSTS;
// демо-записи: своя папка теста вместо deploy/demo/recordings/
const demoDir = mkdtempSync(join(tmpdir(), 'today-crm-demo-recordings-'));
const DEMO_BYTES = Buffer.alloc(300, 7);
writeFileSync(join(demoDir, 'demo-call-1.mp3'), DEMO_BYTES);
writeFileSync(join(demoDir, 'notes.txt'), 'не запись');
process.env.TODAY_CRM_DEMO_RECORDINGS = demoDir;
after(() => rmSync(demoDir, { recursive: true, force: true }));

const api = await startApi('comms-recording');
const { db, admin, stages, owner } = api;
const activeStage = stages.find(stage => stage.kind === 'active');
const { oldToRights, roleForRights } = await import('../server/access/migrate.js');

// --- внешний сервис ---
const AUDIO = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const MB = 1024 * 1024;
const seen = []; // запросы к сервису: путь и заголовки
const held = []; // ответы сервиса, которые держит тест
const upstream = createServer((req, res) => {
  seen.push({ url: req.url, headers: req.headers });
  const path = req.url.split('?')[0];
  if (path === '/rec.mp3' || path === '/file.bin') {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])];
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Range': `bytes ${from}-${to}/${AUDIO.length}`,
        'Content-Length': to - from + 1,
        'Accept-Ranges': 'bytes',
        'Set-Cookie': 'upstream=secret',
      });
      return res.end(AUDIO.subarray(from, to + 1));
    }
    res.writeHead(200, {
      'Content-Type': path === '/rec.mp3' ? 'audio/mpeg' : 'text/html',
      'Content-Length': AUDIO.length,
      'Accept-Ranges': 'bytes',
      'Set-Cookie': 'upstream=secret',
    });
    return res.end(AUDIO);
  }
  if (path === '/redirect') {
    res.writeHead(302, { Location: '/rec.mp3' });
    return res.end();
  }
  if (path === '/missing') {
    res.writeHead(404);
    return res.end('нет');
  }
  if (path === '/declared-huge') {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': 60 * MB });
    return res.write(Buffer.alloc(64 * 1024));
  }
  if (path === '/huge') {
    // поток без длины: 64 КБ за раз, пока CRM не оборвёт
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    const chunk = Buffer.alloc(64 * 1024, 1);
    let sent = 0;
    const pump = () => {
      while (sent < 70 * MB && !res.destroyed) {
        sent += chunk.length;
        if (!res.write(chunk)) return res.once('drain', pump);
      }
      if (!res.destroyed) res.end();
    };
    upstreamHuge.closed = false;
    res.on('close', () => (upstreamHuge.closed = true));
    return pump();
  }
  if (path === '/hold') {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    res.write(Buffer.alloc(16, 1));
    held.push(res);
    return;
  }
  res.writeHead(500);
  res.end();
});
const upstreamHuge = { closed: true };
const port = await new Promise(ready => upstream.listen(0, '127.0.0.1', () => ready(upstream.address().port)));
after(async () => {
  for (const res of held) res.destroy();
  upstream.closeAllConnections();
  await new Promise(closed => upstream.close(closed));
});
const at = path => `http://127.0.0.1:${port}${path}`;

const sleep = ms => new Promise(wake => setTimeout(wake, ms));
async function waitFor(check, ms = 3000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(20)) if (await check()) return true;
  return false;
}

// --- данные ---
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

function newDeal(ownerId = owner.id) {
  return Number(
    db.prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)').run(uniq('Сделка'), activeStage.id, ownerId)
      .lastInsertRowid,
  );
}
function newLead({ status = 'pending', resolvedBy = null } = {}) {
  return Number(
    db
      .prepare('INSERT INTO inbox_leads (pipeline_id,title,status,resolved_by) VALUES (?,?,?,?)')
      .run(activeStage.pipeline_id, uniq('Заявка'), status, resolvedBy).lastInsertRowid,
  );
}
// звонок или сообщение подключения прямо в базе: адреса не проходят проверку API (127.0.0.1, demo:)
function comm({
  deal = null,
  lead = null,
  recording = null,
  files = [],
  peer = '+7 916 111-22-33',
  kind = 'call',
} = {}) {
  return Number(
    db
      .prepare(
        `INSERT INTO deal_communications (deal_id,inbox_lead_id,kind,direction,body,source,peer,status,recording_url,
          external_files_json,seen_at) VALUES (?,?,?,'incoming',?,'integration',?,?,?,?,CURRENT_TIMESTAMP)`,
      )
      .run(
        deal,
        lead,
        kind,
        kind === 'call' ? '' : 'Привет',
        peer,
        kind === 'call' ? 'answered' : null,
        recording,
        JSON.stringify(files),
      ).lastInsertRowid,
  );
}
const recording = id => `/communications/${id}/recording`;
const file = (id, n) => `/communications/${id}/files/${n}`;
const get = (client, path, headers = {}) => client.raw(path, { headers });

const full = await member('Менеджер записи');
const noDetails = await member('Без контактов', { drop: ['see.contact_details'] });
const noFiles = await member('Без файлов', { drop: ['see.files'] });
const noNotes = await member('Без переписки', { drop: ['see.notes'] });
const noInbox = await member('Без входящих', { drop: ['section.inbox'] });
const ownOnly = await member('Только свои', { scope: 'own' });

test('лента: адреса сервиса не уходят, вместо них has_recording и external_files', async () => {
  const deal = newDeal();
  const call = comm({ deal, recording: at('/rec.mp3?token=REC-CANARY') });
  const message = comm({
    deal,
    kind: 'message',
    files: [
      { url: at('/file.bin?token=FILE-CANARY'), name: 'Счёт.pdf', mime: 'application/pdf', size: 1000 },
      { url: at('/file.bin?token=FILE-CANARY-2'), name: 'фото.jpg', mime: 'image/jpeg', size: null },
    ],
  });
  const bare = comm({ deal });
  for (const client of [admin, full.client]) {
    const reply = await get(client, `/deals/${deal}`);
    const text = await reply.text();
    assert.equal(reply.status, 200);
    assert.ok(!text.includes('CANARY'), 'адрес сервиса в карточке');
    const rows = Object.fromEntries(JSON.parse(text).communications.map(row => [row.id, row]));
    for (const row of Object.values(rows)) {
      assert.ok(!('recording_url' in row) && !('external_files_json' in row), JSON.stringify(row));
    }
    assert.equal(rows[call].has_recording, true);
    assert.equal(rows[bare].has_recording, false);
    assert.deepEqual(rows[call].external_files, []);
    assert.deepEqual(rows[message].external_files, [
      { n: 0, name: 'Счёт.pdf', mime: 'application/pdf', size: 1000 },
      { n: 1, name: 'фото.jpg', mime: 'image/jpeg', size: null },
    ]);
    assert.equal(rows[call].peer, '+7 916 111-22-33');
  }
});

test('без see.contact_details: peer «скрыто», has_recording есть, запись и вложения — 404', async () => {
  const deal = newDeal();
  const call = comm({ deal, recording: at('/rec.mp3') });
  const message = comm({
    deal,
    kind: 'message',
    files: [{ url: at('/file.bin'), name: 'Паспорт +7 916 111-22-33.pdf', mime: 'application/pdf', size: 1 }],
  });
  const card = await noDetails.client.get(`/deals/${deal}`);
  const rows = Object.fromEntries(card.communications.map(row => [row.id, row]));
  assert.equal(rows[call].peer, 'скрыто');
  assert.equal(rows[call].has_recording, true);
  assert.equal(rows[message].external_files[0].name, 'Паспорт скрыто.pdf');
  const before = seen.length;
  assert.equal((await get(noDetails.client, recording(call))).status, 404);
  assert.equal((await get(noDetails.client, file(message, 0))).status, 404);
  assert.equal(seen.length, before, 'сервис не запрашивался');
  // с правом — 200
  assert.equal((await get(full.client, recording(call))).status, 200);
});

test('без see.files: вложений в ленте нет, маршрут 404; без see.notes — переписки нет, запись 404', async () => {
  const deal = newDeal();
  const call = comm({ deal, recording: at('/rec.mp3') });
  const message = comm({
    deal,
    kind: 'message',
    files: [{ url: at('/file.bin'), name: 'a.pdf', mime: 'application/pdf', size: 1 }],
  });
  const card = await noFiles.client.get(`/deals/${deal}`);
  assert.deepEqual(card.communications.find(row => row.id === message).external_files, []);
  assert.equal((await get(noFiles.client, file(message, 0))).status, 404);
  assert.equal((await get(noFiles.client, recording(call))).status, 200, 'запись — без see.files');
  assert.deepEqual((await noNotes.client.get(`/deals/${deal}`)).communications, []);
  assert.equal((await get(noNotes.client, recording(call))).status, 404);
  assert.equal((await get(noNotes.client, file(message, 0))).status, 404);
});

test('Range: bytes=0-99 → 206 и 100 байт; no-store, nosniff, куки сервису не уходят и от него не приходят', async () => {
  const call = comm({ deal: newDeal(), recording: at('/rec.mp3?token=t1') });
  const reply = await get(full.client, recording(call), { Range: 'bytes=0-99' });
  assert.equal(reply.status, 206);
  const body = Buffer.from(await reply.arrayBuffer());
  assert.equal(body.length, 100);
  assert.deepEqual(body, AUDIO.subarray(0, 100));
  assert.equal(reply.headers.get('content-range'), `bytes 0-99/${AUDIO.length}`);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(reply.headers.get('content-type'), 'audio/mpeg');
  assert.equal(reply.headers.get('set-cookie'), null);
  const asked = seen.at(-1);
  assert.equal(asked.url, '/rec.mp3?token=t1');
  assert.equal(asked.headers.range, 'bytes=0-99');
  assert.equal(asked.headers.cookie, undefined, 'кука сессии CRM не уходит сервису');
  // без Range — весь файл, 200 и длина
  const whole = await get(full.client, recording(call));
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('content-length'), String(AUDIO.length));
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), AUDIO);
  // кривой Range сервису не передаётся
  await (await get(full.client, recording(call), { Range: 'items=1-2' })).arrayBuffer();
  assert.equal(seen.at(-1).headers.range, undefined);
});

test('невидимая сделка, чужая заявка, нет записи, нет адреса — 404; видимая заявка — 200', async () => {
  const hidden = comm({ deal: newDeal(owner.id), recording: at('/rec.mp3') });
  assert.equal((await get(ownOnly.client, recording(hidden))).status, 404);
  assert.equal((await get(full.client, recording(hidden))).status, 200);
  // заявка ждёт разбора — видна всем с «Входящими»
  const pending = comm({ lead: newLead(), recording: at('/rec.mp3') });
  assert.equal((await get(ownOnly.client, recording(pending))).status, 200);
  assert.equal((await get(noInbox.client, recording(pending))).status, 404);
  // разобранная другим — при «свои» не видна
  const resolved = comm({ lead: newLead({ status: 'rejected', resolvedBy: owner.id }), recording: at('/rec.mp3') });
  assert.equal((await get(ownOnly.client, recording(resolved))).status, 404);
  assert.equal((await get(full.client, recording(resolved))).status, 200);
  const none = comm({ deal: newDeal() });
  assert.equal((await get(full.client, recording(none))).status, 404);
  assert.equal((await get(full.client, recording(99999999))).status, 404);
  assert.equal((await get(full.client, '/communications/abc/recording')).status, 404);
  // вложение вне списка
  const message = comm({ deal: newDeal(), kind: 'message', files: [{ url: at('/file.bin'), name: 'a', mime: '' }] });
  for (const n of ['1', '-1', 'x', '00']) assert.equal((await get(full.client, file(message, n))).status, 404, n);
  // без входа — 401
  assert.equal((await api.newClient().raw(recording(hidden))).status, 401);
});

test('имя резолвится в 127.0.0.1 — отказ без соединения; частный адрес в базе — отказ', async () => {
  const lookup = mock.method(dns.promises, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }]);
  try {
    const call = comm({ deal: newDeal(), recording: 'https://records.example.com/rec.mp3' });
    const reply = await get(full.client, recording(call));
    assert.equal(reply.status, 502);
    assert.equal(lookup.mock.callCount() > 0, true, 'имя проверено при запросе');
  } finally {
    lookup.mock.restore();
  }
  const before = seen.length;
  for (const url of ['https://10.0.0.5/rec.mp3', 'http://records.example.com/rec.mp3', 'ftp://x/y', 'не адрес']) {
    const call = comm({ deal: newDeal(), recording: url });
    assert.equal((await get(full.client, recording(call))).status, 502, url);
  }
  assert.equal(seen.length, before);
});

test('перенаправление не выполняется: 302 у сервиса → 502; 404 у сервиса → 404', async () => {
  const before = seen.length;
  const call = comm({ deal: newDeal(), recording: at('/redirect') });
  const reply = await get(full.client, recording(call));
  assert.equal(reply.status, 502);
  assert.equal(reply.headers.get('location'), null);
  assert.equal(seen.length, before + 1, 'по адресу перенаправления CRM не ходила');
  const missing = comm({ deal: newDeal(), recording: at('/missing') });
  assert.equal((await get(full.client, recording(missing))).status, 404);
});

test('ответ сервиса больше 50 МБ — обрыв, сервер жив; объявленная длина больше 50 МБ — 502 сразу', async () => {
  const declared = comm({ deal: newDeal(), recording: at('/declared-huge') });
  assert.equal((await get(full.client, recording(declared))).status, 502);
  const call = comm({ deal: newDeal(), recording: at('/huge') });
  const reply = await get(full.client, recording(call));
  assert.equal(reply.status, 200);
  let received = 0;
  let broken = false;
  try {
    for await (const chunk of reply.body) received += chunk.length;
  } catch {
    broken = true;
  }
  assert.ok(broken, 'поток оборван');
  assert.ok(received <= 50 * MB, `получено ${received}`);
  assert.ok(await waitFor(() => upstreamHuge.closed), 'соединение с сервисом закрыто');
  // сервер жив и счётчик потоков отпущен
  assert.equal((await admin.raw('/status')).status, 200);
  const again = comm({ deal: newDeal(), recording: at('/rec.mp3') });
  for (let i = 0; i < 3; i++)
    assert.equal((await (await get(full.client, recording(again))).arrayBuffer()).byteLength, 1000);
});

// открыть поток записи, который сервис держит; ответ — fetch с заголовками
async function hold(client) {
  const call = comm({ deal: newDeal(), recording: at('/hold') });
  const waiting = held.length;
  const reply = await get(client, recording(call));
  if (reply.status === 200) assert.ok(await waitFor(() => held.length > waiting));
  return reply;
}
async function releaseAll(replies) {
  for (const reply of replies) await reply.body?.cancel().catch(() => {});
  for (const res of held.splice(0)) res.end();
}

test('потоки: третий у одного сотрудника — 429, обрыв клиентом отпускает счётчик', async () => {
  const user = await member('Слушатель');
  const first = await hold(user.client);
  const second = await hold(user.client);
  assert.deepEqual([first.status, second.status], [200, 200]);
  const third = await get(user.client, recording(comm({ deal: newDeal(), recording: at('/rec.mp3') })));
  assert.equal(third.status, 429);
  assert.ok(third.headers.get('retry-after'));
  // другой сотрудник в это время слушает
  assert.equal(
    (await (await get(full.client, recording(comm({ deal: newDeal(), recording: at('/rec.mp3') })))).arrayBuffer())
      .byteLength,
    1000,
  );
  // клиент закрыл плеер — место освободилось без ответа сервиса
  await first.body.cancel();
  const fresh = comm({ deal: newDeal(), recording: at('/rec.mp3') });
  assert.ok(await waitFor(async () => (await get(user.client, recording(fresh))).status === 200));
  await releaseAll([second]);
});

test('потоки: 20 на всю CRM — следующий 503 с Retry-After; после конца — снова 200', { timeout: 30000 }, async () => {
  const listeners = [{ client: admin }];
  for (let i = 0; i < 9; i++) listeners.push(await member(`Слушатель ${i}`));
  const open = [];
  for (const { client } of listeners) for (let k = 0; k < 2; k++) open.push(await hold(client));
  assert.ok(
    open.every(reply => reply.status === 200),
    open.map(reply => reply.status).join(),
  );
  const extra = await member('Двадцать первый');
  const busy = await get(extra.client, recording(comm({ deal: newDeal(), recording: at('/rec.mp3') })));
  assert.equal(busy.status, 503);
  assert.ok(Number(busy.headers.get('retry-after')) > 0);
  await releaseAll(open);
  const fresh = comm({ deal: newDeal(), recording: at('/rec.mp3') });
  assert.ok(await waitFor(async () => (await get(extra.client, recording(fresh))).status === 200));
});

test('вложение: имя по RFC 5987, безопасный тип — как есть, остальное — octet-stream и attachment', async () => {
  const files = [
    { url: at('/file.bin?token=a'), name: 'Счёт №1 (копия)\'s".pdf', mime: 'application/pdf', size: 1000 },
    { url: at('/file.bin?token=b'), name: 'страница.html', mime: 'text/html', size: 1000 },
    { url: at('/file.bin?token=c'), name: 'рисунок.svg', mime: 'image/svg+xml', size: 1000 },
    { url: at('/file.bin?token=d'), name: 'фото.png', mime: 'image/png', size: 1000 },
    { url: at('/file.bin?token=e'), name: '', mime: '', size: null },
  ];
  const message = comm({ deal: newDeal(), kind: 'message', files });
  const answers = [];
  for (let n = 0; n < files.length; n++) {
    const reply = await get(full.client, file(message, n));
    assert.equal(reply.status, 200);
    assert.deepEqual(Buffer.from(await reply.arrayBuffer()), AUDIO);
    assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    answers.push([reply.headers.get('content-type'), reply.headers.get('content-disposition')]);
  }
  assert.deepEqual(answers[0], [
    'application/pdf',
    'inline; filename="file"; filename*=UTF-8\'\'%D0%A1%D1%87%D1%91%D1%82%20%E2%84%961%20%28%D0%BA%D0%BE%D0%BF%D0%B8%D1%8F%29%27s%22.pdf',
  ]);
  assert.equal(answers[1][0], 'application/octet-stream', 'text/html сервиса не отдаётся как страница');
  assert.match(answers[1][1], /^attachment; /);
  assert.equal(answers[2][0], 'application/octet-stream', 'SVG — не картинка для показа');
  assert.equal(answers[3][0], 'image/png');
  assert.match(answers[4][1], /^attachment; filename="file"; filename\*=UTF-8''file$/);
  assert.equal(seen.at(-1).url, '/file.bin?token=e');
});

test('демо-запись demo:<файл> — только при VITE_PUBLIC_DEMO=1 и только файл из папки', async () => {
  const call = comm({ deal: newDeal(), recording: 'demo:demo-call-1.mp3' });
  const card = await admin.get(
    `/deals/${db.prepare('SELECT deal_id FROM deal_communications WHERE id=?').get(call).deal_id}`,
  );
  assert.equal(card.communications.find(row => row.id === call).has_recording, true);
  const previous = process.env.VITE_PUBLIC_DEMO;
  try {
    delete process.env.VITE_PUBLIC_DEMO;
    assert.equal((await get(full.client, recording(call))).status, 404);
    process.env.VITE_PUBLIC_DEMO = '1';
    const reply = await get(full.client, recording(call), { Range: 'bytes=0-99' });
    assert.equal(reply.status, 206);
    assert.equal((await reply.arrayBuffer()).byteLength, 100);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    const whole = await get(full.client, recording(call));
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), DEMO_BYTES);
    for (const name of ['../crm.db', 'notes.txt', 'missing.mp3', '.hidden.mp3', 'demo-call-1.mp3/..', '']) {
      const other = comm({ deal: newDeal(), recording: `demo:${name}` });
      assert.equal((await get(full.client, recording(other))).status, 404, name);
    }
    // права те же
    assert.equal((await get(noDetails.client, recording(call))).status, 404);
  } finally {
    if (previous === undefined) delete process.env.VITE_PUBLIC_DEMO;
    else process.env.VITE_PUBLIC_DEMO = previous;
  }
});

test('адреса сервиса нет ни в одном ответе: лента, история, журнал, поиск, «Входящие» и MCP', async () => {
  const word = uniq('Канарейка').split(' ')[1];
  const deal = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)')
      .run(`Сделка ${word}`, activeStage.id, owner.id).lastInsertRowid,
  );
  comm({ deal, recording: at('/rec.mp3?token=LEAK-REC') });
  comm({
    deal,
    kind: 'message',
    files: [{ url: at('/file.bin?token=LEAK-FILE'), name: 'a.pdf', mime: 'application/pdf', size: 1 }],
  });
  const lead = newLead();
  comm({ lead, recording: at('/rec.mp3?token=LEAK-LEAD') });
  comm({ lead, kind: 'message', files: [{ url: at('/file.bin?token=LEAK-LEADFILE'), name: 'b', mime: '', size: 1 }] });
  const key = await admin.post('/me/keys', { kind: 'mcp', name: 'Агент' }, 201);
  const mcp = async (name, args) => {
    const reply = await fetch(`${api.base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${key.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return reply.text();
  };
  const answers = {
    card: await (await get(admin, `/deals/${deal}`)).text(),
    activity: await (await get(admin, `/deals/${deal}/activity`)).text(),
    journal: await (await get(admin, '/reports/journal')).text(),
    search: await (await get(admin, `/search?q=${encodeURIComponent(word)}`)).text(),
    inbox: await (await get(admin, '/inbox')).text(),
    get_lead: await mcp('get_lead', { lead_id: deal, with: 'contacts' }),
    list_notes: await mcp('list_notes', { entity_id: deal }),
  };
  assert.ok(answers.search.includes(String(deal)), 'поиск нашёл сделку');
  assert.ok(answers.list_notes.includes('Привет'), 'MCP видит переписку');
  for (const [where, text] of Object.entries(answers)) {
    assert.ok(!text.includes('LEAK-'), `${where}: ${text.slice(0, 300)}`);
    assert.ok(!text.includes(`127.0.0.1:${port}`), where);
  }
});

// переменные окружения на время теста
async function withEnv(values, run) {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(before))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}

test('список вебхуков не открывает запись: 127.0.0.1 при ALLOW_LOCAL_WEBHOOKS и WEBHOOK_ALLOWED_HOSTS — 502', async () => {
  const call = comm({ deal: newDeal(), recording: at('/rec.mp3') });
  const before = seen.length;
  await withEnv(
    {
      TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS: undefined,
      TODAY_CRM_ALLOW_LOCAL_WEBHOOKS: '1',
      TODAY_CRM_WEBHOOK_ALLOWED_HOSTS: '127.0.0.1',
    },
    async () => {
      assert.equal((await get(full.client, recording(call))).status, 502);
      const message = comm({
        deal: newDeal(),
        kind: 'message',
        files: [{ url: at('/file.bin'), name: 'a', mime: '' }],
      });
      assert.equal((await get(full.client, file(message, 0))).status, 502);
    },
  );
  assert.equal(seen.length, before, 'внутренний адрес не запрашивался');
  // списком записи и вложений — можно
  assert.equal((await get(full.client, recording(call))).status, 200);
});

test('HEAD: заголовки без тела, соединение с сервисом закрыто, место потока свободно', async () => {
  const call = comm({ deal: newDeal(), recording: at('/huge') });
  for (let i = 0; i < 3; i++) {
    const reply = await full.client.raw(recording(call), { method: 'HEAD' });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get('content-type'), 'audio/mpeg');
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    assert.equal((await reply.arrayBuffer()).byteLength, 0);
    assert.ok(await waitFor(() => upstreamHuge.closed), 'соединение с сервисом закрыто');
  }
  const whole = comm({ deal: newDeal(), recording: at('/rec.mp3') });
  const head = await full.client.raw(recording(whole), { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), String(AUDIO.length));
  assert.equal((await get(full.client, recording(whole))).status, 200);
});

test('DNS не ответил за OUTBOUND_TIMEOUT_MS — 504, место потока свободно', { timeout: 20000 }, async () => {
  const user = await member('Ждёт DNS');
  const lookup = mock.method(dns.promises, 'lookup', () => new Promise(() => {}));
  try {
    const call = comm({ deal: newDeal(), recording: 'https://slow-dns.example.com/rec.mp3' });
    const started = Date.now();
    const [first, second] = await Promise.all([get(user.client, recording(call)), get(user.client, recording(call))]);
    assert.deepEqual([first.status, second.status], [504, 504]);
    assert.ok(Date.now() - started < 9000, 'ответ к пределу ожидания');
  } finally {
    lookup.mock.restore();
  }
  // оба места отпущены: снова два потока
  const fresh = comm({ deal: newDeal(), recording: at('/rec.mp3') });
  const replies = await Promise.all([get(user.client, recording(fresh)), get(user.client, recording(fresh))]);
  assert.deepEqual(
    replies.map(reply => reply.status),
    [200, 200],
  );
});

test('соединение — ровно на проверенный адрес: второй ответ DNS в том же запросе не используется', async () => {
  let fresh = true;
  const lookup = mock.method(dns.promises, 'lookup', async () => {
    // первый ответ — сервис теста, дальше — другой адрес (смена адреса имени между проверкой и соединением)
    const address = fresh ? '127.0.0.1' : '192.0.2.1';
    fresh = false;
    return [{ address, family: 4 }];
  });
  try {
    const call = comm({ deal: newDeal(), recording: `http://media.test:${port}/rec.mp3?pin=1` });
    for (let i = 0; i < 2; i++) {
      fresh = true;
      const reply = await get(full.client, recording(call));
      assert.equal(reply.status, 200);
      assert.deepEqual(Buffer.from(await reply.arrayBuffer()), AUDIO);
      assert.equal(seen.at(-1).url, '/rec.mp3?pin=1');
      assert.equal(seen.at(-1).headers.host, `media.test:${port}`);
    }
    assert.equal(lookup.mock.callCount(), 2, 'одно обращение к DNS на запрос');
  } finally {
    lookup.mock.restore();
  }
});
