// Клиент API ОМА для «Переезда из ОМА»: адрес аккаунта, повторы и пауза между запросами, токен не утекает,
// скачивание файлов только с хостов хранилища ОМА и не в частные сети.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  AmoAuthError,
  AmoError,
  BadAccountUrl,
  createAmoClient,
  isAllowedFileUrl,
  isTokenText,
  normalizeAccountUrl,
  readOnlyFetch,
} from '../server/migration/amo-client.js';

const TOKEN = 'secret-token-abc123';
const BASE = 'https://agency.amocrm.ru';

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Поддельный fetch: отдаёт ответы по очереди, запоминает адрес и параметры каждого запроса.
function fakeFetch(...responses) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error('поддельный fetch: ответы кончились');
    return typeof next === 'function' ? next(String(url), init) : next;
  };
  return { fetchImpl, calls };
}

// Часы и сон без ожидания: сон двигает часы, суммы снов видны тесту.
function fakeClock() {
  let t = 1_000_000;
  const sleeps = [];
  return {
    sleeps,
    now: () => t,
    sleep: async ms => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

const publicLookup = async (_host, opts) =>
  opts?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 };

function client(fetchParts, extra = {}) {
  const clock = fakeClock();
  const c = createAmoClient({
    baseUrl: BASE,
    token: TOKEN,
    fetchImpl: fetchParts.fetchImpl,
    sleep: clock.sleep,
    now: clock.now,
    lookup: publicLookup,
    ...extra,
  });
  return { c, clock };
}

const authHeader = init => new Headers(init.headers).get('authorization');

// --- адрес аккаунта ---

test('normalizeAccountUrl: поддомен без схемы, слеш в конце, регистр, путь из браузера', () => {
  assert.equal(normalizeAccountUrl('agency.amocrm.ru'), 'https://agency.amocrm.ru');
  assert.equal(normalizeAccountUrl('https://x.kommo.com/'), 'https://x.kommo.com');
  assert.equal(normalizeAccountUrl('  https://Agency.AmoCRM.com  '), 'https://agency.amocrm.com');
  assert.equal(normalizeAccountUrl('https://agency.amocrm.ru/leads/pipeline/123?x=1#y'), 'https://agency.amocrm.ru');
});

test('normalizeAccountUrl: чужие хосты, http, плохой поддомен, порт, логин в адресе → BadAccountUrl', () => {
  for (const raw of [
    'https://evil.ru',
    'https://a.amocrm.ru.evil.ru',
    'http://a.amocrm.ru',
    'https://a_b.amocrm.ru',
    'https://amocrm.ru',
    'https://a.b.amocrm.ru',
    'https://-a.amocrm.ru',
    'https://a.amocrm.ru:8443',
    'https://user:pw@a.amocrm.ru',
    'https://evil.ru/a.amocrm.ru',
    'https://evilamocrm.ru',
    'ftp://a.amocrm.ru',
    'javascript:alert(1)',
    `https://${'a'.repeat(64)}.amocrm.ru`,
    '',
    null,
  ]) {
    assert.throws(() => normalizeAccountUrl(raw), BadAccountUrl, String(raw));
  }
});

test('isAllowedFileUrl: только https и хосты хранилища ОМА по границе точки', () => {
  assert.equal(isAllowedFileUrl('https://drive-b.amocrm.ru/download/x'), true);
  assert.equal(isAllowedFileUrl('https://DRIVE-B.AmoCRM.com/x'), true);
  assert.equal(isAllowedFileUrl('https://files.kommo.com/x'), true);
  assert.equal(isAllowedFileUrl('http://drive-b.amocrm.ru/x'), false);
  assert.equal(isAllowedFileUrl('https://files.evil.ru/x'), false);
  assert.equal(isAllowedFileUrl('https://evilamocrm.ru/x'), false);
  assert.equal(isAllowedFileUrl('https://drive-b.amocrm.ru.evil.ru/x'), false);
  assert.equal(isAllowedFileUrl('https://amocrm.ru/x'), false);
  assert.equal(isAllowedFileUrl('https://drive-b.amocrm.ru:8443/x'), false);
  assert.equal(isAllowedFileUrl('https://u:p@drive-b.amocrm.ru/x'), false);
  assert.equal(isAllowedFileUrl('https://10.0.0.5/x'), false);
  assert.equal(isAllowedFileUrl('не адрес'), false);
  assert.equal(isAllowedFileUrl(undefined), false);
});

test('createAmoClient: плохой адрес аккаунта → BadAccountUrl, без токена — ошибка', () => {
  assert.throws(() => createAmoClient({ baseUrl: 'https://evil.ru', token: TOKEN }), BadAccountUrl);
  assert.throws(() => createAmoClient({ baseUrl: BASE, token: '' }), /токен/i);
});

// --- get ---

test('get: Authorization Bearer, параметры с массивами, 204 → null', async () => {
  const f = fakeFetch(json({ id: 1 }), new Response(null, { status: 204 }));
  const { c } = client(f);
  assert.deepEqual(await c.get('/api/v4/account', { with: 'task_types,drive_url' }), { id: 1 });
  assert.equal(await c.get('/api/v4/contacts', { 'filter[id][]': [1, 2], page: 1 }), null);
  for (const call of f.calls) assert.equal(authHeader(call.init), `Bearer ${TOKEN}`);
  assert.equal(f.calls[0].url, `${BASE}/api/v4/account?with=task_types%2Cdrive_url`);
  const u = new URL(f.calls[1].url);
  assert.deepEqual(u.searchParams.getAll('filter[id][]'), ['1', '2']);
  assert.equal(u.searchParams.get('page'), '1');
  assert.equal(f.calls[0].init.redirect, 'manual');
});

test('get: 429, 429, 200 → результат после двух повторов с паузами 2 и 4 с', async () => {
  const f = fakeFetch(json({}, 429), json({}, 429), json({ ok: true }));
  const { c, clock } = client(f);
  assert.deepEqual(await c.get('/api/v4/leads'), { ok: true });
  assert.equal(f.calls.length, 3);
  assert.ok(clock.sleeps.includes(2000) && clock.sleeps.includes(4000), String(clock.sleeps));
});

test('get: шесть 500 → AmoError, ровно 6 попыток, текст без токена и без длинного тела', async () => {
  const long = `oops ${TOKEN} ${'x'.repeat(5000)}`;
  const f = fakeFetch(...Array.from({ length: 6 }, () => new Response(long, { status: 500 })));
  const { c } = client(f);
  const err = await c.get('/api/v4/leads').catch(e => e);
  assert.ok(err instanceof AmoError, String(err));
  assert.equal(f.calls.length, 6);
  assert.ok(!err.message.includes(TOKEN), err.message);
  assert.ok(!String(err.stack).includes(TOKEN));
  assert.ok(err.message.length < 400, `длина ${err.message.length}`);
});

test('get: 401 → AmoAuthError сразу, без повторов; 403 тоже; текст без токена', async () => {
  for (const status of [401, 403]) {
    const f = fakeFetch(new Response(`bad token ${TOKEN}`, { status }));
    const { c, clock } = client(f);
    const err = await c.get('/api/v4/account').catch(e => e);
    assert.ok(err instanceof AmoAuthError, String(err));
    assert.equal(err.status, status);
    assert.equal(f.calls.length, 1);
    assert.ok(!clock.sleeps.some(ms => ms >= 2000));
    assert.ok(!err.message.includes(TOKEN), err.message);
  }
});

test('get: 400 → AmoError без повторов, статус в ошибке', async () => {
  const f = fakeFetch(new Response('{"title":"Bad Request"}', { status: 400 }));
  const { c } = client(f);
  const err = await c.get('/api/v4/leads').catch(e => e);
  assert.ok(err instanceof AmoError);
  assert.equal(err.status, 400);
  assert.equal(f.calls.length, 1);
});

test('get: 402 (подписка ОМА истекла) → AmoError с понятным текстом, без повторов', async () => {
  const f = fakeFetch(new Response('{"title":"Подписка истекла","status":402}', { status: 402 }));
  const { c } = client(f);
  const err = await c.get('/api/v4/account').catch(e => e);
  assert.ok(err instanceof AmoError);
  assert.equal(err.status, 402);
  assert.match(err.message, /Подписка ОМА истекла.*Экспорт/);
  assert.equal(f.calls.length, 1);
});

test('get: сетевая ошибка с токеном в тексте → AmoError без токена', async () => {
  const boom = () => {
    throw new TypeError(`fetch failed ${TOKEN}`);
  };
  const f = fakeFetch(boom, boom, boom, boom, boom, boom);
  const { c } = client(f);
  const err = await c.get('/api/v4/leads').catch(e => e);
  assert.ok(err instanceof AmoError, String(err));
  assert.ok(!err.message.includes(TOKEN), err.message);
});

test('get: редирект не выполняется, токен никуда не уходит', async () => {
  const f = fakeFetch(new Response(null, { status: 302, headers: { location: 'https://evil.ru/steal' } }));
  const { c } = client(f);
  await assert.rejects(c.get('/api/v4/account'), AmoError);
  assert.equal(f.calls.length, 1);
});

test('get: путь, уводящий на чужой хост, отклоняется до запроса', async () => {
  for (const path of ['//evil.ru/x', 'https://evil.ru/api', '@evil.ru/x', 'https://a.amocrm.ru.evil.ru/x']) {
    const f = fakeFetch(json({}));
    const { c } = client(f);
    await assert.rejects(c.get(path), AmoError, path);
    assert.equal(f.calls.length, 0, path);
  }
});

test('get: полный адрес своего аккаунта и хранилища ОМА разрешён', async () => {
  const f = fakeFetch(json({ a: 1 }), json({ b: 2 }));
  const { c } = client(f);
  assert.deepEqual(await c.get(`${BASE}/api/v4/account`), { a: 1 });
  assert.deepEqual(await c.get('https://drive-b.amocrm.ru/v1.0/files/uuid-1'), { b: 2 });
  assert.equal(f.calls[1].url, 'https://drive-b.amocrm.ru/v1.0/files/uuid-1');
});

// --- walk ---

test('walk: идёт по страницам, пока есть _links.next; page и limit в запросе', async () => {
  const f = fakeFetch(
    json({ _embedded: { leads: [{ id: 1 }, { id: 2 }] }, _links: { next: { href: 'x' } } }),
    json({ _embedded: { leads: [{ id: 3 }] }, _links: {} }),
  );
  const { c } = client(f);
  const got = [];
  for await (const lead of c.walk('/api/v4/leads', 'leads', { 'filter[pipeline_id]': 7 })) got.push(lead.id);
  assert.deepEqual(got, [1, 2, 3]);
  assert.equal(f.calls.length, 2);
  const [p1, p2] = f.calls.map(call => new URL(call.url).searchParams);
  assert.deepEqual([p1.get('page'), p1.get('limit'), p1.get('filter[pipeline_id]')], ['1', '250', '7']);
  assert.deepEqual([p2.get('page'), p2.get('limit')], ['2', '250']);
});

test('walk: 204 → пусто; свой limit', async () => {
  const f = fakeFetch(new Response(null, { status: 204 }));
  const { c } = client(f);
  const got = [];
  for await (const x of c.walk('/api/v4/events', 'events', {}, 100)) got.push(x);
  assert.deepEqual(got, []);
  assert.equal(new URL(f.calls[0].url).searchParams.get('limit'), '100');
});

// --- пауза между запросами ---

test('20 вызовов get при rps = 7 → суммарный сон не меньше 2 с', async () => {
  const f = fakeFetch(...Array.from({ length: 20 }, () => json({})));
  const { c, clock } = client(f, { rps: 7 });
  for (let i = 0; i < 20; i++) await c.get('/api/v4/leads');
  const total = clock.sleeps.reduce((a, b) => a + b, 0);
  assert.ok(total >= 2000, `суммарно ${total} мс`);
});

test('параллельные вызовы get тоже идут не чаще rps', async () => {
  const f = fakeFetch(...Array.from({ length: 20 }, () => json({})));
  const clock = fakeClock();
  const c = createAmoClient({ baseUrl: BASE, token: TOKEN, fetchImpl: f.fetchImpl, sleep: clock.sleep, rps: 7 });
  await Promise.all(Array.from({ length: 20 }, () => c.get('/api/v4/leads')));
  const total = clock.sleeps.reduce((a, b) => a + b, 0);
  assert.ok(total >= 2000, `суммарно ${total} мс`);
});

// --- download ---

const bytes = n => new Uint8Array(n).fill(7);

test('download: хост drive-b.amocrm.ru — файл скачан, без токена, redirect manual, lookup all', async () => {
  const f = fakeFetch(new Response(bytes(10)));
  const lookups = [];
  const { c } = client(f, {
    lookup: async (host, opts) => {
      lookups.push({ host, opts });
      return [{ address: '93.184.216.34', family: 4 }];
    },
  });
  const buf = await c.download('https://drive-b.amocrm.ru/download/abc', { maxBytes: 100 });
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.length, 10);
  assert.equal(f.calls[0].init.redirect, 'manual');
  assert.equal(authHeader(f.calls[0].init), null);
  assert.deepEqual(lookups, [{ host: 'drive-b.amocrm.ru', opts: { all: true } }]);
});

