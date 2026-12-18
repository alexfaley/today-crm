import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import { FAKE_BASE, FAKE_TOKEN, fakeAmoFetch } from './fixtures/amo/fake-amo.mjs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { startServer } from './access-helpers.mjs';

process.env.MIGRATION_PAUSE_MS = '1';
process.env.MIGRATION_DISK_RESERVE_MB = '0';
const { db, owner, call } = await startServer('migration-bitrix');
const { createBitrixClient, createSourceClient, webhookOrigin } = await import('../server/migration/bitrix-client.js');
const { createAmoClient } = await import('../server/migration/amo-client.js');
const { migrationRunner } = await import('../server/index.js');
const { setAmoClientFactory } = await import('../server/routes/migration.js');
const { jobToken, jobDir } = await import('../server/migration/jobs.js');
const root = path.dirname(process.env.DATABASE_PATH);
const base = 'https://test-migration.bitrix24.ru';
const secret = 'test_only_984392';
const webhook = base + '/rest/7/' + secret + '/';
const lookup = async () => [{ address: '192.0.2.1' }];
const sleep = async () => {};
const date = '2026-02-12T10:00:00+03:00';
const common = {
  ASSIGNED_BY_ID: '7',
  CREATED_BY_ID: '7',
  DATE_CREATE: date,
  DATE_MODIFY: date,
  SOURCE_ID: 'WEB',
  CURRENCY_ID: 'EUR',
};
const deal = {
  ...common,
  ID: '9',
  TITLE: 'Договор',
  OPPORTUNITY: '150.75',
  STAGE_ID: 'NEW',
  CONTACT_ID: '3',
  COMPANY_ID: '5',
  LEAD_ID: '9',
  UF_CRM_RATE: '1',
  UF_CRM_COST: 0,
  UF_CRM_PAY: '200|EUR',
  UF_CRM_FILE: { id: 99, downloadUrl: '/legacy?auth=' + secret },
};
const contacts = [
  {
    ID: '3',
    NAME: 'Олег',
    EMAIL: [{ VALUE: 'person@example.test' }],
    PHONE: [{ VALUE: '+7 912 222 33 44' }],
    COMPANY_ID: '5',
  },
  { ID: '4', NAME: 'Вера', PHONE: [{ VALUE: '+7 916 222 33 44' }] },
  { ID: '8', NAME: 'Олег', EMAIL: [{ VALUE: 'PERSON@example.test' }] },
];
const calls = [];
let unauthorized = false;
let limited = true;
const requests = [];
function answer(method, p, portal = base) {
  calls.push({ method, p });
  const result = value => ({ result: value });
  switch (method) {
    case 'crm.category.list':
      return result({
        categories: [
          { id: 0, name: 'Основное направление', sort: 1 },
          { id: 4, name: 'Опт', sort: 2 },
        ],
      });
    case 'user.get':
      return p.start
        ? result([{ ID: '8', NAME: 'Иван' }])
        : { result: [{ ID: '7', NAME: 'Владелец', EMAIL: 'admin@example.test' }], next: 50 };
    case 'crm.status.list': {
      const entity = p.filter.ENTITY_ID;
      if (entity === 'SOURCE') return result([{ STATUS_ID: 'WEB', NAME: 'Сайт' }]);
      return result(
        ['NEW', entity === 'STATUS' ? 'CONVERTED' : 'WON', 'LOSE'].map((name, i) => ({
          STATUS_ID: name,
          NAME: name,
          SORT: i,
          SEMANTICS: [null, 'S', 'F'][i],
        })),
      );
    }
    case 'crm.deal.fields':
      return result({
        UF_CRM_RATE: { type: 'enumeration', formLabel: 'Тариф', items: [{ ID: '1', VALUE: 'Первый' }] },
        UF_CRM_COST: { type: 'double', title: 'Расход' },
        UF_CRM_PAY: { type: 'money', title: 'Платёж' },
        UF_CRM_FILE: { type: 'file', title: 'Договор' },
      });
    case 'crm.company.fields':
    case 'crm.contact.fields':
    case 'crm.lead.fields':
      return result({});
    case 'crm.deal.list': {
      if ('>LEAD_ID' in p.filter) return result([{ ID: '9', LEAD_ID: '9' }]);
      const rows = p.filter.CATEGORY_ID === 0 ? [deal] : [];
      return { result: rows, total: rows.length };
    }
    case 'crm.lead.list':
      return result(
        ['9', '10'].map(ID => ({
          ...common,
          ID,
          TITLE: 'Лид ' + ID,
          STATUS_ID: 'CONVERTED',
          NAME: 'Юрий',
          PHONE: [{ VALUE: '+7 916 111 22 33' }],
        })),
      );
    case 'crm.contact.list':
      return result(contacts.filter(c => !p.filter['@ID'] || p.filter['@ID'].includes(c.ID)));
    case 'crm.company.list':
      return result([
        {
          ID: '5',
          TITLE: 'Компания',
          PHONE: [{ VALUE: '+7 911 123 45 67' }],
          EMAIL: [{ VALUE: 'office@example.test' }],
        },
      ]);
    case 'crm.deal.contact.items.get':
      return result([
        { CONTACT_ID: '3', IS_PRIMARY: 'Y' },
        { CONTACT_ID: '4', IS_PRIMARY: 'N' },
      ]);
    case 'crm.timeline.comment.list':
      if (p['filter[ENTITY_TYPE]'] !== 'deal') return result([]);
      return Number(p.start)
        ? result([{ ID: '12', CREATED: date, COMMENT: 'Вторая страница' }])
        : {
            next: 50,
            result: [
              {
                ID: '11',
                CREATED: date,
                AUTHOR_ID: 7,
                COMMENT: 'Комментарий',
                FILES: { 44: { id: 44, name: 'Текст.txt', urlDownload: base + '/disk/downloadFile/44/' } },
              },
            ],
          };
    case 'crm.activity.list':
      return result(
        p['filter[BINDINGS][0][OWNER_TYPE_ID]'] === '2'
          ? [1, 2, 4, 3].map(TYPE_ID => ({
              ID: TYPE_ID,
              TYPE_ID,
              SUBJECT: 'Дело ' + TYPE_ID,
              DIRECTION: 1,
              RESPONSIBLE_ID: 7,
              AUTHOR_ID: 7,
              CREATED: date,
              ASSOCIATED_ENTITY_ID: 22,
            }))
          : [],
      );
    case 'tasks.task.list':
      return result({
        tasks:
          p['filter[UF_CRM_TASK]'] === 'D_9'
            ? [
                {
                  id: '22',
                  title: 'Задача',
                  status: '5',
                  closedDate: date,
                  createdDate: date,
                  ufCrmTask: ['D_9'],
                  responsibleId: '7',
                },
              ]
            : [],
      });
    case 'disk.file.get':
      return result({ NAME: 'Текст.txt', SIZE: '4', DOWNLOAD_URL: portal + '/rest/download.json?auth=' + secret });
    case 'crm.item.get':
      return result({
        item: {
          UF_CRM_FILE: {
            id: 99,
            name: 'поле.txt',
            urlMachine: portal + '/rest/crm.controller.item.getFile.json?token=' + secret,
          },
        },
      });
    case 'batch': {
      const values = {},
        next = {};
      for (const [k, v] of Object.entries(p.cmd)) {
        const [name, query] = v.split('?');
        const page = answer(name, Object.fromEntries(new URLSearchParams(query)));
        values[k] = page.result;
        if (page.next) next[k] = page.next;
      }
      return result({ result: values, result_next: next, result_error: [] });
    }
    default:
      throw new Error('Неожиданный метод ' + method);
  }
}
const rest = http.createServer(async (req, res) => {
  const url = new URL(req.url, base);
  if (req.method === 'GET') {
    requests.push(url.pathname);
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('file');
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  const method = url.pathname
    .split('/')
    .pop()
    .replace(/\.json$/, '');
  if (unauthorized)
    return res.writeHead(401).end(JSON.stringify({ error: 'INVALID_CREDENTIALS', error_description: webhook }));
  if (limited) {
    limited = false;
    res.end(JSON.stringify({ error: 'QUERY_LIMIT_EXCEEDED', error_description: webhook }));
    return;
  }
  res.end(JSON.stringify(answer(method, JSON.parse(body))));
});
const listen = server =>
  new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)));
