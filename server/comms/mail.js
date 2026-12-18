// today CRM: почта через мостик.
// Подключение вида mail — один ящик (integration_links.mailbox): общий (sales@) или личный ящик сотрудника
// (mail_personal, mail_owner_id). Мостик (tools/bridge-mail) читает ящик по IMAP и присылает письмо
// POST /api/v1/messages с channel 'email' (server/comms/api.js), вложения — файлами POST /api/v1/messages/:id/files
// (server/comms/mail-files.js); письмо из CRM уходит событием message.send (server/comms/actions.js), мостик
// отправляет его по SMTP и сообщает итог PATCH (sent или failed).
// Что попадает в CRM:
// - рассылки и автоответы — нет: заголовки List-Id, Auto-Submitted (кроме no), Precedence bulk|list|junk, адрес
//   отправителя вида no-reply, mailer-daemon, postmaster — ответ 202 { ignored: причина };
// - ответ в цепочку, уже привязанную к сделке или заявке (In-Reply-To и References по номерам писем подключения
//   и по номеру цепочки), — в ту же сделку, даже если контакт сменил адрес;
// - иначе только письмо, где второй адрес есть у контакта или компании CRM (entity_keys, как защита от дублей):
//   привязка — как у звонка (server/comms/resolve.js), ключ — адрес. Письмо с незнакомого адреса на общий ящик —
//   заявка «Входящих», если у подключения стоит галочка mail_inbox; личный ящик письма людей не из CRM не сохраняет.
// Номер письма (external_id) — его Message-ID без угловых скобок: повтор того же письма — та же строка. Номер цепочки
// (thread_key) — Message-ID первого письма цепочки (первый в References, иначе In-Reply-To, иначе своё). HTML письма
// CRM не показывает: без текстовой части текст собирается из HTML (теги убираются, сущности раскрываются)
import { cleanText } from '../integrations/http.js';
import { collectComms } from './live.js';
import { CommsError } from './errors.js';
import { findManager, KEY_HITS_SQL, resolveTarget } from './resolve.js';
import { threadKey } from './thread-key.js';

export const MAIL = 'email';
export const MAX_ADDRESSES = 50;
export const MAX_REFERENCES = 20;
export const MAX_SUBJECT = 255;
// текст письма в базе: событие мостика и так до 64 КБ
export const MAX_MAIL_TEXT = 60_000;
export const MAIL_STATUSES = new Set(['pending', 'sent', 'failed']);

const bad = message => {
  throw new CommsError(400, message);
};

// --- адреса и номера писем ---

// адрес почты: локальная часть и домен с точкой, без пробелов и угловых скобок
const ADDRESS = /^[^\s@<>()",;:\\[\]]{1,64}@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;
export const isAddress = value => typeof value === 'string' && value.length <= 254 && ADDRESS.test(value);

// «Ирина <irina@firma.ru>», «irina@firma.ru» или { name, address } → { name, address } (адрес строчными); иначе null
export function parseAddress(value) {
  let name = '';
  let address = '';
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    name = cleanText(value.name, 200);
    address = cleanText(value.address, 300);
  } else if (typeof value === 'string') {
    const text = value.trim().slice(0, 600);
    const angle = /^(.*)<([^<>]*)>\s*$/.exec(text);
    if (angle) {
      name = angle[1]
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .trim();
      address = angle[2].trim();
    } else address = text;
  }
  address = address.toLowerCase();
  if (!isAddress(address)) return null;
  // eslint-disable-next-line no-control-regex -- управляющие символы в имени не нужны
  name = name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200);
  return { name, address };
}