test('download: files.evil.ru и http → AmoError до запроса', async () => {
  for (const url of ['https://files.evil.ru/x', 'http://drive-b.amocrm.ru/x', 'https://10.0.0.5/x']) {
    const f = fakeFetch(new Response(bytes(1)));
    const { c } = client(f);
    await assert.rejects(c.download(url, { maxBytes: 100 }), AmoError, url);
    assert.equal(f.calls.length, 0, url);
  }
});

test('download: 302 на https://evil.ru/x → AmoError, переход не выполнен', async () => {
  const f = fakeFetch(new Response(null, { status: 302, headers: { location: 'https://evil.ru/x' } }));
  const { c } = client(f);
  await assert.rejects(c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 }), AmoError);
  assert.equal(f.calls.length, 1);
});

test('download: 302 на другой хост хранилища ОМА → переход выполнен', async () => {
  const f = fakeFetch(
    new Response(null, { status: 302, headers: { location: 'https://drive-c.amocrm.ru/y' } }),
    new Response(bytes(5)),
  );
  const { c } = client(f);
  const buf = await c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 });
  assert.equal(buf.length, 5);
  assert.equal(f.calls[1].url, 'https://drive-c.amocrm.ru/y');
  assert.equal(f.calls[1].init.redirect, 'manual');
});