const local = await listen(rest);
after(async () => {
  migrationRunner.stop();
  await migrationRunner.idle();
  rest.close();
});
const localFactory = opts =>
  createBitrixClient({
    ...opts,
    sleep,
    lookup,
    fetchImpl: (url, init) => {
      const u = new URL(url);
      assert.equal(u.origin, base);
      return fetch(local + u.pathname + u.search, init);
    },
  });
setAmoClientFactory(localFactory);
const api = async (method, route, body, status = 200) => {
  const r = await call(owner, method, '/migration' + route, body);
  assert.ok(!JSON.stringify(r.body).includes(secret), 'секрет в ответе');
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
};

test('Битрикс24 принимает только вебхуки облака, проверяет каждый метод до запроса', async () => {
  for (const host of [
    'bitrix24.ru.evil.test',
    'test.bitrix24.ru:443',
    'test.bitrix24.ru:8443',
    'u@test.bitrix24.ru',
    '127.0.0.1',
    '[::1]',
    'crm.example.org',
    'bitrix24.ru',
    'test.bitrix24.net',
    'a.b.bitrix24.com',
  ]) {
    assert.throws(() => webhookOrigin('https://' + host + '/rest/7/key/'), /облачного/);
  }
  for (const bad of [
    webhook + '?key=x',
    webhook + '#x',
    webhook.replace('https', 'http'),
    webhook + 'crm.deal.add.json',
    webhook.replace('/7/', '/../'),
  ])
    assert.throws(() => webhookOrigin(bad), /облачного/);
  for (const zone of ['ru', 'com', 'by', 'kz', 'eu', 'de', 'com.br', 'fr'])
    assert.ok(webhookOrigin(webhook.replace('.ru/', '.' + zone + '/')));
  let sent = 0;
  const client = createBitrixClient({ token: webhook, sleep, lookup, fetchImpl: () => sent++ });
  for (const method of [
    'crm.deal.add',
    'crm.deal.delete',
    'crm.deal.list?x',
    'crm.deal.update',
    'batch',
    'unknown.get',
  ]) {
    await assert.rejects(client.call(method), /чтение/);
    await assert.rejects(client.batch([['user.get'], [method]]), /чтение/);
  }
  await assert.rejects(client.batch(Array(51).fill(['user.get'])), /50/);
  for (const url of [
    'http://test-migration.bitrix24.ru/rest/download.json',
    'https://other.bitrix24.ru/rest/download.json',
    webhook + 'crm.deal.delete.json',
    'https://evil.test/file',
  ])
    await assert.rejects(client.download(url, { to: path.join(root, 'bad'), maxBytes: 100 }), /хранилище/);
  assert.equal(sent, 0);
  await api('POST', '/connect', { source: 'bitrix24', webhook: 'https://test.bitrix24.ru.evil.test/rest/1/key/' }, 400);
});

