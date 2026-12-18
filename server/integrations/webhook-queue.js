// today CRM: очередь вебхуков. Событие (новая заявка, сделка, смена этапа) кладётся в webhook_events, триггер базы
// раскладывает его по подписанным адресам в webhook_deliveries; здесь доставки забираются пачкой, отправляются
// с подписью HMAC и при сбое повторяются: через 5 с, 30 с, 2 мин и 10 мин, после пятой попытки — «не доставлено».
// Событие со сроком (expires_at в данных, ISO 8601; пока только call.requested, server/comms/actions.js) после срока
// не отправляется, а повтор, который пришёлся бы позже срока, не назначается: доставка сразу «не доставлено».
import { createHmac } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { isAllowedWebhookUrl, OUTBOUND_TIMEOUT_MS, pinnedLookup, resolvePublicAddress } from './webhook-url.js';

const ATTEMPTS = 5;
const RETRY_AFTER_MS = [0, 5000, 30000, 120000, 600000];
const LOCK_MS = 30000;
const TIMEOUT_MS = OUTBOUND_TIMEOUT_MS;
const KEEP_DAYS = 30;

export const EXPIRED_ERROR = 'Срок запроса истёк, не отправлено';
// срок события в мс (expires_at в данных) или null — бессрочное
export function expiresAt(payloadJson) {
  let data;
  try {
    data = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const at = typeof data?.expires_at === 'string' ? Date.parse(data.expires_at) : NaN;
  return Number.isFinite(at) ? at : null;
}

// подпись: HMAC-SHA256 от «время.тело» секретом адреса — получатель проверяет её и свежесть времени
export const signWebhook = (secret, timestamp, body) =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

// адрес проверяется ещё раз перед отправкой (resolvePublicAddress в webhook-url.js)

// POST с готовым телом; результат — код ответа (0, если кода нет). Соединяемся ровно с проверенным адресом
function post(url, address, headers, body) {
  const transport = url.protocol === 'https:' ? https : http;
  const options = {
    method: 'POST',
    lookup: pinnedLookup(address),
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers },
  };
  return new Promise((resolve, reject) => {
    let timer = null;
    const request = transport.request(url, options, response => {
      clearTimeout(timer);
      resolve(response.statusCode || 0);
      response.destroy();
    });
    timer = setTimeout(() => request.destroy(new Error('Webhook: превышено время ожидания')), TIMEOUT_MS);
    request.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    request.end(body);
  });
}

async function deliver(item) {
  if (!isAllowedWebhookUrl(item.url)) throw new Error('Недопустимый адрес webhook');
  const url = new URL(item.url);
  const address = await resolvePublicAddress(url);
  const body = JSON.stringify({
    id: item.event_id,
    type: item.event_type,
    created_at: item.created_at,
    data: JSON.parse(item.payload_json),
  });
  const timestamp = `${Math.floor(Date.now() / 1000)}`;
  return post(
    url,
    address,
    {
      'X-Today-CRM-Event': item.event_type,
      'X-Today-CRM-Delivery': String(item.id),
      'X-Today-CRM-Timestamp': timestamp,
      'X-Today-CRM-Signature': `sha256=${signWebhook(item.secret, timestamp, body)}`,
    },
    body,
  );
}

// доставка с адресом, секретом и событием: общий отбор для такта очереди и немедленной доставки (deliverNow)
const DELIVERY_FIELDS = `SELECT d.id,d.event_id,d.attempts,w.url,w.secret,e.event_type,e.payload_json,e.created_at
  FROM webhook_deliveries d
  JOIN webhook_endpoints w ON w.id=d.endpoint_id
  JOIN webhook_events e ON e.id=d.event_id`;
const DUE = `d.status='pending' AND w.active=1 AND d.next_attempt_at<=@now AND (d.locked_until IS NULL OR d.locked_until<@now)`;
// доставки одного события: адресов вебхуков не больше 20, доставка ищется по уникальному (endpoint_id, event_id) —
// без перебора растущей webhook_deliveries (tests/query-plans.test.js)
export const EVENT_DELIVERIES_SQL = `SELECT d.id,d.event_id,d.attempts,w.url,w.secret,e.event_type,e.payload_json,e.created_at
  FROM webhook_endpoints w
  CROSS JOIN webhook_deliveries d ON d.endpoint_id=w.id AND d.event_id=@event
  JOIN webhook_events e ON e.id=d.event_id
  WHERE ${DUE} ORDER BY d.id`;