test('download: drive-a.amocrm.ru → 301 на корзину S3 ОМА → файл скачан, без токена', async () => {
  const s3 = 'https://amocrm-drive-prod.s3.eu-central-1.amazonaws.com/897e85d0?X-Amz-Signature=abc';
  const f = fakeFetch(new Response(null, { status: 301, headers: { location: s3 } }), new Response(bytes(4)));
  const { c } = client(f);
  const buf = await c.download('https://drive-a.amocrm.ru/download/x/y', { maxBytes: 100 });
  assert.equal(buf.length, 4);
  assert.equal(f.calls[1].url, s3);
  assert.equal(authHeader(f.calls[1].init), null);
  assert.equal(f.calls[1].init.redirect, 'manual');
});

test('корзина S3 ОМА: только переходом с хоста ОМА; чужие корзины и переход с самой S3 — нет', async () => {
  const s3 = 'https://amocrm-drive-prod.s3.eu-central-1.amazonaws.com/x';
  assert.equal(isAllowedFileUrl(s3), false);
  assert.equal(isAllowedFileUrl(s3, { afterRedirect: true }), true);
  assert.equal(isAllowedFileUrl('https://evil.s3.eu-central-1.amazonaws.com/x', { afterRedirect: true }), false);
  assert.equal(
    isAllowedFileUrl('http://amocrm-drive-prod.s3.eu-central-1.amazonaws.com/x', { afterRedirect: true }),
    false,
  );
  // ссылка из сведений файла сразу на S3 — отказ до запроса
  const f0 = fakeFetch(new Response(bytes(1)));
  await assert.rejects(client(f0).c.download(s3, { maxBytes: 100 }), AmoError);
  assert.equal(f0.calls.length, 0);
  // S3 → снова S3: второй переход не с хоста ОМА — отказ
  const f1 = fakeFetch(
    new Response(null, { status: 302, headers: { location: s3 } }),
    new Response(null, { status: 302, headers: { location: s3 + '2' } }),
    new Response(bytes(1)),
  );
  await assert.rejects(client(f1).c.download('https://drive-a.amocrm.ru/x', { maxBytes: 100 }), AmoError);
  assert.equal(f1.calls.length, 2);
  // чужая корзина S3 после перехода с ОМА — отказ
  const f2 = fakeFetch(
    new Response(null, { status: 302, headers: { location: 'https://evil.s3.eu-central-1.amazonaws.com/x' } }),
    new Response(bytes(1)),
  );
  await assert.rejects(client(f2).c.download('https://drive-a.amocrm.ru/x', { maxBytes: 100 }), AmoError);
  assert.equal(f2.calls.length, 1);
});