test('ID по возрастанию без подсчёта, 2 запроса в секунду, повторы 429, 5xx и лимита внутри пакета', async () => {
  const starts = [],
    waits = [];
  let now = Date.now();
  const client = createBitrixClient({
    token: webhook.replace('test-migration', 'test-pages'),
    now: () => now,
    sleep: async ms => {
      waits.push(ms);
      now += ms;
    },
    fetchImpl: async (_url, init) => {
      const params = JSON.parse(init.body);
      starts.push(params);
      if (starts.length <= 2) return new Response('', { status: starts.length === 1 ? 429 : 502 });
      if (params.cmd)
        return Response.json({
          result:
            starts.length === 5 ? { result_error: { q0: { error: 'QUERY_LIMIT_EXCEEDED' } } } : { result: { q0: [] } },
        });
      return Response.json({
        result: params.filter['>ID'] ? [{ ID: 52 }] : Array.from({ length: 50 }, (_, i) => ({ ID: i + 1 })),
      });
    },
  });
  const rows = await Array.fromAsync(client.walk('crm.deal.list', {}, { byId: true }));
  assert.equal(rows.length, 51);
  assert.equal(starts[3].filter['>ID'], 50);
  assert.equal(starts[3].start, -1);
  assert.equal(starts[3].order.ID, 'ASC');
  await client.batch([['user.get']]);
  assert.deepEqual(waits, [2000, 4000, 500, 500, 2000]);
});

