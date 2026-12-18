// Рабочий сервер сам разбирает очередь вебхуков: запускаем его как на боевой (отдельный процесс, NODE_ENV=production)
// и ждём, что заявка дойдёт до приёмника с подписью — без ручного вызова очереди.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const sleep = ms => new Promise(wake => setTimeout(wake, ms));
const startListening = server =>
  new Promise(ready => server.listen(0, '127.0.0.1', () => ready(server.address().port)));
// свободный порт: занять нулевой, запомнить номер, отпустить
async function freePort() {
  const probe = createServer();
  const port = await startListening(probe);
  await new Promise(closed => probe.close(closed));
  return port;
}
// повторять check каждые 50 мс, пока не вернёт истину; false — не дождались за ms
async function waitFor(check, ms) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(50)) if (await check()) return true;
  return false;
}

// клиент с одной сессией: каждый ответ должен быть успешным, кука входа запоминается
function sessionClient(apiRoot) {
  let cookie;
  return async (path, method = 'GET', body) => {
    const reply = await fetch(apiRoot + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(reply.ok, true, `${method} ${path}: ${reply.status}`);
    cookie = reply.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return reply.json();
  };
}

test('рабочий сервер доставляет вебхук сам, с подписью', { timeout: 20000 }, async t => {
  const folder = mkdtempSync(join(tmpdir(), 'today-crm-worker-'));
  const received = [];
  const receiver = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    received.push({ body: Buffer.concat(parts).toString(), headers: req.headers });
    res.writeHead(204).end();
  });
  const receiverPort = await startListening(receiver);
  const port = await freePort();
  const crm = spawn(process.execPath, ['server/index.js'], {
    cwd: resolve(import.meta.dirname, '..'),
    stdio: 'ignore',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATABASE_PATH: join(folder, 'crm.db'),
      UPLOAD_DIR: join(folder, 'uploads'),
      TODAY_CRM_WEBHOOK_ALLOWED_HOSTS: '127.0.0.1',
    },
  });
  // уборка: сначала процесс сервера (чтобы не писал в удалённую папку), потом приёмник и папка
  t.after(async () => {
    if (crm.exitCode === null && crm.signalCode === null) {
      const exited = new Promise(gone => crm.once('exit', gone));
      crm.kill('SIGTERM');
      await exited;
    }
    await new Promise(closed => receiver.close(closed));
    rmSync(folder, { recursive: true, force: true });
  });

  const call = sessionClient(`http://127.0.0.1:${port}/api`);
  const serverUp = () =>
    call('/status').then(
      () => true,
      () => crm.exitCode !== null && Promise.reject(new Error('сервер завершился')),
    );
  assert.ok(await waitFor(serverUp, 8000), 'сервер не поднялся за 8 секунд');
  await call('/setup', 'POST', { name: 'Админ', email: 'admin@example.test', password: 'test-password-123' });
  const [pipeline] = await call('/pipelines');
  const hook = await call('/integrations/webhooks', 'POST', {
    name: 'Приёмник',
    url: `http://127.0.0.1:${receiverPort}/hook`,
    events: ['lead.created'],
  });
  await call('/inbox', 'POST', { pipeline_id: pipeline.id, title: 'Заявка', contact_name: 'Анна' });

  assert.ok(await waitFor(() => received.length > 0, 9000), 'вебхук не пришёл за 9 секунд');
  assert.equal(received.length, 1);
  const [{ body, headers }] = received;
  assert.strictEqual(JSON.parse(body).type, 'lead.created');
  const signed = createHmac('sha256', hook.secret).update(`${headers['x-today-crm-timestamp']}.${body}`).digest('hex');
  assert.equal(headers['x-today-crm-signature'], `sha256=${signed}`);
});
