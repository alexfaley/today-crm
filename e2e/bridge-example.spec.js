// Пример мостика (tools/bridge-example): запускается внешним процессом на свободном порту.
// Два теста идут настоящим путём: подключение с адресом мостика, кнопка CRM, вебхук от очереди CRM, ответ мостика
// по API (сервер e2e разрешает вебхуки на 127.0.0.1, scripts/e2e-server.mjs). Остальные подписывают вебхук сами
// так же, как server/integrations/webhook-queue.js, чтобы проверить отказ и сбои.
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTcp } from 'node:net';
import { commsTest as test, expect } from './fixtures.js';
import { bridge, cleanBridges, dealWithContact } from './comms-bridge.js';

test.afterEach(({ api }) => cleanBridges(api));

// свободный порт: нужен до запуска мостика, адрес мостика записывается в подключение раньше его ключа
async function freePort() {
  const probe = createTcp();
  await new Promise(wake => probe.listen(0, '127.0.0.1', wake));
  const { port } = probe.address();
  await new Promise(wake => probe.close(wake));
  return port;
}

// запуск мостика: порт 0 — система выдаёт свободный; порт мостик пишет в первую строку вывода
async function startBridge({ baseURL, link, port: wanted = 0 }) {
  const child = spawn(process.execPath, ['tools/bridge-example/server.js'], {
    env: {
      PATH: process.env.PATH,
      PORT: String(wanted),
      CRM_URL: baseURL,
      CRM_KEY: link.token,
      WEBHOOK_SECRET: link.secret,
      DEMOTEL_DELAY_MS: '50',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', chunk => {
      out += chunk;
      const found = /listening on port (\d+)/.exec(out);
      if (found) resolve(Number(found[1]));
    });
    child.on('exit', code => reject(new Error(`мостик завершился: ${code}`)));
    setTimeout(() => reject(new Error('мостик не запустился')), 10_000);
  });
  return { url: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

// вебхук так, как его отправляет CRM
function send(url, secret, type, data, { age = 0, sign = true } = {}) {
  const body = JSON.stringify({ id: 1, type, created_at: '2026-12-07 10:00:00', data });
  const timestamp = String(Math.floor(Date.now() / 1000) - age);
  const digest = createHmac('sha256', sign ? secret : 'другой-секрет')
    .update(`${timestamp}.${body}`)
    .digest('hex');
  return fetch(`${url}/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Today-CRM-Event': type,
      'X-Today-CRM-Delivery': String(Math.random()),
      'X-Today-CRM-Timestamp': timestamp,
      'X-Today-CRM-Signature': `sha256=${digest}`,
    },
    body,
  });
}

const until = async (read, ok) => {
  for (let i = 0; i < 100; i += 1) {
    const value = await read();
    if (ok(value)) return value;
    await new Promise(wake => setTimeout(wake, 100));
  }
  throw new Error('не дождались');
};

test('«Позвонить»: CRM доставляет call.requested мостику, мостик присылает звонок через API', async ({
  api,
  request,
  baseURL,
}) => {
  const port = await freePort();
  const service = await bridge(api, request, { phone: `http://127.0.0.1:${port}/webhook` });
  const { deal, contact } = await dealWithContact(api);
  const app = await startBridge({ baseURL, link: service.phoneLink, port });
  try {
    const asked = await api.post(`/api/deals/${deal.id}/call`, { contact_id: contact.id });
    expect(asked.request_id).toBeTruthy();
    const call = await until(
      async () => (await api.deal(deal.id)).communications.find(item => item.kind === 'call'),
      row => row?.status === 'answered',
    );
    expect(call.direction).toBe('outgoing');
    expect(call.duration_sec).toBeGreaterThan(0);
  } finally {
    app.stop();
  }
});

test('мостик принимает подписанный call.requested один раз: повтор звонок не дублирует', async ({
  api,
  request,
  baseURL,
}) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api);
  const app = await startBridge({ baseURL, link: service.phoneLink });
  try {
    const data = { request_id: 'req-1', to: phone.tel, deal_id: deal.id, contact_id: contact.id };
    expect((await send(app.url, service.phoneLink.secret, 'call.requested', data)).status).toBe(200);
    await until(
      async () => (await api.deal(deal.id)).communications.find(item => item.kind === 'call'),
      row => row?.status === 'answered',
    );
    await send(app.url, service.phoneLink.secret, 'call.requested', data);
    await new Promise(wake => setTimeout(wake, 500));
    expect((await api.deal(deal.id)).communications.filter(item => item.kind === 'call')).toHaveLength(1);
  } finally {
    app.stop();
  }
});