test('Вебхук стирается, повтор не дублирует данные, лид со сделкой исключается даже без выбора её направления', async () => {
  const logs = [];
  const one = sql => db.prepare(sql).pluck().get();
  const original = console.error;
  console.error = (...args) => logs.push(args.join(' '));
  try {
    unauthorized = true;
    await api('POST', '/connect', { source: 'bitrix24', webhook }, 401);
    unauthorized = false;
    for (let i = 0; i < 2; i++) {
      const job = await api('POST', '/connect', { source: 'bitrix24', webhook }, 201);
      assert.equal(job.accountUrl, base);
      assert.equal(jobToken(db, job.id), webhook);
      assert.equal(job.overview.users.length, 2);
      assert.equal((await api('GET', '/pipelines/2/count')).count, 1);
      const settings = {
        pipelines: [{ id: 1 }],
        files: 'all',
        loose: false,
        users: { [job.overview.users[0].id]: { mode: 'me' } },
      };
      await api('PUT', '/settings', settings);
      unauthorized = !i;
      await api('POST', '/plan', undefined, 202);
      await migrationRunner.idle();
      if (!i) {
        assert.equal((await api('GET', '')).status, 'paused_auth');
        unauthorized = false;
        await api('POST', '/token', { token: webhook.replace('test-migration', 'different') }, 400);
        await api('POST', '/token', { token: webhook });
        await migrationRunner.idle();
      }
      assert.equal((await api('GET', '/plan')).counts.deals, 1);
      settings.pipelines.unshift({ id: 2 });
      settings.loose = true;
      await api('PUT', '/settings', settings);
      await api('POST', '/plan', undefined, 202);
      await migrationRunner.idle();
      const ready = await api('GET', '');
      assert.equal(ready.status, 'planned', ready.error);
      const plan = await api('GET', '/plan');
      assert.deepEqual(plan.counts, {
        deals: 2,
        contacts: 4,
        companies: 1,
        notes: 5,
        tasks: 2,
        files: 2,
        fileBytes: 8,
      });
      for (const files of ['none', 'open']) {
        await api('PUT', '/settings', { ...settings, files });
        await api('POST', '/plan', undefined, 202);
        await migrationRunner.idle();
        assert.equal((await api('GET', '/plan')).counts.files, files === 'none' ? 0 : 2);
      }
      const dir = jobDir(root, job.id);
      for (const file of fs.readdirSync(dir, { recursive: true }).filter(x => x.endsWith('.json')))
        assert.ok(!fs.readFileSync(path.join(dir, file), 'utf8').includes(secret), 'секрет в выгрузке');
      await api('POST', '/start', undefined, 202);
      assert.equal(jobToken(db, job.id), null);
      await migrationRunner.idle();
      const { report } = await api('GET', '/report');
      assert.equal(
        report.ok,
        true,
        JSON.stringify(report.pipelines.map(p => p.error ?? p.verify.rows.filter(r => !r.ok))),
      );
      assert.equal(report.totals.deals, i ? 0 : 2);
      assert.ok(report.pipelines.every(p => p.verify.sample.every(f => f.ok)));
      assert.equal(fs.existsSync(dir), false);
    }
    assert.equal(one("SELECT COUNT(*) FROM deals WHERE name='Лид 9'"), 0);
    assert.equal(one("SELECT COUNT(*) FROM deals WHERE name='Лид 10'"), 1);
    assert.equal(
      one("SELECT kind FROM stages JOIN deals ON deals.stage_id=stages.id WHERE deals.name='Лид 10'"),
      'won',
    );
    assert.equal(one("SELECT COUNT(*) FROM stages WHERE kind='lost' AND name='LOSE'"), 2);
    assert.equal(one("SELECT source FROM deals WHERE name='Договор'"), 'Сайт');
    assert.equal(one("SELECT created_at FROM deals WHERE name='Договор'"), '2026-02-12 07:00:00');
    assert.equal(
      one("SELECT COUNT(*) FROM deal_contacts JOIN deals ON deal_id=deals.id WHERE deals.name='Договор'"),
      2,
    );
    assert.equal(one("SELECT COUNT(*) FROM contacts WHERE name='Олег'"), 1);
    assert.equal(one("SELECT COUNT(*) FROM companies WHERE email='office@example.test'"), 1);
    for (const value of ['EUR', '150.75', 'Первый', '0'])
      assert.ok(db.prepare('SELECT 1 FROM custom_field_values WHERE value=?').get(value));
    assert.equal(one("SELECT COUNT(*) FROM notes WHERE body LIKE '%200|EUR%'"), 1);
    assert.equal(one("SELECT COUNT(*) FROM notes WHERE body='Вторая страница'"), 1);
    assert.equal(one("SELECT COUNT(*) FROM deal_communications WHERE kind IN ('call','email')"), 2);
    assert.equal(one('SELECT COUNT(*) FROM tasks'), 2);
    assert.equal(one('SELECT COUNT(*) FROM attachments WHERE byte_size=4'), 2);
    assert.equal(requests.length, 4);
    assert.ok(calls.some(c => c.method === 'batch'));
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM access_activity').all()).includes(secret));
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM migration_jobs').all()).includes(secret));
    assert.ok(!logs.join('').includes(secret));
  } finally {
    console.error = original;
  }
});

