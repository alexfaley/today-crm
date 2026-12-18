// Пример мостика между today CRM и сервисом телефонии или мессенджера (без внешних пакетов, нужен Node.js 20+).
// CRM присылает мостику вебхуки call.requested («Позвонить») и message.send («Написать»), подписанные секретом
// подключения. Мостик проверяет подпись, просит сервис («ДемоТел», demotel.js) сделать дело и сообщает итог в CRM
// по API: POST /api/v1/calls, PATCH /api/v1/messages/:id. Запуск и замена сервиса — README.md.
// Один мостик обслуживает одно подключение CRM (один ключ и один секрет): для телефонии и для переписки
// запускаются два экземпляра с разными .env.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { sendMessage, startCall } from './demotel.js';

const { CRM_URL, CRM_KEY, WEBHOOK_SECRET } = process.env;
if (!CRM_URL || !CRM_KEY || !WEBHOOK_SECRET) {
  console.error('Задайте CRM_URL, CRM_KEY и WEBHOOK_SECRET (см. .env.example)');
  process.exit(1);
}
const PORT = Number(process.env.PORT ?? 8787);
const CRM = CRM_URL.replace(/\/+$/, '');

const MAX_SIGNATURE_AGE_SEC = 300; // старше пяти минут вебхук не принимаем
const MAX_WEBHOOK_BYTES = 1024 * 1024; // у вебхуков CRM тело небольшое; большее — 413
const MAX_FILE_BYTES = 25 * 1024 * 1024; // файл больше — не качаем, сообщение уходит как не отправленное
const CRM_ATTEMPTS = 5;

// 1. Подпись. CRM считает HMAC-SHA256 от «время.тело» секретом подключения (server/integrations/webhook-queue.js).
function isSigned(headers, rawBody) {
  const sentAt = Number(headers['x-today-crm-timestamp']);
  if (!Number.isFinite(sentAt) || Math.abs(Date.now() / 1000 - sentAt) > MAX_SIGNATURE_AGE_SEC) return false;
  const digest = createHmac('sha256', WEBHOOK_SECRET).update(`${sentAt}.${rawBody}`).digest('hex');
  const want = Buffer.from(`sha256=${digest}`);
  const have = Buffer.from(String(headers['x-today-crm-signature'] ?? ''));
  return have.length === want.length && timingSafeEqual(have, want);
}