test('корзина S3 ОМА: get() с токеном туда не ходит; S3 → хост ОМА — можно; относительный переход с S3 — нет', async () => {
  const s3 = 'https://amocrm-drive-prod.s3.eu-central-1.amazonaws.com/x';
  const g = fakeFetch(new Response('{}'));
  await assert.rejects(client(g).c.get(s3), AmoError);
  assert.equal(g.calls.length, 0);
  const back = fakeFetch(
    new Response(null, { status: 302, headers: { location: s3 } }),
    new Response(null, { status: 302, headers: { location: 'https://drive-a.amocrm.ru/z' } }),
    new Response(bytes(2)),
  );
  assert.equal((await client(back).c.download('https://drive-a.amocrm.ru/x', { maxBytes: 100 })).length, 2);
  const rel = fakeFetch(
    new Response(null, { status: 302, headers: { location: s3 } }),
    new Response(null, { status: 302, headers: { location: '/other' } }),
    new Response(bytes(1)),
  );
  await assert.rejects(client(rel).c.download('https://drive-a.amocrm.ru/x', { maxBytes: 100 }), AmoError);
  assert.equal(rel.calls.length, 2);
});

test('download: относительный Location на том же хосте — разрешён; бесконечные переходы — AmoError', async () => {
  const f = fakeFetch(new Response(null, { status: 301, headers: { location: '/z' } }), new Response(bytes(3)));
  const { c } = client(f);
  assert.equal((await c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 })).length, 3);
  assert.equal(f.calls[1].url, 'https://drive-b.amocrm.ru/z');

  const loop = fakeFetch(
    ...Array.from({ length: 20 }, () => new Response(null, { status: 302, headers: { location: '/again' } })),
  );
  const { c: c2 } = client(loop);
  await assert.rejects(c2.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 }), AmoError);
  assert.ok(loop.calls.length <= 6, `переходов ${loop.calls.length}`);
});

test('download: адрес разрешается в частную сеть → AmoError до запроса', async () => {
  const privateSets = [
    ['10.0.0.5'],
    ['127.0.0.1'],
    ['172.16.3.4'],
    ['172.31.255.255'],
    ['192.168.1.1'],
    ['169.254.169.254'],
    ['0.0.0.0'],
    ['::1'],
    ['::'],
    ['fd00::1'],
    ['fc12:3456::1'],
    ['fe80::1'],
    ['::ffff:10.0.0.5'],
    ['::ffff:a00:5'],
    ['::ffff:127.0.0.1'],
    ['93.184.216.34', '10.0.0.5'],
  ];
  for (const addrs of privateSets) {
    const f = fakeFetch(new Response(bytes(1)));
    const { c } = client(f, {
      lookup: async () => addrs.map(address => ({ address, family: address.includes(':') ? 6 : 4 })),
    });
    await assert.rejects(c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 }), AmoError, addrs.join());
    assert.equal(f.calls.length, 0, addrs.join());
  }
});

test('download: публичные адреса рядом с частными сетями не считаются частными', async () => {
  for (const address of ['172.15.0.1', '172.32.0.1', '11.0.0.1', '192.169.0.1', '2a00:1450::1']) {
    const f = fakeFetch(new Response(bytes(1)));
    const { c } = client(f, { lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }] });
    assert.equal((await c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 })).length, 1, address);
  }
});