async function connectProxy(t, hosts, handle, refuse) {
  const key = path.join(root, 'proxy.key'),
    cert = path.join(root, 'proxy.crt');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=proxy.test',
      '-addext',
      'subjectAltName=' + hosts.map(h => 'DNS:' + h).join(','),
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const ca = fs.readFileSync(cert);
  const connect = tls.connect;
  t.mock.method(tls, 'connect', options => connect({ ...options, ca }));
  const targets = [];
  const endpoint = https.createServer({ key: fs.readFileSync(key), cert: ca }, handle);
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    targets.push(req.url);
    const deny = refuse(req.url);
    if (deny) return socket.end('HTTP/1.1 ' + deny + ' Denied\r\n\r\n');
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    endpoint.emit('connection', socket);
  });
  const before = process.env.TODAY_CRM_EGRESS_PROXY;
  process.env.TODAY_CRM_EGRESS_PROXY = await listen(proxy);
  t.after(() => {
    if (before === undefined) delete process.env.TODAY_CRM_EGRESS_PROXY;
    else process.env.TODAY_CRM_EGRESS_PROXY = before;
    setAmoClientFactory(localFactory);
    proxy.close();
    endpoint.close();
  });
  return targets;
}

test('CONNECT на 443 для обеих CRM, файлов и переходов, запрет и недоступность прокси', async t => {
  const hosts = ['test-migration.bitrix24.ru', 'demo.amocrm.ru', 'drive-a.amocrm.ru', 'files.bitrix24-cdn.com'];
  let deny = 0;
  const targets = await connectProxy(
    t,
    hosts,
    (req, res) => {
      if (req.url.startsWith('/rest/download')) {
        res.writeHead(302, { Location: 'https://files.bitrix24-cdn.com/f' }).end();
      } else if (req.url === '/f') res.end('data');
      else res.end(JSON.stringify({ result: [], method: req.method }));
    },
    () => deny,
  );
  const bitrix = createSourceClient({ baseUrl: base, token: webhook, sleep, lookup });
  const amo = createAmoClient({ baseUrl: 'https://demo.amocrm.ru', token: 'fake-token', sleep, lookup });
  const to = path.join(root, 'from-proxy');
  // Запрет по URL срабатывает на клиенте до CONNECT, даже когда доступен прокси.
  for (const [client, file] of [
    [amo, 'https://drive-a.amocrm.ru/f'],
    [bitrix, base + '/rest/download.json'],
  ]) {
    for (const invalid of [
      file.replace('https:', 'http:'),
      file.replace('https://', 'https://user@'),
      file.replace('.ru/', '.ru:8443/'),
      file.replace('.ru/', '.ru.evil.test/'),
    ])
      await assert.rejects(client.download(invalid, { to, maxBytes: 10 }), /хранилищ/);
  }
  await assert.rejects(bitrix.download(base + '/rest/crm.deal.add.json', { to, maxBytes: 10 }), /хранилищ/);
  assert.deepEqual(targets, []);
  assert.equal((await bitrix.call('user.get')).method, 'POST');
  assert.equal((await amo.get('/api/v4/account')).method, 'GET');
  assert.equal((await amo.download('https://drive-a.amocrm.ru/f', { maxBytes: 10 })).toString(), 'data');
  await bitrix.download(base + '/rest/download.json?auth=not-real', { to, maxBytes: 10 });
  assert.equal(fs.readFileSync(to, 'utf8'), 'data');
  assert.deepEqual(
    targets,
    [hosts[0], hosts[1], hosts[2], hosts[0], hosts[3]].map(h => h + ':443'),
  );
  setAmoClientFactory(opts => createSourceClient({ ...opts, sleep }));
  deny = 403;
  await assert.rejects(amo.get('/api/v4/account'), /Прокси облака запретил/);
  const denied = await api('POST', '/connect', { source: 'bitrix24', webhook }, 502);
  assert.match(denied.error, /Прокси облака запретил/);
  deny = 502;
  await assert.rejects(bitrix.call('user.get'), /Прокси облака не смог/);
  const down = await api('POST', '/connect', { url: 'https://demo.amocrm.ru', token: 'fake-token' }, 502);
  assert.match(down.error, /Прокси облака не смог/);
  assert.ok(!targets.join('').includes(secret));
});