// 2. Запросы в CRM по ключу подключения. 429 и 503 (идёт импорт таблицы) — ждём Retry-After и повторяем;
// сбой сети и 5xx — тоже, с растущей паузой. Остальные 4xx повтор не лечит: ошибка уходит вызывающему.
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function crm(method, path, body) {
  for (let attempt = 1; ; attempt += 1) {
    let reply;
    try {
      reply = await fetch(`${CRM}${path}`, {
        method,
        headers: { Authorization: `Bearer ${CRM_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (error) {
      if (attempt >= CRM_ATTEMPTS) throw error;
      await wait(500 * 2 ** attempt);
      continue;
    }
    if (reply.ok) return reply.json();
    const retryable = reply.status === 429 || reply.status >= 500;
    if (!retryable || attempt >= CRM_ATTEMPTS) {
      const text = await reply.text();
      throw new Error(`CRM ответила ${reply.status} на ${method} ${path}: ${text.slice(0, 300)}`);
    }
    await wait((Number(reply.headers.get('retry-after')) || 2 ** attempt) * 1000);
  }
}

// 3. «Позвонить»: call.requested { request_id, manager, to, deal_id, contact_id, requested_at, expires_at }.
// Звонок в CRM появится, когда сервис сообщит итог. external_id — номер звонка у сервиса: повтор с тем же номером
// обновляет запись, дубля нет. request_id запоминаем, чтобы повтор вебхука не набрал номер второй раз.
// expires_at — срок запроса (минута после нажатия, ISO 8601 в UTC): позже номер не набираем, менеджер мог уже отойти.
// Подпись проверяет время отправки, а срок — время нажатия: повтор после долгого сбоя приходит со свежей подписью
const isExpired = data => {
  const at = Date.parse(data?.expires_at ?? '');
  return Number.isFinite(at) && Date.now() >= at;
};
const requested = new Set();
// память о последних событиях ограничена: самые старые забываются
function remember(set, value) {
  set.add(value);
  if (set.size > 5000) set.delete(set.values().next().value);
}
async function onCallRequested(data) {
  if (requested.has(data.request_id)) return;
  remember(requested, data.request_id);
  const { call_id } = await startCall({ to: data.to, manager: data.manager }, result =>
    crm('POST', '/api/v1/calls', {
      external_id: call_id,
      direction: 'outgoing',
      to: data.to,
      manager: data.manager?.email ?? data.manager?.id,
      deal_id: data.deal_id,
      contact_id: data.contact_id,
      status: result.status,
      // время события — ISO 8601 с поясом, не дальше 10 минут в будущее
      started_at: result.started_at.toISOString(),
      duration_sec: result.duration_sec,
      recording_url: result.recording_url,
    }).catch(error => console.error('Звонок не записан в CRM:', error.message)),
  );
}

// 4. «Написать»: message.send { id, channel, to, text, manager, deal_id, reply_to, attachments }.
// id — номер сообщения в CRM; по нему мостик сообщает статусы. Ссылки на файлы подписаны и живут час: после ручного
// повтора через час они дают 404, тогда сообщение помечается «не отправлено».
async function download(file) {
  const reply = await fetch(file.url, { signal: AbortSignal.timeout(30_000) });
  if (!reply.ok)
    throw new Error(`файл «${file.name ?? 'без имени'}» не скачался (HTTP ${reply.status}), ссылка могла устареть`);
  const data = Buffer.from(await reply.arrayBuffer());
  if (data.length > MAX_FILE_BYTES) throw new Error(`файл «${file.name ?? 'без имени'}» слишком большой`);
  return { name: file.name, mime: file.mime, size: data.length, data };
}

// статус в CRM не понижается (sent, delivered, read), failed ставится, пока сообщение не доставлено
const report = (id, body) =>
  crm('PATCH', `/api/v1/messages/${id}`, body).catch(error => console.error(`Статус сообщения ${id}:`, error.message));

const sent = new Set();
async function onMessageSend(data) {
  if (sent.has(data.id)) return; // повтор вебхука того же сообщения
  remember(sent, data.id);
  try {
    const files = [];
    for (const file of data.attachments ?? []) files.push(await download(file));
    const { message_id } = await sendMessage({ channel: data.channel, to: data.to, text: data.text, files }, status =>
      report(data.id, { status }),
    );
    // external_id пишется один раз: по нему CRM связывает ответы клиента (reply_to) и повторы
    await report(data.id, { status: 'sent', external_id: message_id });
  } catch (error) {
    sent.delete(data.id); // кнопка «Повторить» в CRM шлёт то же сообщение снова, его надо принять
    await report(data.id, { status: 'failed', error: error.message });
  }
}

const HANDLERS = { 'call.requested': onCallRequested, 'message.send': onMessageSend };
const seenDeliveries = new Set(); // номер доставки постоянен при повторах CRM; отсеиваем дубли

// 5. HTTP: POST /webhook от CRM, GET /health для проверки. Отвечаем сразу, работаем после ответа: CRM ждёт 2xx
// недолго, медленный ответ она посчитает сбоем и пришлёт событие ещё раз.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_WEBHOOK_BYTES) {
        reject(Object.assign(new Error('тело больше предела'), { status: 413 }));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const reply = (res, status, text) => res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(text);

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return reply(res, 200, 'ok');
  if (req.method !== 'POST' || req.url !== '/webhook') return reply(res, 404, 'not found');
  let raw;
  try {
    raw = await readBody(req);
  } catch (error) {
    return reply(res, error.status ?? 400, 'bad request');
  }
  // подпись считается от тела как пришло, до разбора JSON
  if (!isSigned(req.headers, raw)) return reply(res, 401, 'bad signature');
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return reply(res, 400, 'bad json');
  }
  const delivery = req.headers['x-today-crm-delivery'];
  if (delivery && seenDeliveries.has(delivery)) return reply(res, 200, 'duplicate');
  if (delivery) remember(seenDeliveries, delivery);
  // устаревший запрос звонка: 200, чтобы CRM не повторяла, и строка в журнал
  if (event.type === 'call.requested' && isExpired(event.data)) {
    console.warn(`Запрос звонка ${event.data?.request_id ?? ''} устарел (срок ${event.data.expires_at}), не звоним`);
    return reply(res, 200, 'expired');
  }
  reply(res, 200, 'accepted');
  const handler = HANDLERS[event.type];
  if (handler) handler(event.data ?? {}).catch(error => console.error(`Событие ${event.type}:`, error.message));
});

server.listen(PORT, '0.0.0.0', () => console.log(`bridge example listening on port ${server.address().port}`));