test('download: переход на хост из частной сети → AmoError', async () => {
  const f = fakeFetch(new Response(null, { status: 302, headers: { location: 'https://inner.amocrm.ru/y' } }));
  const { c } = client(f, {
    lookup: async host =>
      host === 'inner.amocrm.ru' ? [{ address: '10.1.1.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }],
  });
  await assert.rejects(c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 }), AmoError);
  assert.equal(f.calls.length, 1);
});

test('download: тело длиннее maxBytes → AmoError, чтение обрывается', async () => {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(ctrl) {
      pulls++;
      ctrl.enqueue(bytes(1000));
    },
    cancel() {
      cancelled = true;
    },
  });
  const f = fakeFetch(new Response(stream));
  const { c } = client(f);
  await assert.rejects(c.download('https://drive-b.amocrm.ru/x', { maxBytes: 2500 }), AmoError);
  assert.ok(cancelled, 'поток не отменён');
  assert.ok(pulls < 10, `прочитано кусков ${pulls}`);
});

test('download: Content-Length больше maxBytes → AmoError без чтения тела', async () => {
  const f = fakeFetch(new Response(bytes(10), { headers: { 'content-length': '999999' } }));
  const { c } = client(f);
  await assert.rejects(c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 }), AmoError);
});

test('download: без maxBytes — ошибка; 404 → AmoError; 403 хранилища — AmoError, токен ни при чём', async () => {
  const { c } = client(fakeFetch());
  await assert.rejects(c.download('https://drive-b.amocrm.ru/x'), AmoError);
  for (const status of [404, 403]) {
    const f = fakeFetch(new Response('nope', { status }));
    const { c: c2 } = client(f);
    const err = await c2.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 }).catch(e => e);
    assert.ok(err instanceof AmoError && !(err instanceof AmoAuthError), String(err));
    assert.equal(err.status, status);
  }
});

test('download: 503, 200 → повтор и файл', async () => {
  const f = fakeFetch(new Response('busy', { status: 503 }), new Response(bytes(4)));
  const { c, clock } = client(f);
  assert.equal((await c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 })).length, 4);
  assert.ok(clock.sleeps.includes(2000));
});

// --- обрыв тела ответа ---

// Ответ, у которого тело рвётся на втором куске (как обрыв соединения или таймаут при чтении).
const droppingResponse = first => () =>
  new Response(
    new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(first));
      },
      pull(ctrl) {
        ctrl.error(new TypeError(`terminated ${TOKEN}`));
      },
    }),
  );

test('get: обрыв тела шесть раз → AmoError без токена, 6 попыток', async () => {
  const f = fakeFetch(...Array.from({ length: 6 }, () => droppingResponse('{"a":')));
  const { c } = client(f);
  const err = await c.get('/api/v4/leads').catch(e => e);
  assert.ok(err instanceof AmoError, String(err));
  assert.match(err.message, /обрыв ответа/);
  assert.ok(!err.message.includes(TOKEN), err.message);
  assert.equal(f.calls.length, 6);
});

test('get: обрыв тела, потом удачная попытка → результат', async () => {
  const f = fakeFetch(droppingResponse('{"a":'), json({ a: 1 }));
  const { c, clock } = client(f);
  assert.deepEqual(await c.get('/api/v4/leads'), { a: 1 });
  assert.equal(f.calls.length, 2);
  assert.ok(clock.sleeps.includes(2000));
});

test('download: обрыв тела → повтор и файл; шесть обрывов → AmoError без токена', async () => {
  const f = fakeFetch(droppingResponse('abc'), new Response(bytes(4)));
  const { c } = client(f);
  assert.equal((await c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 })).length, 4);
  assert.equal(f.calls.length, 2);

  const g = fakeFetch(...Array.from({ length: 6 }, () => droppingResponse('abc')));
  const { c: c2 } = client(g);
  const err = await c2.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 }).catch(e => e);
  assert.ok(err instanceof AmoError, String(err));
  assert.ok(!err.message.includes(TOKEN), err.message);
  assert.equal(g.calls.length, 6);
});

test('download: превышение maxBytes не повторяется', async () => {
  const f = fakeFetch(new Response(bytes(500)), new Response(bytes(500)));
  const { c } = client(f);
  await assert.rejects(c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100 }), AmoError);
  assert.equal(f.calls.length, 1);
});

test('переезд только читает ОМА: запрос не GET отклоняется до сети', async () => {
  const f = fakeFetch(json({ a: 1 }));
  const send = readOnlyFetch(f.fetchImpl);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post', 'HEAD', 'OPTIONS']) {
    const err = await send(`${BASE}/api/v4/leads`, { method }).catch(e => e);
    assert.ok(err instanceof AmoError, `${method}: ${err}`);
    assert.match(err.message, /только читает/);
  }
  const forged = await send(new Request(`${BASE}/api/v4/leads`, { method: 'DELETE' })).catch(e => e);
  assert.ok(forged instanceof AmoError, String(forged));
  assert.equal(f.calls.length, 0, 'в сеть ничего не ушло');
  assert.deepEqual(await (await send(`${BASE}/api/v4/leads`, { method: 'GET' })).json(), { a: 1 });
  assert.equal(f.calls.length, 1);
});