// список адресов поля: массив строк или { name, address }; строка — один адрес или несколько через запятую
export function addressList(value, field, max = MAX_ADDRESSES) {
  if (value == null || value === '') return [];
  const items = typeof value === 'string' ? value.split(/[,;](?=(?:[^"]*"[^"]*")*[^"]*$)/) : value;
  if (!Array.isArray(items) || items.length > max) bad(`${field}: список до ${max} адресов`);
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item === 'string' && !item.trim()) continue;
    const parsed = parseAddress(item);
    if (!parsed) bad(`${field}: проверьте адрес`);
    if (seen.has(parsed.address)) continue;
    seen.add(parsed.address);
    out.push(parsed);
  }
  return out;
}

// Message-ID без угловых скобок; пусто — null
const MESSAGE_ID = /^[^\s<>]{1,250}$/;
export function messageId(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return null;
  const text = value
    .trim()
    .replace(/^<(.*)>$/, '$1')
    .trim();
  return MESSAGE_ID.test(text) ? text : null;
}

// References: массив номеров или строка «<a@x> <b@y>». Длинная цепочка — первое письмо и последние: первым номером
// находится цепочка, последними — письмо, на которое ответили
export function idList(value) {
  let raw = [];
  if (Array.isArray(value)) raw = value;
  else if (typeof value === 'string') raw = value.match(/<[^<>\s]+>/g) || value.split(/\s+/);
  const out = [];
  for (const item of raw.slice(0, 500)) {
    const id = messageId(item);
    if (id && !out.includes(id)) out.push(id);
  }
  return out.length > MAX_REFERENCES ? [out[0], ...out.slice(-(MAX_REFERENCES - 1))] : out;
}

// заголовок письма без учёта регистра имени
const headerOf = (headers, name) => {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return '';
  for (const [key, value] of Object.entries(headers))
    if (key.toLowerCase() === name) return typeof value === 'string' ? value.trim() : '';
  return '';
};

// адрес отправителя рассылки, автоответа или служебного ящика
const ROBOT = /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounces?)([+._-].*)?$/i;
export const isRobotAddress = address => ROBOT.test(String(address || '').split('@')[0]);

// рассылка или автоответ: причина отказа или null. Своё письмо из ящика (Отправленные) рассылкой не считается
export function ignoreReason({ direction, from, headers }) {
  if (direction === 'outgoing') return null;
  if (headerOf(headers, 'list-id') || headerOf(headers, 'list-unsubscribe')) return 'list';
  const auto = headerOf(headers, 'auto-submitted').toLowerCase();
  if (auto && auto !== 'no') return 'auto';
  if (headerOf(headers, 'x-autoreply') || headerOf(headers, 'x-autorespond')) return 'auto';
  if (/^(bulk|list|junk|auto_reply)$/i.test(headerOf(headers, 'precedence'))) return 'bulk';
  if (from && isRobotAddress(from.address)) return 'noreply';
  return null;
}

// --- текст ---

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  laquo: '«',
  raquo: '»',
  mdash: '—',
};
const decodeEntities = text =>
  text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, code) => {
    if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? all;
    const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
  });

// HTML письма → простой текст: блоки скриптов, стилей и комментарии убираются целиком, переводы строк — на месте
// блоков, остальные теги выбрасываются, сущности раскрываются. Разметку CRM не показывает никогда
export function htmlToText(html) {
  return decodeEntities(
    String(html || '')
      .slice(0, 2_000_000)
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table)\s*>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '• ')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/[ \t\u00a0]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// текст письма: текстовая часть, без неё — из HTML; управляющие символы, кроме перевода строки и табуляции, убираются
export function mailText(text, html) {
  const plain = typeof text === 'string' && text.trim() ? text : htmlToText(typeof html === 'string' ? html : '');
  return (
    plain
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex -- управляющие символы письма в CRM не нужны
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .trim()
      .slice(0, MAX_MAIL_TEXT)
  );
}

// --- событие мостика ---

const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const FUTURE_SLACK_MS = 10 * 60 * 1000;
const sqlTime = date => date.toISOString().slice(0, 19).replace('T', ' ');
function sentAt(value) {
  if (value == null || value === '') return null;
  const text = typeof value === 'string' ? value.trim() : '';
  let ms = NaN;
  if (typeof value === 'number' || /^\d+$/.test(text)) ms = Number(value) * 1000;
  else if (ISO_WITH_ZONE.test(text)) ms = Date.parse(text);
  else bad('sent_at: unix-секунды или ISO 8601 с поясом (Z или +03:00)');
  if (!Number.isFinite(ms) || new Date(ms).getUTCFullYear() < 2000) bad('Неверное время sent_at');
  // письмо из будущего (часы отправителя спешат) ложится текущим временем
  return sqlTime(new Date(Math.min(ms, Date.now() + FUTURE_SLACK_MS)));
}

// письмо из тела запроса мостика
export function mailInput(link, body) {
  const direction = body.direction;
  if (direction !== 'incoming' && direction !== 'outgoing') bad('direction — incoming или outgoing');
  const id = messageId(body.message_id);
  if (!id) bad('Укажите message_id письма');
  const [from] = addressList(body.from == null ? [] : [body.from], 'from');
  const to = addressList(body.to, 'to');
  const cc = addressList(body.cc, 'cc');
  if (!from) bad('Укажите from');
  if (body.text != null && typeof body.text !== 'string') bad('text — строка');
  if (body.html != null && typeof body.html !== 'string') bad('html — строка');
  let status = null;
  if (direction === 'outgoing') {
    status = body.status == null || body.status === '' ? 'sent' : body.status;
    if (status !== 'sent' && status !== 'failed') bad('status письма — sent или failed');
  }
  const own = String(link.mailbox || '').toLowerCase();
  // второй адрес письма: у входящего — отправитель, у исходящего — получатели
  const others =
    direction === 'incoming'
      ? [from.address].filter(address => address !== own)
      : [...to, ...cc].map(item => item.address).filter(address => address !== own);
  return {
    kind: 'email',
    external_id: id,
    direction,
    channel: MAIL,
    status,
    created_at: sentAt(body.sent_at),
    manager: body.manager,
    deal_id: body.deal_id ?? null,
    contact_id: body.contact_id ?? null,
    subject: cleanText(typeof body.subject === 'string' ? body.subject.replace(/\s+/g, ' ') : '', MAX_SUBJECT),
    text: mailText(body.text, body.html),
    in_reply_to: messageId(body.in_reply_to),
    references: idList(body.references),
    headers: body.headers,
    from,
    to,
    cc,
    others,
    error_text: status === 'failed' ? cleanText(body.error, 1000) || null : null,
  };
}