test('Облако разрешает только edge, оба переезда скачивают файлы через CONNECT и отражают запрет 403 в отчёте', async t => {
  const portal = 'https://cloud-migration.bitrix24.ru';
  const cdn = 'files.bitrix24-cdn.com';
  const bucket = 'amocrm-drive-prod.s3.eu-central-1.amazonaws.com';
  const hosts = [new URL(portal).hostname, cdn, new URL(FAKE_BASE).hostname, 'drive-b.amocrm.ru', bucket];
  const amo = fakeAmoFetch(fileURLToPath(new URL('./fixtures/amo/', import.meta.url)));
  let blocked;
  const targets = await connectProxy(
    t,
    hosts,
    async (req, res) => {
      const host = req.headers.host;
      if (host === bucket) return res.end('FILE:f-103');
      if (host === cdn) return res.end('file');
      if (host === 'drive-b.amocrm.ru' && req.url === '/download/f-103')
        return res.writeHead(302, { Location: 'https://' + bucket + '/contract.pdf' }).end();
      if (host.endsWith('.amocrm.ru')) {
        const r = await amo('https://' + host + req.url, { headers: { Authorization: req.headers.authorization } });
        return res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
      }
      if (req.url.startsWith('/rest/download.json'))
        return res.writeHead(302, { Location: 'https://' + cdn + '/file' }).end();
      if (req.method === 'GET') return res.end('file');
      let body = '';
      for await (const chunk of req) body += chunk;
      const method = req.url
        .split('/')
        .pop()
        .replace(/\.json$/, '');
      res.end(JSON.stringify(answer(method, JSON.parse(body), portal)));
    },
    target => (target === blocked ? 403 : 0),
  );
  // Docker отвечает только за локальное имя прокси. Отдельно ловим и lookup файлов,
  // и неявное разрешение адресов из http.request или TLS.
  process.env.TODAY_CRM_EGRESS_PROXY = process.env.TODAY_CRM_EGRESS_PROXY.replace('127.0.0.1', 'edge');
  const resolved = [];
  t.mock.method(dns, 'lookup', (host, opts, done) => {
    resolved.push(host);
    if (host !== 'edge') return process.nextTick(done, new Error('Внешний DNS недоступен'));
    if (opts.all) process.nextTick(done, null, [{ address: '127.0.0.1', family: 4 }]);
    else process.nextTick(done, null, '127.0.0.1', 4);
  });
  const noLookup = t.mock.method(dns.promises, 'lookup', async () => {
    throw new Error('Внешний DNS недоступен');
  });
  setAmoClientFactory(opts => createSourceClient({ ...opts, sleep, lookup: noLookup }));
  for (const [credentials, id, fileHost] of [
    [{ source: 'bitrix24', webhook: webhook.replace(base, portal) }, 2, cdn],
    [{ url: FAKE_BASE, token: FAKE_TOKEN }, 1, bucket],
  ]) {
    const count = () => db.prepare('SELECT COUNT(*) FROM attachments').pluck().get();
    const before = count();
    for (const deny of [true, false]) {
      blocked = deny ? fileHost + ':443' : null;
      const start = targets.length;
      await api('POST', '/connect', credentials, 201);
      await api('GET', '/pipelines/' + id + '/count');
      await api('PUT', '/settings', { pipelines: [{ id }], files: 'all', loose: false, users: {} });
      await api('POST', '/plan', undefined, 202);
      await migrationRunner.idle();
      assert.equal(noLookup.mock.callCount(), 0);
      const ready = await api('GET', '');
      assert.equal(ready.status, 'planned', ready.error);
      assert.equal(ready.plan.counts.files, deny ? 1 : 2);
      await api('POST', '/start', undefined, 202);
      await migrationRunner.idle();
      const { report } = await api('GET', '/report');
      assert.equal(report.ok, true);
      assert.equal(report.totals.filesFailed, deny ? 1 : 0);
      if (deny) assert.match(report.pipelines[0].filesFailed[0].error, /Прокси облака.*403/);
      assert.equal(count() - before, deny ? 1 : 2);
      assert.equal(targets.slice(start).filter(x => x === fileHost + ':443').length, 1);
    }
  }
  assert.deepEqual(new Set(targets), new Set(hosts.map(host => host + ':443')));
  assert.deepEqual(
    resolved,
    targets.map(() => 'edge'),
  );
});

