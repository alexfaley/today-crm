// Курсор страниц переписки для агента: номер и время последней прочитанной строки. За период
// чтение упирается в предел (COMMS_SCAN) и на чужой строке: её номер и время сотруднику не отдаются. Поэтому курсор
// непрозрачный: пара зашифрована (AES-256-CTR) и подписана (HMAC-SHA256) на своём секрете CRM (comms_cursor_secret
// в app_settings). Подпись держит и отбор (сделка, заявка, контакт или период с номером записи): курсор одного отбора
// в другом не принимается. Подделанный или испорченный курсор — null, маршрут отвечает 400
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// секрет создаёт подготовка базы (createDb → createCursorSecret); маршрут читает его из той же базы
const SECRET_SQL = "SELECT value FROM app_settings WHERE key='comms_cursor_secret'";
export function createCursorSecret(db) {
  db.prepare("INSERT OR IGNORE INTO app_settings (key,value) VALUES ('comms_cursor_secret',?)").run(
    randomBytes(32).toString('hex'),
  );
}

const keys = new WeakMap();
function keysOf(db) {
  let k = keys.get(db);
  if (!k) {
    const secret = db.prepare(SECRET_SQL).pluck().get();
    if (!secret) throw new Error('Нет секрета курсора переписки: базу готовит createDb');
    const derive = use => createHmac('sha256', secret).update(use).digest();
    k = { enc: derive('comms-cursor-enc'), mac: derive('comms-cursor-mac') };
    keys.set(db, k);
  }
  return k;
}
const sign = (k, context, body) => createHmac('sha256', k.mac).update(`${context}\n`).update(body).digest();
const TIME = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;
const SHAPE = /^[\w-]{24,200}\.[\w-]{43}$/;

// context — отбор страницы, например «period:0» или «contact:15»; at — время строки текстом UTC или null
export function sealCursor(db, context, { id, at }) {
  const k = keysOf(db);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-ctr', k.enc, iv);
  const body = Buffer.concat([iv, cipher.update(JSON.stringify([id, at ?? null])), cipher.final()]);
  return `${body.toString('base64url')}.${sign(k, context, body).toString('base64url')}`;
}

// { id, at } или null: курсор не этой CRM, другого отбора или испорчен
export function openCursor(db, context, cursor) {
  if (typeof cursor !== 'string' || !SHAPE.test(cursor)) return null;
  const [bodyText, macText] = cursor.split('.');
  const body = Buffer.from(bodyText, 'base64url');
  const mac = Buffer.from(macText, 'base64url');
  const k = keysOf(db);
  if (body.length < 17 || mac.length !== 32 || !timingSafeEqual(mac, sign(k, context, body))) return null;
  const decipher = createDecipheriv('aes-256-ctr', k.enc, body.subarray(0, 16));
  let pair;
  try {
    pair = JSON.parse(Buffer.concat([decipher.update(body.subarray(16)), decipher.final()]).toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(pair) || pair.length !== 2) return null;
  const [id, at] = pair;
  if (!Number.isSafeInteger(id) || id < 1 || (at !== null && !(typeof at === 'string' && TIME.test(at)))) return null;
  return { id, at };
}