// финальная проверка, I3: свежая подпись не спасает запрос, чей срок (expires_at) вышел, — мостик номер не набирает
test('устаревший call.requested мостик не выполняет: срок по expires_at', async ({ api, request, baseURL }) => {
  const service = await bridge(api, request);
  const { deal, contact, phone } = await dealWithContact(api);
  const app = await startBridge({ baseURL, link: service.phoneLink });
  try {
    const requested = Date.now() - 120_000;
    const data = {
      request_id: 'req-stale',
      to: phone.tel,
      deal_id: deal.id,
      contact_id: contact.id,
      requested_at: new Date(requested).toISOString(),
      expires_at: new Date(requested + 60_000).toISOString(),
    };
    const answer = await send(app.url, service.phoneLink.secret, 'call.requested', data);
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe('expired');
    await new Promise(wake => setTimeout(wake, 500));
    expect((await api.deal(deal.id)).communications.filter(item => item.kind === 'call')).toHaveLength(0);
  } finally {
    app.stop();
  }
});

test('неверная или устаревшая подпись — 401 у мостика', async ({ api, request, baseURL }) => {
  const service = await bridge(api, request);
  const app = await startBridge({ baseURL, link: service.phoneLink });
  try {
    const data = { request_id: 'req-2', to: '+79000000000', deal_id: 1 };
    expect((await send(app.url, service.phoneLink.secret, 'call.requested', data, { sign: false })).status).toBe(401);
    expect((await send(app.url, service.phoneLink.secret, 'call.requested', data, { age: 600 })).status).toBe(401);
    const bare = await fetch(`${app.url}/webhook`, { method: 'POST', body: '{}' });
    expect(bare.status).toBe(401);
  } finally {
    app.stop();
  }
});

test('«Написать»: CRM доставляет message.send с файлом, мостик скачивает его и сообщает sent, затем delivered', async ({
  api,
  request,
  baseURL,
}) => {
  const port = await freePort();
  const service = await bridge(api, request, { chat: `http://127.0.0.1:${port}/webhook` });
  const { deal, contact } = await dealWithContact(api);
  const upload = await request.post(`/api/attachments/deal/${deal.id}`, {
    data: Buffer.from('счёт'),
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent('schet.txt'),
      'X-File-Type': 'text/plain',
    },
  });
  expect(upload.ok(), await upload.text()).toBeTruthy();
  const file = await upload.json();
  const app = await startBridge({ baseURL, link: service.chatLink, port });
  try {
    const out = await api.post(`/api/deals/${deal.id}/messages`, {
      channel: 'whatsapp',
      contact_id: contact.id,
      text: 'Счёт во вложении',
      attachment_ids: [file.id],
    });
    // доставлено: файл по подписанной ссылке скачался (иначе мостик поставил бы failed)
    const row = await until(
      async () => (await api.deal(deal.id)).communications.find(item => item.id === out.id),
      item => item?.status === 'delivered',
    );
    expect(row.status).toBe('delivered');
  } finally {
    app.stop();
  }
});

test('message.send: файл по просроченной ссылке — «не отправлено» с текстом ошибки', async ({
  api,
  request,
  baseURL,
}) => {
  const service = await bridge(api, request);
  const { deal, contact } = await dealWithContact(api);
  const second = await api.post(`/api/deals/${deal.id}/messages`, {
    channel: 'whatsapp',
    contact_id: contact.id,
    text: 'Ещё один счёт',
  });
  const files = createServer((req, res) => res.writeHead(404).end()).listen(0, '127.0.0.1');
  await new Promise(wake => files.once('listening', wake));
  const app = await startBridge({ baseURL, link: service.chatLink });
  try {
    const gone = {
      id: second.id,
      channel: 'whatsapp',
      to: '+79000000000',
      text: 'Ещё один счёт',
      deal_id: deal.id,
      attachments: [{ name: 'a.txt', url: `http://127.0.0.1:${files.address().port}/gone` }],
    };
    await send(app.url, service.chatLink.secret, 'message.send', gone);
    const failed = await until(
      async () => (await api.deal(deal.id)).communications.find(item => item.id === second.id),
      item => item?.status === 'failed',
    );
    expect(failed.error_text).toContain('файл');
  } finally {
    app.stop();
    files.close();
  }
});