test('408 шесть раз → AmoError с transient; 200 с телом не JSON → тоже transient', async () => {
  const f = fakeFetch(...Array.from({ length: 6 }, () => json({}, 408)));
  const { c } = client(f);
  const err = await c.get('/api/v4/leads').catch(e => e);
  assert.ok(err instanceof AmoError && err.transient === true, String(err));
  assert.equal(f.calls.length, 6, '408 повторяется');

  const g = fakeFetch(new Response('<html>502 от прокси</html>', { status: 200 }));
  const { c: c2 } = client(g);
  const bad = await c2.get('/api/v4/leads').catch(e => e);
  assert.ok(bad instanceof AmoError && bad.transient === true, String(bad));
  assert.match(bad.message, /не JSON/);
});

// --- скачивание в файл (final-review I1): тело идёт на диск кусками, в памяти не копится ---

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'amo-dl-')), 'f.tmp');

test('download в файл: 8 МБ пишутся по ходу чтения, в ответе только число байт, права 600', async () => {
  const total = 8 * 1024 * 1024;
  const chunk = 64 * 1024;
  const to = tmpFile();
  const onDisk = [];
  let sent = 0;
  let i = 0;
  const stream = new ReadableStream({
    pull(ctrl) {
      if (sent >= total) return ctrl.close();
      // перед каждым куском: сколько уже лежит в файле
      onDisk.push([i++, fs.existsSync(to) ? fs.statSync(to).size : 0]);
      sent += chunk;
      ctrl.enqueue(new Uint8Array(chunk).fill(1));
    },
  });
  const { c } = client(fakeFetch(new Response(stream)));
  const out = await c.download('https://drive-b.amocrm.ru/x', { maxBytes: total, to });
  assert.deepEqual(out, { bytes: total });
  assert.equal(fs.statSync(to).size, total);
  assert.equal(fs.statSync(to).mode & 0o777, 0o600);
  // куски ложатся на диск по мере прихода: к середине потока в файле уже почти половина (до двух кусков в очереди)
  const [mid, size] = onDisk[64];
  assert.equal(mid, 64);
  assert.ok(size >= (64 - 2) * chunk, `к 64-му куску в файле ${size} байт`);
});

test('download в файл: больше maxBytes по ходу чтения → окончательный AmoError, файл удалён, поток отменён', async () => {
  const to = tmpFile();
  let cancelled = false;
  const stream = new ReadableStream({
    pull(ctrl) {
      ctrl.enqueue(bytes(1000));
    },
    cancel() {
      cancelled = true;
    },
  });
  const f = fakeFetch(new Response(stream), new Response(bytes(10)));
  const { c } = client(f);
  const err = await c.download('https://drive-b.amocrm.ru/x', { maxBytes: 2500, to }).catch(e => e);
  assert.ok(err instanceof AmoError, String(err));
  assert.notEqual(err.transient, true, 'предел размера — окончательный сбой');
  assert.match(err.message, /больше предела/);
  assert.ok(cancelled, 'поток не отменён');
  assert.equal(fs.existsSync(to), false, 'недописанный файл удалён');
  assert.equal(f.calls.length, 1, 'без повтора');
});

test('download в файл: Content-Length больше maxBytes — файл не создаётся', async () => {
  const to = tmpFile();
  const { c } = client(fakeFetch(new Response(bytes(10), { headers: { 'content-length': '999999' } })));
  await assert.rejects(c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100, to }), AmoError);
  assert.equal(fs.existsSync(to), false);
});

test('download в файл: обрыв тела → файл с начала, в нём только удачная попытка; шесть обрывов — файла нет', async () => {
  const to = tmpFile();
  const { c } = client(fakeFetch(droppingResponse('abc'), new Response(bytes(4))));
  assert.deepEqual(await c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100, to }), { bytes: 4 });
  assert.deepEqual([...fs.readFileSync(to)], [7, 7, 7, 7]);

  const to2 = tmpFile();
  const { c: c2 } = client(fakeFetch(...Array.from({ length: 6 }, () => droppingResponse('abc'))));
  const err = await c2.download('https://drive-b.amocrm.ru/x', { maxBytes: 100, to: to2 }).catch(e => e);
  assert.ok(err instanceof AmoError && err.transient === true, String(err));
  assert.equal(fs.existsSync(to2), false);
});

test('download в файл: ошибка диска — наружу с кодом, без повторов, файла нет', async () => {
  const to = path.join(tmpFile(), 'нет-такой-папки', 'f.tmp');
  const f = fakeFetch(new Response(bytes(4)), new Response(bytes(4)));
  const { c } = client(f);
  const err = await c.download('https://drive-b.amocrm.ru/x', { maxBytes: 100, to }).catch(e => e);
  assert.equal(err?.code, 'ENOENT', String(err));
  assert.equal(f.calls.length, 1);
});