test('Файл Битрикс24 проверяется на каждом переходе, не сохраняется сверх предела или из частной сети', async () => {
  const to = path.join(root, 'overflow');
  let n = 0;
  const client = createBitrixClient({
    token: webhook,
    sleep,
    lookup,
    fetchImpl: async () => {
      n++;
      return n === 1
        ? new Response('123456')
        : new Response('', { status: 302, headers: { location: 'https://bad.example/file' } });
    },
  });
  const url = base + '/rest/download.json?auth=test';
  await assert.rejects(client.download(url, { to, maxBytes: 5 }), /больше предела/);
  assert.equal(fs.existsSync(to), false);
  await assert.rejects(client.download(url, { to, maxBytes: 5 }), /хранилище/);
  const localClient = createBitrixClient({
    token: webhook,
    sleep,
    lookup: async () => [{ address: '127.0.0.1' }],
    fetchImpl: async () => n++,
  });
  await assert.rejects(localClient.download(url, { to, maxBytes: 5 }), /хранилище/);
  assert.equal(n, 2);
});
test('Битрикс24 не включает вебхук в диагностику и не следует переходу API', async () => {
  for (const [i, response] of [
    () => new Response(JSON.stringify({ error: 'OTHER', error_description: webhook }), { status: 400 }),
    () => new Response('', { status: 302, headers: { location: webhook + 'crm.deal.update.json' } }),
    () => {
      throw new Error(webhook);
    },
  ].entries()) {
    let calls = 0;
    const client = createBitrixClient({
      token: webhook,
      sleep,
      fetchImpl: async (url, init) => {
        calls++;
        assert.equal(init.redirect, 'manual');
        return response();
      },
    });
    await assert.rejects(client.call('crm.deal.list'), error => !String(error).includes(secret));
    assert.equal(calls, i === 2 ? 6 : 1);
  }
  const client = createBitrixClient({
    token: webhook,
    sleep,
    fetchImpl: async () => Response.json({ result: [{ NAME: webhook, EMAIL: encodeURIComponent(webhook) }] }),
  });
  assert.ok(!JSON.stringify(await client.call('user.get')).includes(secret));
});
