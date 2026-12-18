// Локальное демо (npm run demo, scripts/demo.mjs): наполнение вымышленными данными не меняется от правок кода,
// прокси отдаёт CRM с готовой сессией, в режиме «только просмотр» запись закрыта, большие и лишние тела отклоняются.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { after, test } from 'node:test';

// демо проверяет, что интерфейс собран; в CI тесты идут до сборки — кладём заглушку и потом убираем
const INDEX = 'dist/index.html';
if (!existsSync(INDEX)) {
  mkdirSync('dist', { recursive: true });
  writeFileSync(INDEX, '<!doctype html><title>заглушка теста демо</title>');
  after(() => rmSync(INDEX, { force: true }));
}

const freePort = () =>
  new Promise(done => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

// запускает демо и ждёт строку «today CRM, демо: http://…»
async function startDemo(env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['scripts/demo.mjs'], {
    env: { ...process.env, DEMO_PORT: String(port), DEMO_HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  after(() => child.kill('SIGKILL'));
  let log = '';
  await new Promise((done, failed) => {
    const timer = setTimeout(() => failed(new Error('демо не поднялось за 60 с:\n' + log)), 60_000);
    const listen = chunk => {
      log += chunk;
      if (log.includes(`today CRM, демо: http://127.0.0.1:${port}`)) {
        clearTimeout(timer);
        done();
      }
    };
    child.stdout.on('data', listen);
    child.stderr.on('data', listen);
    child.on('exit', code => failed(new Error(`демо вышло с кодом ${code}:\n${log}`)));
  });
  return `http://127.0.0.1:${port}`;
}

// запрос мимо fetch: fetch не умеет GET с телом
const rawRequest = (base, { method, path, body, headers = {} }) =>
  new Promise((done, failed) => {
    const req = request(base + path, { method, headers }, res => {
      let text = '';
      res
        .on('data', chunk => (text += chunk))
        .on('end', () => done({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', failed);
    req.end(body);
  });

test('демо: наполнение и запись через прокси', async () => {
  const base = await startDemo();
  const list = async path => (await (await fetch(`${base}/api${path}`)).json()).length;
  const pipelines = await (await fetch(`${base}/api/pipelines`)).json();
  assert.deepEqual(
    pipelines.map(p => p.name),
    ['Воронка — новые лиды', 'Повторные продажи'],
  );
  assert.deepEqual(
    {
      companies: await list('/companies'),
      contacts: await list('/contacts'),
      users: await list('/users'),
      tasks: await list('/tasks'),
      deals: await list(`/deals?pipeline_id=${pipelines[0].id}`),
      repeatDeals: await list(`/deals?pipeline_id=${pipelines[1].id}`),
    },
    { companies: 18, contacts: 18, users: 3, tasks: 28, deals: 19, repeatDeals: 0 },
  );

  // запись проходит, заголовки защиты и тип ответа на месте
  const created = await fetch(`${base}/api/companies`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Компания из теста демо' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(created.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.match(created.headers.get('content-type'), /application\/json/);
  assert.equal(await list('/companies'), 19);

  // GET с телом и тело больше 16 МБ — 413
  const getWithBody = await rawRequest(base, {
    method: 'GET',
    path: '/api/companies',
    body: '{}',
    headers: { 'Content-Type': 'application/json', 'Content-Length': '2' },
  });
  assert.deepEqual(
    [getWithBody.status, JSON.parse(getWithBody.text)],
    [413, { error: 'Тело запроса не поддерживается' }],
  );
  const huge = await rawRequest(base, {
    method: 'POST',
    path: '/api/companies',
    body: Buffer.alloc(16 * 1024 * 1024 + 1, 0x20),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(huge.status, 413);
  assert.equal(await list('/companies'), 19);
});

test('публичное демо: только просмотр', async () => {
  const base = await startDemo({ PUBLIC_DEMO_READ_ONLY: '1' });
  assert.equal((await fetch(`${base}/api/companies`)).status, 200);
  assert.equal((await fetch(`${base}/api/companies`, { method: 'HEAD' })).status, 200);
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    const reply = await fetch(`${base}/api/companies`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(reply.status, 405, method);
    assert.equal(reply.headers.get('allow'), 'GET, HEAD');
    assert.deepEqual(await reply.json(), { error: 'Публичное демо доступно только для просмотра' });
  }
});