test('download в файл: отмена посреди тела — файл удалён', async () => {
  const to = tmpFile();
  const ctrl = new AbortController();
  const fetchImpl = async (_url, init) =>
    new Response(
      new ReadableStream({
        pull(c) {
          if (fs.existsSync(to) && fs.statSync(to).size > 0) ctrl.abort(new Error('отмена'));
          if (init.signal?.aborted) return c.error(init.signal.reason);
          c.enqueue(bytes(100));
        },
      }),
    );
  const c = createAmoClient({
    baseUrl: BASE,
    token: TOKEN,
    fetchImpl: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.any([init.signal, ctrl.signal]) }),
    lookup: publicLookup,
    sleep: async () => {
      ctrl.signal.throwIfAborted();
    },
  });
  await assert.rejects(c.download('https://drive-b.amocrm.ru/x', { maxBytes: 1e6, to }));
  assert.equal(fs.existsSync(to), false);
});

// --- токен (final-review M6) ---

test('токен: только видимые символы ASCII; кириллица, пробел внутри и переводы строк — отказ до сети', () => {
  assert.equal(isTokenText('eyJ0eXAi.OiJKV1Q-_~'), true);
  for (const bad of ['', 'abc def', 'токен', 'abc\n', 'a\tb', 'abc\u00a0', 'x'.repeat(4097), null, 42]) {
    assert.equal(isTokenText(bad), false, JSON.stringify(bad));
  }
  assert.throws(() => createAmoClient({ baseUrl: BASE, token: 'ключ' }), TypeError);
});

// Старые вложения ОМА (у примечания нет file_uuid, есть file_name): файл отдаёт сам аккаунт по /download/<имя> с токеном,
// переходом 302 на корзину VK Cloud hb.bizmrg.com/prod_bucket/… с подписью в ссылке (проверено на живой ОМА).
const BIZ = 'https://hb.bizmrg.com/prod_bucket/32674066/1yPs_a.png?AWSAccessKeyId=k&Expires=1&Signature=s';

test('старое вложение: /download/<имя> своего аккаунта с токеном → 302 на hb.bizmrg.com → файл, туда без токена', async () => {
  const f = fakeFetch(new Response(null, { status: 302, headers: { location: BIZ } }), new Response(bytes(6)));
  const { c } = client(f);
  const buf = await c.download('/download/1yPs_a.png', { maxBytes: 100, withToken: true });
  assert.equal(buf.length, 6);
  assert.equal(f.calls[0].url, `${BASE}/download/1yPs_a.png`);
  assert.equal(authHeader(f.calls[0].init), `Bearer ${TOKEN}`);
  assert.equal(f.calls[0].init.redirect, 'manual');
  assert.equal(f.calls[1].url, BIZ);
  assert.equal(authHeader(f.calls[1].init), null);
});

test('старое вложение: токен только в первый запрос и только своему аккаунту', async () => {
  // корзина переводит обратно на свой аккаунт — туда уже без токена
  const back = fakeFetch(
    new Response(null, { status: 302, headers: { location: BIZ } }),
    new Response(null, { status: 302, headers: { location: `${BASE}/download/other.png` } }),
    new Response(bytes(2)),
  );
  await client(back).c.download('/download/a.png', { maxBytes: 100, withToken: true });
  assert.equal(authHeader(back.calls[0].init), `Bearer ${TOKEN}`);
  assert.equal(authHeader(back.calls[1].init), null);
  assert.equal(authHeader(back.calls[2].init), null);
  // с токеном — только путь своего аккаунта: полный адрес, чужой хост, «//хост» — отказ до сети
  for (const bad of [
    'https://drive-b.amocrm.ru/download/a.png',
    'https://other.amocrm.ru/download/a',
    '//evil.com/x',
    'download/a',
  ]) {
    const f = fakeFetch(new Response(bytes(1)));
    await assert.rejects(client(f).c.download(bad, { maxBytes: 100, withToken: true }), AmoError, bad);
    assert.equal(f.calls.length, 0, bad);
  }
  // без withToken токен не уходит и своему аккаунту
  const plain = fakeFetch(new Response(bytes(1)));
  await client(plain).c.download(`${BASE}/download/a.png`, { maxBytes: 100 });
  assert.equal(authHeader(plain.calls[0].init), null);
});

test('старое вложение: 401 и 403 на своём аккаунте — AmoAuthError (дальше выгрузка проверит токен)', async () => {
  for (const status of [401, 403]) {
    const f = fakeFetch(new Response('no', { status }));
    await assert.rejects(client(f).c.download('/download/a.png', { maxBytes: 100, withToken: true }), AmoAuthError);
  }
});

test('корзина VK Cloud ОМА: только hb.bizmrg.com/prod_bucket/ и только переходом с хоста ОМА', async () => {
  assert.equal(isAllowedFileUrl(BIZ), false);
  assert.equal(isAllowedFileUrl(BIZ, { afterRedirect: true }), true);
  assert.equal(isAllowedFileUrl('https://hb.bizmrg.com/other_bucket/x', { afterRedirect: true }), false);
  assert.equal(isAllowedFileUrl('https://hb.bizmrg.com/prod_bucket/../other/x', { afterRedirect: true }), false);
  assert.equal(isAllowedFileUrl('https://hb.bizmrg.com/prod_bucketX/x', { afterRedirect: true }), false);
  assert.equal(isAllowedFileUrl('https://evil.hb.bizmrg.com/prod_bucket/x', { afterRedirect: true }), false);
  // корзина S3 по-прежнему с любого пути
  assert.equal(
    isAllowedFileUrl('https://amocrm-drive-prod.s3.eu-central-1.amazonaws.com/abc', { afterRedirect: true }),
    true,
  );
  // переход из корзины VK Cloud в другую её папку — отказ
  const f = fakeFetch(
    new Response(null, { status: 302, headers: { location: BIZ } }),
    new Response(null, { status: 302, headers: { location: 'https://hb.bizmrg.com/other/x' } }),
    new Response(bytes(1)),
  );
  await assert.rejects(client(f).c.download('/download/a.png', { maxBytes: 100, withToken: true }), AmoError);
  assert.equal(f.calls.length, 2);
});