// --- запросы ---

// письмо подключения по номеру — уникальный индекс idx_deal_communications_external
export const MAIL_BY_ID_SQL = `SELECT id,kind,direction,status,deal_id,inbox_lead_id,contact_id,thread_key
  FROM deal_communications WHERE integration_id=@link AND external_id=@external`;
// цепочка подключения по номеру: самое свежее письмо цепочки, привязанное к сделке или заявке —
// idx_deal_communications_thread (integration_id, thread_key)
export const THREAD_ROW_SQL = `SELECT id,deal_id,inbox_lead_id,contact_id,thread_key FROM deal_communications
  WHERE integration_id=@link AND thread_key=@key ORDER BY id DESC LIMIT 1`;
// размер цепочки и её первое письмо (тема цепочки в ленте) — письма этой сделки, по тому же индексу. Одна цепочка
// бывает в двух сделках: прежняя сделка ушла в корзину и ответ лёг в новую, мостик сам назвал сделку (deal_id) —
// карточка сделки считает только свои письма. Писем в цепочке единицы: deal_id проверяется
// по строкам, найденным индексом
export const THREAD_COUNT_SQL = `SELECT COUNT(*) count,MIN(id) first FROM deal_communications
  WHERE integration_id=@link AND thread_key=@key AND deal_id IS @deal`;
const INSERT_SQL = `INSERT INTO deal_communications
  (deal_id,inbox_lead_id,user_id,kind,direction,subject,body,created_at,source,integration_id,external_id,channel,peer,
   conv_key,contact_id,status,thread_key,meta_json,reply_to_id,seen_at,error_text)
  VALUES (@deal_id,@inbox_lead_id,@user_id,'email',@direction,@subject,@body,@created_at,'integration',@integration_id,
   @external_id,'email',@peer,@conv_key,@contact_id,@status,@thread_key,@meta_json,@reply_to_id,@seen_at,@error_text)`;

// ключ «разговора» почты в окне чата: одна вкладка «Почта» на ящик подключения (server/comms/threads.js)
export const mailConvKey = link => threadKey(link.id, MAIL, String(link.mailbox || 'mail').toLowerCase());

// живые контакт или компания с этим адресом (в entity_keys только записи не из корзины)
const keyHit = (db, kind, address) =>
  db
    .prepare(KEY_HITS_SQL)
    .pluck()
    .get({ keys: JSON.stringify(['email:' + address]), kind }) ?? null;
// первый адрес, который есть у контакта, затем у компании CRM
function knownAddress(db, addresses) {
  for (const kind of ['contact', 'company'])
    for (const address of addresses) if (keyHit(db, kind, address)) return address;
  return null;
}

// цепочка письма в этом подключении: по номерам писем, на которые ответили (свежие первыми), затем по номеру цепочки
function findThread(db, link, input) {
  const ids = [...new Set([input.in_reply_to, ...[...input.references].reverse()].filter(Boolean))];
  for (const external of ids) {
    const row = db.prepare(MAIL_BY_ID_SQL).get({ link: link.id, external });
    if (row && row.kind === 'email' && row.thread_key) return { ...row, reply: row.id };
  }
  const root = input.references[0] || input.in_reply_to;
  const row = root ? db.prepare(THREAD_ROW_SQL).get({ link: link.id, key: root }) : null;
  return row ? { ...row, reply: null } : null;
}
// цепочка годится, пока её сделка не в корзине (заявка «Входящих» удаляется вместе со своими письмами)
const liveThread = (db, thread) =>
  thread &&
  (thread.inbox_lead_id != null ||
    !!db.prepare('SELECT 1 FROM deals WHERE id=? AND deleted_at IS NULL').get(thread.deal_id))
    ? thread
    : null;

const RANK = { pending: 0, failed: 0, sent: 1 };