// одна попытка доставки: забрать строку (её не возьмёт ни другой процесс, ни такт, ни второй вызов deliverNow), отправить,
// записать итог; при сбое — следующая попытка по расписанию RETRY_AFTER_MS. false — строку уже забрали
async function attempt(db, item) {
  const now = Date.now();
  const expires = expiresAt(item.payload_json);
  if (expires !== null && now >= expires) {
    // срок вышел, пока доставка ждала: не отправляем; строку закрывает тот, кто первым её застал свободной
    return (
      db
        .prepare(
          "UPDATE webhook_deliveries SET status='failed',last_error=?,locked_until=NULL WHERE id=? AND status='pending' AND (locked_until IS NULL OR locked_until<?)",
        )
        .run(EXPIRED_ERROR, item.id, now).changes > 0
    );
  }
  const claimed =
    db
      .prepare(
        "UPDATE webhook_deliveries SET locked_until=?,attempts=attempts+1 WHERE id=? AND status='pending' AND (locked_until IS NULL OR locked_until<?)",
      )
      .run(now + LOCK_MS, item.id, now).changes > 0;
  if (!claimed) return false;
  let status = null,
    error = '';
  try {
    status = await deliver(item);
    if (status < 200 || status >= 300) error = `HTTP ${status}`;
  } catch (failure) {
    error = String(failure.message || failure).slice(0, 300);
  }
  if (!error) {
    db.prepare(
      "UPDATE webhook_deliveries SET status='delivered',response_status=?,last_error='',locked_until=NULL,delivered_at=CURRENT_TIMESTAMP WHERE id=?",
    ).run(status, item.id);
    return true;
  }
  const next = item.attempts + 1;
  const wait = RETRY_AFTER_MS[Math.min(next, RETRY_AFTER_MS.length - 1)];
  // следующая попытка пришлась бы после срока события — это была последняя
  const last = next >= ATTEMPTS || (expires !== null && Date.now() + wait >= expires);
  db.prepare(
    'UPDATE webhook_deliveries SET status=?,response_status=?,last_error=?,next_attempt_at=?,locked_until=NULL WHERE id=?',
  ).run(last ? 'failed' : 'pending', status, error, Date.now() + wait, item.id);
  return true;
}

const running = new WeakSet();

// одна пачка доставок; второй вызов, пока идёт первый, ничего не делает. Возвращает, сколько доставок взято
export async function processWebhookQueue(db, wanted = 10) {
  if (running.has(db)) return 0;
  running.add(db);
  try {
    const batchSize = Math.min(Math.max(Number(wanted) || 1, 1), 100);
    const batch = db
      .prepare(`${DELIVERY_FIELDS} WHERE ${DUE} ORDER BY d.id LIMIT @limit`)
      .all({ now: Date.now(), limit: batchSize });
    let taken = 0;
    // забрал другой процесс или deliverNow — пропускаем
    for (const item of batch) if (await attempt(db, item)) taken += 1;
    // старьё: события без недоставленных доставок и ключи повторной отправки старше месяца
    db.prepare(
      `DELETE FROM webhook_events WHERE created_at<datetime('now','-${KEEP_DAYS} days') AND NOT EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.event_id=webhook_events.id AND d.status='pending')`,
    ).run();
    db.prepare(`DELETE FROM api_idempotency WHERE created_at<datetime('now','-${KEEP_DAYS} days')`).run();
    return taken;
  } finally {
    running.delete(db);
  }
}

// немедленная доставка одного события вне такта («Позвонить» не ждёт
// до 5 с): тот же обработчик попытки, что у такта, и тот же захват строки — такт, второй вызов и другой процесс одну
// доставку дважды не отправят. Сбой — обычные повторы такта. Возвращает, сколько доставок взято
export async function deliverNow(db, eventId) {
  const items = db.prepare(EVENT_DELIVERIES_SQL).all({ event: eventId, now: Date.now() });
  let taken = 0;
  for (const item of items) if (await attempt(db, item)) taken += 1;
  return taken;
}