test('предел размера файла помечен tooBig: выгрузка пишет понятную причину', async () => {
  const f = fakeFetch(new Response(bytes(50)));
  await assert.rejects(client(f).c.download('https://drive-b.amocrm.ru/x', { maxBytes: 10 }), e => e.tooBig === true);
});

// Живая ОМА: на удалённое старое вложение аккаунт отвечает 302 на свой /404, оттуда — на /dashboard/ и вход.
test('старое вложение: переход аккаунта на свой /404 — файл удалён (404), дальше не идём', async () => {
  const f = fakeFetch(
    new Response(null, { status: 302, headers: { location: `${BASE}/404` } }),
    new Response('<html>'),
  );
  await assert.rejects(
    client(f).c.download('/download/gone.png', { maxBytes: 100, withToken: true }),
    e => e instanceof AmoError && e.status === 404 && !e.transient && !e.soft,
  );
  assert.equal(f.calls.length, 1);
});

test('старое вложение: переход на страницу аккаунта или страница HTML вместо файла — отказ soft, страница не сохраняется', async () => {
  const dash = fakeFetch(
    new Response(null, { status: 302, headers: { location: `${BASE}/dashboard/` } }),
    new Response('<html>вход</html>', { headers: { 'content-type': 'text/html' } }),
  );
  await assert.rejects(
    client(dash).c.download('/download/a.png', { maxBytes: 1000, withToken: true }),
    e => e instanceof AmoError && e.soft === true && /agency\.amocrm\.ru\/dashboard/.test(e.message),
  );
  assert.equal(dash.calls.length, 1);
  const page = fakeFetch(
    new Response('<html>вход</html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  );
  await assert.rejects(
    client(page).c.download('/download/a.png', { maxBytes: 1000, withToken: true }),
    e => e.soft === true && /страницу/.test(e.message),
  );
  // другой поддомен ОМА после своего аккаунта — тоже отказ: старые вложения лежат только в корзине
  const other = fakeFetch(new Response(null, { status: 302, headers: { location: 'https://drive-b.amocrm.ru/x' } }));
  await assert.rejects(
    client(other).c.download('/download/a.png', { maxBytes: 100, withToken: true }),
    e => e.soft === true && /drive-b\.amocrm\.ru/.test(e.message),
  );
});

test('переход на неразрешённый хост — soft, в тексте только хост; 403 корзины после перехода — soft, не временный', async () => {
  const f = fakeFetch(
    new Response(null, {
      status: 302,
      headers: { location: 'https://files.kommo-cdn.example/b/x?Signature=SECRET' },
    }),
  );
  await assert.rejects(client(f).c.download('https://drive-a.amocrm.ru/x', { maxBytes: 100 }), e => {
    assert.equal(e.soft, true);
    assert.match(e.message, /files\.kommo-cdn\.example/);
    assert.doesNotMatch(e.message, /SECRET|Signature/);
    return true;
  });
  const expired = fakeFetch(
    new Response(null, { status: 302, headers: { location: BIZ } }),
    new Response('expired', { status: 403 }),
  );
  await assert.rejects(
    client(expired).c.download('/download/a.png', { maxBytes: 100, withToken: true }),
    e => e instanceof AmoError && e.soft === true && e.status === 403 && !e.transient,
  );
  // 403 на самом аккаунте — это токен
  const own = fakeFetch(new Response('no', { status: 403 }));
  await assert.rejects(client(own).c.download('/download/a.png', { maxBytes: 100, withToken: true }), AmoAuthError);
});

test('старое вложение: /404/ со слешем — тоже 404; ответ 200 без типа или xhtml с аккаунта — не файл', async () => {
  const slash = fakeFetch(new Response(null, { status: 302, headers: { location: `${BASE}/404/` } }));
  await assert.rejects(
    client(slash).c.download('/download/a.png', { maxBytes: 100, withToken: true }),
    e => e.status === 404 && !e.soft,
  );
  for (const type of [null, 'application/xhtml+xml']) {
    const res = new Response('<html/>');
    if (type) res.headers.set('content-type', type);
    else res.headers.delete('content-type');
    const f = fakeFetch(res);
    await assert.rejects(
      client(f).c.download('/download/a.png', { maxBytes: 100, withToken: true }),
      e => e.soft === true,
      String(type),
    );
  }
  // настоящий файл с аккаунта сразу (200 с типом файла) — принимается
  const ok = fakeFetch(new Response(bytes(3), { headers: { 'content-type': 'image/png' } }));
  assert.equal((await client(ok).c.download('/download/a.png', { maxBytes: 100, withToken: true })).length, 3);
});