// запись письма подключения. Ответ — { id, deal_id, inbox_lead_id, created } или { ignored: причина }
export function saveMail(db, link, input) {
  const reason = ignoreReason(input);
  if (reason) return { ignored: reason };
  const live = collectComms();
  const saved = db.transaction(() => {
    const existing = db.prepare(MAIL_BY_ID_SQL).get({ link: link.id, external: input.external_id });
    if (existing) {
      if (existing.kind !== 'email') throw new CommsError(409, 'message_id уже занят событием другого вида');
      // своё письмо из CRM пришло копией из ящика: статус поднимается до «отправлено»
      if (
        existing.direction === 'outgoing' &&
        input.direction === 'outgoing' &&
        input.status &&
        (RANK[input.status] ?? 0) > (RANK[existing.status] ?? 0)
      ) {
        db.prepare('UPDATE deal_communications SET status=?,error_text=NULL WHERE id=?').run(input.status, existing.id);
        live.collect({
          what: 'status',
          communication_id: existing.id,
          deal_id: existing.deal_id,
          inbox_lead_id: existing.inbox_lead_id,
        });
      }
      return { id: existing.id, deal_id: existing.deal_id, inbox_lead_id: existing.inbox_lead_id, created: false };
    }
    const bridgeTarget = input.deal_id != null || input.contact_id != null;
    const thread = bridgeTarget ? null : liveThread(db, findThread(db, link, input));
    const known = knownAddress(db, input.others);
    let target;
    if (thread) {
      // ответ в цепочку сделки: та же сделка или заявка, контакт — по адресу, иначе контакт цепочки
      const contact = known ? keyHit(db, 'contact', known) : null;
      target = { dealId: thread.deal_id, inboxLeadId: thread.inbox_lead_id, contactId: contact ?? thread.contact_id };
    } else {
      if (!known && !bridgeTarget) {
        // незнакомый адрес: личный ящик не сохраняет, общий — заявка, если так настроено подключение
        if (link.mail_personal || !link.mail_inbox || input.direction === 'outgoing' || !input.others.length)
          return { ignored: 'unknown' };
      }
      target = resolveTarget(db, {
        link,
        peer: known || input.others[0] || '',
        channel: MAIL,
        dealId: input.deal_id,
        contactId: input.contact_id,
      });
    }
    const createdAt = input.created_at || sqlTime(new Date());
    const key = thread?.thread_key || input.references[0] || input.in_reply_to || input.external_id;
    const userId =
      findManager(db, input.manager) ??
      (input.direction === 'outgoing' && link.mail_personal ? findManager(db, link.mail_owner_id) : null);
    const meta = {
      from: input.from,
      to: input.to,
      cc: input.cc,
      message_id: input.external_id,
      in_reply_to: input.in_reply_to,
      references: input.references,
    };
    const id = Number(
      db.prepare(INSERT_SQL).run({
        deal_id: target.dealId,
        inbox_lead_id: target.inboxLeadId,
        user_id: userId,
        direction: input.direction,
        subject: input.subject,
        body: input.text,
        created_at: createdAt,
        integration_id: link.id,
        external_id: input.external_id,
        peer: known || input.others[0] || null,
        conv_key: mailConvKey(link),
        contact_id: target.contactId,
        status: input.status,
        thread_key: key,
        meta_json: JSON.stringify(meta),
        reply_to_id: thread?.reply ?? null,
        // новое — только входящее письмо
        seen_at: input.direction === 'incoming' ? null : createdAt,
        error_text: input.error_text,
      }).lastInsertRowid,
    );
    live.collect({ what: 'new', communication_id: id, deal_id: target.dealId, inbox_lead_id: target.inboxLeadId });
    return { id, deal_id: target.dealId, inbox_lead_id: target.inboxLeadId, created: true };
  })();
  live.publish();
  return saved;
}

// --- лента ---

// письма ленты получают размер цепочки и тему её первого письма в этой сделке: «ответ в переписке „…“, N писем».
// Цепочек на странице ленты единицы, каждая — один запрос по индексу idx_deal_communications_thread и одна строка
// по ключу
export function withMailThreads(db, rows) {
  const found = new Map();
  for (const row of rows) {
    if (row?.kind !== 'email' || !row.thread_key || row.integration_id == null) continue;
    const key = `${row.integration_id}\n${row.thread_key}\n${row.deal_id}`;
    if (!found.has(key)) {
      const count = db
        .prepare(THREAD_COUNT_SQL)
        .get({ link: row.integration_id, key: row.thread_key, deal: row.deal_id ?? null });
      const first =
        count.first && count.first !== row.id
          ? db.prepare('SELECT subject FROM deal_communications WHERE id=?').pluck().get(count.first)
          : row.subject;
      found.set(key, { count: count.count, subject: first ?? '', first: count.first });
    }
    const thread = found.get(key);
    row.thread_count = thread.count;
    row.thread_subject = thread.subject;
    // первое письмо цепочки: подпись «ответ в переписке» у него не нужна
    row.thread_first = thread.first === row.id;
  }
  return rows;
}
