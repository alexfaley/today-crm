// today CRM: действия из CRM для мостика подключения (описание — раздел
// «Действия из CRM (вебхуки)»):
// - POST /api/deals/:id/call — «Позвонить»: вебхук call.requested { request_id, manager, to, deal_id, contact_id }
//   мостику телефонии, ответ 202 { request_id }. В ленту ничего не пишется: звонок придёт от мостика (POST /api/v1/calls);
// - POST /api/deals/:id/messages — «Написать»: строка ленты со статусом pending (ответ 201 — она же, как в ленте сделки)
//   и вебхук message.send { id, channel, to, text, manager, deal_id, reply_to, attachments } мостику мессенджера; итог
//   мостик сообщает PATCH /api/v1/messages/:id (server/comms/api.js);
// - GET /api/public/comms-files/:id?m=&exp=&sig= — файл сообщения по короткой подписанной ссылке: мостик или сам сервис
//   мессенджера скачивает его без входа и без ключа. Не под /api/v1: там весь адрес без ключа отвечает 401
//   (server/integrations.js), а открытый маршрут ключ не принимает (open).
// Событие уходит только вебхуку своего подключения: чужие адреса, подписанные на то же событие, его не получают (два
// мостика телефонии позвонили бы дважды). Доставка — сразу после ответа браузеру (deliverNow, вне такта очереди);
// ответ её не ждёт, сбой уходит в обычные повторы очереди. Подключение — активное, нужного вида (у сообщения — с этим
// каналом), его вебхук включён и подписан на событие; иначе 409.
// Получатель — только из сделки: телефон контакта сделки, собеседник её переписки или собеседник контакта сделки
// в channel_peers; чужой номер — 400 (из сделки не пишут на произвольные номера). Набранный телефон контакта уходит
// в виде +цифры, как номер по умолчанию; контакт и номер вместе — номер этого контакта, иначе 400. Права: deals.edit,
// только из браузера (mayContactClient: ключ — 403), невидимая сделка и сделка в корзине — 404 (слой видимости
// /api/deals/:id в server/routes/deals.js), номер руками — mayAddressPeer. Файлы сообщения — обычные вложения сделки
// (загружены заранее POST /api/attachments/deal/:id), до 10, право mayAttachDealFiles (files.upload и see.files).
// Демо только читает: оба действия — 403 «В демо звонки и отправка выключены».
// Частота: звонков и сообщений у сотрудника вместе не больше SENDS_PER_MINUTE
// за минуту, сверх — 429 с Retry-After. Считаются принятые (202 и 201): ошибка проверки места не занимает. Новое
// сообщение — событие ждущим запросам (server/comms/live.js)
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { attachmentIdsFor, db, event, fail, int, linkedName, uploadDir, withAttachments } from '../core.js';
import { publicDemo } from '../env.js';
import { isWriting } from '../write-state.js';
import { phoneKeys } from '../duplicates.js';
import { need, open } from '../access/route-access.js';
import {
  COMMS_BROWSER_ONLY,
  MAY_USE_MESSENGER_SQL,
  mayAddressPeer,
  mayAttachDealFiles,
  mayContactClient,
  maySendMessage,
  mayUseMailbox,
  seeLead,
  seeChatRoom,
  seeEntity,
} from '../access/policy.js';
import { present } from '../access/present.js';
import { webhookWorkerOn } from '../integrations/admin-routes.js';
import { cleanText } from '../integrations/http.js';
import { deliverNow } from '../integrations/webhook-queue.js';
import { parseJsonList } from '../../src/json.js';
import { replySubject } from '../../src/mail-subject.js';
import { CommsError, linkChannels } from './api.js';
import { emailKeys, emailsOf } from '../duplicates.js';
import { addressList, idList, mailConvKey, MAX_MAIL_TEXT, MAX_SUBJECT, withMailThreads } from './mail.js';
import { disposition } from './recording.js';
import { peerPhones } from './resolve.js';
import { threadKey } from './thread-key.js';
import { conversationOf, markThreadSeen } from './threads.js';
import { channelsOf } from './links.js';
import { reserveMessages } from './limits.js';
import { collectComms } from './live.js';

export const DEMO_OFF = 'В демо звонки и отправка выключены';
export const MAX_TEXT = 4096;
// срок подписанной ссылки на файл: мостик успевает скачать сам или отдать ссылку сервису
export const FILE_LINK_SEC = 3600;
// срок запроса «Позвонить» (финальная проверка, I3): позже телефон клиента зазвонил бы, когда менеджер уже отошёл.
// Событие несёт requested_at и expires_at (ISO 8601, UTC); очередь вебхуков после срока его не отправляет и повторов
// не назначает, «Повторить» в настройках вебхуков его не возвращает (server/integrations/webhook-queue.js)
export const CALL_REQUEST_TTL_SEC = 60;
const CHANNEL = /^[a-z0-9_.-]{1,32}$/;
const DENIED = 'Нет прав на это действие';
const MAILBOX_UNAVAILABLE = 'Ящик недоступен';
const FILE_NOT_FOUND = 'Файл не найден';

// подключения вида с включённым вебхуком, подписанным на событие (подключений и вебхуков единицы)
export const LINKS_SQL = `SELECT l.id,l.channels_json,l.webhook_endpoint_id,${MAY_USE_MESSENGER_SQL} can_send FROM integration_links l
  JOIN webhook_endpoints w ON w.id=l.webhook_endpoint_id AND w.active=1
  WHERE l.kind=@kind AND l.active=1 AND EXISTS (SELECT 1 FROM json_each(w.events_json) WHERE value=@event)
  ORDER BY l.id`;
// живые контакты сделки, основной первым
export const DEAL_CONTACTS_SQL = `SELECT c.id,c.name,c.phone,c.work_phone,c.email,c.email2,c.email3 FROM deal_contacts dc
  JOIN contacts c ON c.id=dc.contact_id AND c.deleted_at IS NULL
  WHERE dc.deal_id=@deal
  ORDER BY (c.id=(SELECT contact_id FROM deals WHERE id=@deal)) DESC, dc.created_at, c.id`;
// собеседник, уже бывший в ленте сделки (звонил или писал), — по индексу ленты сделки
export const DEAL_PEER_SQL = `SELECT id,contact_id FROM deal_communications
  WHERE deal_id=@deal AND peer=@peer ORDER BY id DESC LIMIT 1`;
// собеседник мессенджера, известный за контактом этой сделки
export const DEAL_CHANNEL_PEER_SQL = `SELECT cp.contact_id FROM channel_peers cp
  JOIN deal_contacts dc ON dc.deal_id=@deal AND dc.contact_id=cp.contact_id
  WHERE cp.integration_id=@link AND cp.channel=@channel AND cp.peer=@peer`;
// собеседник контакта в канале подключения
export const CONTACT_PEER_SQL = `SELECT peer FROM channel_peers INDEXED BY idx_channel_peers_contact
  WHERE contact_id=@contact AND integration_id=@link AND channel=@channel ORDER BY peer LIMIT 1`;
// строка ленты — по первичному ключу: сообщение, на которое отвечают, и сообщение подписанной ссылки
export const COMMUNICATION_SQL = `SELECT id,deal_id,kind,direction,channel,peer,contact_id,external_id,attachments_json
  FROM deal_communications WHERE id=@id`;
// новая строка в том виде, что лента карточки сделки (server/routes/deals.js)
const FEED_ROW_SQL = `SELECT c.*,u.name author,l.name link_name FROM deal_communications c LEFT JOIN users u ON u.id=c.user_id
  LEFT JOIN integration_links l ON l.id=c.integration_id WHERE c.id=?`;
const FILES_SQL =
  'SELECT id,filename,mime_type,byte_size FROM attachments WHERE id IN (SELECT value FROM json_each(?))';
const INSERT_SQL = `INSERT INTO deal_communications
  (deal_id,inbox_lead_id,chat_id,user_id,kind,direction,body,created_at,source,integration_id,channel,peer,conv_key,contact_id,status,
   reply_to_id,attachments_json,seen_at)
  VALUES (@deal,@lead,@chat,@user,'message','outgoing',@body,@created_at,'integration',@link,@channel,@peer,@conv_key,@contact,
   'pending',@reply,@files,@created_at)`;
// триггер базы раскладывает событие по всем подписанным адресам: оставляем только вебхук подключения. Доставки
// события — по уникальному (endpoint_id, event_id), адресов не больше 20
export const OTHER_DELIVERIES_SQL = `DELETE FROM webhook_deliveries WHERE id IN (SELECT d.id FROM webhook_endpoints w
  CROSS JOIN webhook_deliveries d ON d.endpoint_id=w.id AND d.event_id=@event WHERE w.id<>@endpoint)`;

const bad = message => {
  throw new CommsError(400, message);
};
const bodyOf = req => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const sqlTime = date => date.toISOString().slice(0, 19).replace('T', ' ');
const optionalId = (value, message) => {
  if (value == null) return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1 || (typeof value !== 'number' && !/^\d+$/.test(String(value)))) bad(message);
  return id;
};

// --- частота отправки ---

export const SENDS_PER_MINUTE = 30;
const SEND_WINDOW_MS = 60_000;
// сотрудник → время принятых звонков и сообщений за последнюю минуту (не больше SENDS_PER_MINUTE на сотрудника)
const sends = new Map();
const recentSends = (userId, now) => {
  const list = (sends.get(userId) ?? []).filter(at => now - at < SEND_WINDOW_MS);
  if (list.length) sends.set(userId, list);
  else sends.delete(userId);
  return list;
};
// место под отправку: null — можно, иначе секунды до освобождения места
function sendWait(userId) {
  const now = Date.now();
  const list = recentSends(userId, now);
  return list.length < SENDS_PER_MINUTE ? null : Math.max(1, Math.ceil((list[0] + SEND_WINDOW_MS - now) / 1000));
}
const countSend = userId => {
  const now = Date.now();
  sends.set(userId, [...recentSends(userId, now), now]);
};
function tooManySends(res, seconds) {
  res.set('Retry-After', String(seconds));
  return fail(res, 429, `Слишком много звонков и сообщений подряд. Повторите через ${seconds} с`);
}

// --- подключение и получатель ---

// подключение вида kind с вебхуком на event; у сообщения — с каналом channel
function activeLink(kind, event, channel = null, user = null) {
  const links = db.prepare(LINKS_SQL).all({ kind, event, user });
  if (!channel) return links[0] ?? null;
  const matching = links.filter(link => linkChannels(link).includes(channel));
  return matching.find(link => link.can_send) ?? matching[0] ?? null;
}

function checkSender(link, channel) {
  if (!link.can_send) throw new CommsError(403, 'Вам не разрешено писать с этого аккаунта');
  if (channelsOf(link).find(item => item.code === channel)?.status === 'reauth')
    throw new CommsError(409, 'Нужен повторный вход. Попросите владельца подключить аккаунт заново на /telegram/.');
}

// телефоны контакта ключами phoneKeys (как у защиты от дублей): основной, потом рабочий
const contactPhones = contact => [...phoneKeys(contact.phone), ...phoneKeys(contact.work_phone)];

// получатель действия: { to, contactId }. Звонок (channel null) по умолчанию — основной контакт сделки или первый
// с телефоном; сообщение — номер руками (to), контакт сделки (contactId) или собеседник сообщения, на которое отвечают
function recipient(req, dealId, { link, channel, to, contactId, reply }) {
  // контакты сделки, которые видны сотруднику
  const contacts = db
    .prepare(DEAL_CONTACTS_SQL)
    .all({ deal: dealId })
    .filter(contact => seeEntity(req, 'contact', contact.id));
  const visibleId = id => (id && contacts.some(contact => contact.id === id) ? id : null);
  const chosen = contactId == null ? null : contacts.find(contact => contact.id === contactId);
  if (contactId != null && !chosen) bad('Контакт не найден в сделке');

  if (to != null && to !== '') {
    // номер руками — только тому, кто видит контактные данные: иначе по ответам узнавался бы скрытый номер
    if (!mayAddressPeer(req)) throw new CommsError(403, DENIED);
    const peer = cleanText(to, 255);
    if (!peer || typeof to !== 'string' || to.trim().length > 255) bad('Проверьте получателя');
    // контакт и номер вместе — номер должен быть этого контакта
    const candidates = chosen ? [chosen] : contacts;
    const mismatch = chosen ? 'Номер не этого контакта' : 'Получатель не из этой сделки';
    // телефон контакта сделки — тем же видом +цифры, что номер по умолчанию
    const phones = peerPhones(channel, peer);
    const phoneOf = contact => contactPhones(contact).find(key => phones.includes(key));
    const byPhone = candidates.find(phoneOf);
    if (byPhone) return { to: '+' + phoneOf(byPhone), contactId: byPhone.id };
    // собеседник мессенджера, известный за контактом сделки
    const byChannel = channel
      ? db
          .prepare(DEAL_CHANNEL_PEER_SQL)
          .pluck()
          .all({ deal: dealId, link: link.id, channel, peer })
          .map(visibleId)
          .find(id => id && (!chosen || id === chosen.id))
      : null;
    if (byChannel) return { to: peer, contactId: byChannel };
    // собеседник, уже бывший в ленте сделки
    const seen = db.prepare(DEAL_PEER_SQL).get({ deal: dealId, peer });
    if (!seen || (chosen && seen.contact_id !== chosen.id)) bad(mismatch);
    return { to: peer, contactId: chosen?.id ?? visibleId(seen.contact_id) };
  }

  if (reply?.peer && !chosen) return { to: reply.peer, contactId: visibleId(reply.contact_id) };

  if (!channel) {
    const contact = chosen ?? contacts.find(item => contactPhones(item).length);
    const phone = contact && contactPhones(contact)[0];
    if (!phone) bad(chosen ? 'У контакта нет телефона' : 'У контактов сделки нет телефона');
    return { to: '+' + phone, contactId: contact.id };
  }
  if (!chosen) bad('Укажите получателя: контакт сделки или номер');
  const known = db.prepare(CONTACT_PEER_SQL).pluck().get({ contact: chosen.id, link: link.id, channel });
  const phone = contactPhones(chosen)[0];
  // Нельзя подставлять группу вместо личного адресата по умолчанию.
  if (/^tg@\d+\.[gs]\d+$/.test(known)) bad('Для ответа в группу откройте её диалог.');
  if (!known && !phone) bad('У контакта нет номера в этом канале');
  return { to: known || '+' + phone, contactId: chosen.id };
}

// --- событие для мостика ---

const manager = user => ({ id: user.id, email: user.email, name: user.name });

// событие только вебхуку подключения; в транзакции вызывающего. Ответ — номер события
function enqueue(type, payload, endpointId) {
  const event = Number(
    db.prepare('INSERT INTO webhook_events (event_type,payload_json) VALUES (?,?)').run(type, JSON.stringify(payload))
      .lastInsertRowid,
  );
  db.prepare(OTHER_DELIVERIES_SQL).run({ event, endpoint: endpointId });
  return event;
}

// доставка сразу после ответа браузеру; в тестах — только с включённым обработчиком очереди (webhookWorkerOn). Пока
// поток загрузки держит базу, доставит обычный такт очереди
function deliverSoon(eventId) {
  if (!webhookWorkerOn()) return;
  setImmediate(() => {
    if (isWriting()) return;
    deliverNow(db, eventId).catch(error => console.error('Webhook delivery:', error));
  });
}

// --- подписанная ссылка на файл ---

// свой секрет подписи ссылок в app_settings (как form_secret у форм заявок), создаётся при первой ссылке
function fileSecret() {
  const read = () => db.prepare("SELECT value FROM app_settings WHERE key='comms_file_secret'").pluck().get();
  let secret = read();
  if (!secret) {
    db.prepare("INSERT OR IGNORE INTO app_settings (key,value) VALUES ('comms_file_secret',?)").run(
      randomBytes(32).toString('hex'),
    );
    secret = read();
  }
  return secret;
}
// подпись «сообщение.файл.срок»: ссылка годна только для этого файла этого сообщения и до срока
const signFile = (message, file, exp) =>
  createHmac('sha256', fileSecret()).update(`${message}.${file}.${exp}`).digest('hex');

// начало адреса CRM: «Публичный адрес CRM» из настроек, иначе адрес, по которому пришёл запрос
// начало адреса берётся из Host запроса только на крайний случай (за прокси он может быть внутренним), поэтому об
// отсутствии настройки пишем в журнал — один раз за запуск
let warnedNoPublicUrl = false;
function publicOrigin(req) {
  const configured = db.prepare("SELECT value FROM app_settings WHERE key='public_url'").pluck().get();
  if (configured) return configured;
  if (!warnedNoPublicUrl) {
    warnedNoPublicUrl = true;
    console.warn('Ссылки на файлы сообщений: «Публичный адрес CRM» не задан, берётся адрес запроса');
  }
  return `${req.protocol}://${req.get('host')}`;
}

function fileLink(req, messageId, fileId) {
  const exp = Math.floor(Date.now() / 1000) + FILE_LINK_SEC;
  const sig = signFile(messageId, fileId, exp);
  return `${publicOrigin(req)}/api/public/comms-files/${fileId}?m=${messageId}&exp=${exp}&sig=${sig}`;
}

const NUMBER = /^[1-9]\d{0,15}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;
// файл по ссылке: подпись верна, срок не вышел и не дальше FILE_LINK_SEC, файл — среди файлов исходящего сообщения
// и вложение его сделки. Иначе null — ответ 404, одинаковый для любой причины
function signedFile(rawId, query) {
  const { m, exp, sig } = query;
  if (![rawId, m, exp].every(value => typeof value === 'string' && NUMBER.test(value))) return null;
  if (typeof sig !== 'string' || !SIGNATURE.test(sig)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (Number(exp) < now || Number(exp) > now + FILE_LINK_SEC) return null;
  if (!timingSafeEqual(Buffer.from(signFile(m, rawId, exp), 'hex'), Buffer.from(sig, 'hex'))) return null;
  const fileId = Number(rawId);
  const message = db.prepare(COMMUNICATION_SQL).get({ id: Number(m) });
  if (
    !message?.deal_id ||
    (message.kind !== 'message' && message.kind !== 'email') ||
    message.direction !== 'outgoing' ||
    !parseJsonList(message.attachments_json).includes(fileId)
  )
    return null;
  return (
    db
      .prepare(
        "SELECT filename,mime_type,stored_name FROM attachments WHERE id=? AND entity_type='deal' AND entity_id=?",
      )
      .get(fileId, message.deal_id) ?? null
  );
}

// событие message.send мостику подключения: файлы сделки — свежими подписанными ссылками. Один путь у «Написать»
// и у «Повторить»: мостик получает одинаковое событие с тем же номером сообщения. В транзакции вызывающего;
// ответ — номер события. Файл, удалённый из сделки после отправки, в повтор не попадает
function enqueueMessage(req, link, { id, channel, to, text, dealId, reply, files }) {
  const stored = new Map(
    db
      .prepare(FILES_SQL)
      .all(JSON.stringify(files))
      .map(file => [file.id, file]),
  );
  const attachments = files
    .filter(fileId => stored.has(fileId))
    .map(fileId => {
      const file = stored.get(fileId);
      return { name: file.filename, mime: file.mime_type, size: file.byte_size, url: fileLink(req, id, fileId) };
    });
  return enqueue(
    'message.send',
    { id, channel, to, text, manager: manager(req.user), deal_id: dealId, reply_to: reply, attachments },
    link.webhook_endpoint_id,
  );
}

// строка ленты в том виде, что лента карточки сделки
const feedRow = (req, id) => {
  const [row] = withMailThreads(db, withAttachments([db.prepare(FEED_ROW_SQL).get(id)]));
  return present(req, 'communication', row);
};

// исходящее сообщение подключения для «Повторить» — по первичному ключу
export const FAILED_MESSAGE_SQL = `SELECT id,deal_id,kind,direction,source,status,channel,peer,body,integration_id,
  reply_to_id,attachments_json,subject,meta_json FROM deal_communications WHERE id=@id`;
// повтор уходит только своим подключением сообщения, если оно всё ещё может отправить в этот канал: другое
// подключение — другой номер или аккаунт отправителя, клиент получил бы повтор не от того, кому писал
const retryLink = (row, user) =>
  row.integration_id == null
    ? null
    : (db
        .prepare(LINKS_SQL)
        .all({ kind: 'messaging', event: 'message.send', user })
        .find(link => link.id === row.integration_id && linkChannels(link).includes(row.channel)) ?? null);

// разговор сделки по ключу thread (server/comms/threads.js); запрос строк разговора — здесь же для сторожа планов
export { CONVERSATION_ROWS_SQL } from './threads.js';
// привязка руками важнее запомненной: человек поправил, за кем собеседник (INSERT OR IGNORE у принятия заявки)
export const LINK_PEER_SQL = `INSERT INTO channel_peers (integration_id,channel,peer,contact_id)
  VALUES (@link,@channel,@peer,@contact)
  ON CONFLICT(integration_id,channel,peer) DO UPDATE SET contact_id=excluded.contact_id`;
// строки одного разговора сделки получают контакт: по индексу разговора (deal_id, conv_key, id)
export const LINK_ROWS_SQL = `UPDATE deal_communications SET contact_id=@contact
  WHERE deal_id=@deal AND conv_key=@key AND integration_id IS NOT NULL`;

// --- письмо ---

// ящики почты: активное подключение вида mail с вебхуком message.send (подключений единицы)
export const MAIL_LINKS_SQL = `SELECT l.id,l.name,l.mailbox,l.mail_personal,l.mail_owner_id,l.webhook_endpoint_id
  FROM integration_links l JOIN webhook_endpoints w ON w.id=l.webhook_endpoint_id AND w.active=1
  WHERE l.kind='mail' AND l.active=1 AND l.mailbox IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(w.events_json) WHERE value='message.send')
  ORDER BY l.id`;
// письмо, на которое отвечают, — по первичному ключу
export const MAIL_REPLY_SQL = `SELECT id,deal_id,kind,direction,subject,thread_key,meta_json,integration_id,contact_id
  FROM deal_communications WHERE id=@id`;
// письма той же переписки в этой сделке — по индексу цепочки idx_deal_communications_thread; писем в цепочке единицы
export const THREAD_PEOPLE_SQL = `SELECT meta_json FROM deal_communications
  WHERE integration_id=@link AND thread_key=@key AND deal_id=@deal AND kind='email'`;
const DEAL_COMPANY_SQL = `SELECT c.id,c.email,c.email2,c.email3 FROM deals d JOIN companies c ON c.id=d.company_id
  AND c.deleted_at IS NULL WHERE d.id=@deal`;
const MAIL_INSERT_SQL = `INSERT INTO deal_communications
  (deal_id,user_id,kind,direction,subject,body,created_at,source,integration_id,external_id,channel,peer,conv_key,
   contact_id,status,thread_key,meta_json,reply_to_id,attachments_json,seen_at)
  VALUES (@deal,@user,'email','outgoing',@subject,@body,@created_at,'integration',@link,@external,'email',@peer,
   @conv_key,@contact,'pending',@thread_key,@meta_json,@reply,@files,@created_at)`;
const MAX_RECIPIENTS = 50;

// ящики, с которых сотрудник может отправить письмо: общие и свой личный (mayUseMailbox)
const mailLinks = req =>
  db
    .prepare(MAIL_LINKS_SQL)
    .all()
    .filter(link => mayUseMailbox(req.user.id, link));
const parseMeta = json => {
  try {
    const meta = JSON.parse(json || 'null');
    return meta && typeof meta === 'object' ? meta : {};
  } catch {
    return {};
  }
};
const addressesOf = list => (Array.isArray(list) ? list : []).map(item => String(item?.address || '')).filter(Boolean);

// почты, на которые из этой сделки можно писать руками: контакты сделки (видимые сотруднику) и её компания. Адреса,
// которые только пришли в письмах (копию выбирал отправитель), сюда не входят: им — «Ответить» и «Ответить всем».
// Адрес → контакт (у контакта), иначе null
function dealAddresses(req, dealId) {
  const out = new Map();
  for (const contact of db.prepare(DEAL_CONTACTS_SQL).all({ deal: dealId }))
    if (seeEntity(req, 'contact', contact.id))
      for (const address of emailKeys(emailsOf(contact))) if (!out.has(address)) out.set(address, contact.id);
  const company = db.prepare(DEAL_COMPANY_SQL).get({ deal: dealId });
  if (company && seeEntity(req, 'company', company.id))
    for (const address of emailKeys(emailsOf(company))) if (!out.has(address)) out.set(address, null);
  return out;
}

// адреса, которые уже участвуют в переписке письма, на которое отвечают: from, to и cc писем того же разговора
// этой сделки («Ответить всем» с правкой «Копии» давал 400 на адрес из той же цепочки). Письмо
// без номера цепочки — только его собственные адреса
function threadAddresses(reply, dealId) {
  const metas =
    reply.thread_key && reply.integration_id != null
      ? db.prepare(THREAD_PEOPLE_SQL).pluck().all({ link: reply.integration_id, key: reply.thread_key, deal: dealId })
      : [reply.meta_json];
  const out = new Set();
  for (const json of metas) {
    const meta = parseMeta(json);
    for (const person of [
      meta.from,
      ...(Array.isArray(meta.to) ? meta.to : []),
      ...(Array.isArray(meta.cc) ? meta.cc : []),
    ])
      if (person?.address) out.add(String(person.address).toLowerCase());
  }
  return out;
}

// событие message.send письма мостику его ящика; в транзакции вызывающего. Номера писем — без угловых скобок
function enqueueMail(req, link, { id, subject, text, meta, dealId, files }) {
  const stored = new Map(
    db
      .prepare(FILES_SQL)
      .all(JSON.stringify(files))
      .map(file => [file.id, file]),
  );
  const attachments = files
    .filter(fileId => stored.has(fileId))
    .map(fileId => {
      const file = stored.get(fileId);
      return { name: file.filename, mime: file.mime_type, size: file.byte_size, url: fileLink(req, id, fileId) };
    });
  return enqueue(
    'message.send',
    {
      id,
      channel: 'email',
      from: meta.from?.address || link.mailbox,
      from_name: meta.from?.name || '',
      to: addressesOf(meta.to),
      cc: addressesOf(meta.cc),
      subject,
      text,
      message_id: meta.message_id,
      in_reply_to: meta.in_reply_to ?? null,
      references: Array.isArray(meta.references) ? meta.references : [],
      manager: manager(req.user),
      deal_id: dealId,
      attachments,
    },
    link.webhook_endpoint_id,
  );
}

// письмо из CRM: «Ответить», «Ответить всем» (reply_to_id, reply_all), новое письмо контакту сделки (contact_id) или
// адресам руками (to, cc — только с контактными данными и только адреса этой сделки). Ящик — ящик письма, на которое
// отвечают, иначе выбранный (link_id), иначе первый доступный. Строка ленты — pending, мостику — message.send
function sendMail(req, res, dealId, body) {
  const replyId = optionalId(body.reply_to_id, 'Письмо для ответа не найдено');
  const reply = replyId ? db.prepare(MAIL_REPLY_SQL).get({ id: replyId }) : null;
  if (replyId && (reply?.deal_id !== dealId || reply.kind !== 'email')) bad('Письмо для ответа не найдено');
  const links = mailLinks(req);
  if (!links.length) return fail(res, 409, 'Почта не подключена');
  const wanted = optionalId(body.link_id, MAILBOX_UNAVAILABLE);
  // ответ уходит с ящика письма; писать с него нельзя (чужой личный ящик) — 409, без запасного ящика: иначе клиент
  // получил бы ответ с другого адреса, чем писал (финальная проверка)
  const replyBox = wanted == null && reply?.integration_id != null;
  const link =
    wanted != null
      ? links.find(item => item.id === wanted)
      : replyBox
        ? links.find(item => item.id === reply.integration_id)
        : links[0];
  if (!link && replyBox) return fail(res, 409, MAILBOX_UNAVAILABLE);
  if (!link) bad(MAILBOX_UNAVAILABLE);
  const own = String(link.mailbox).toLowerCase();

  if (body.text != null && typeof body.text !== 'string') bad('text — строка');
  const text = (body.text ?? '').replace(/\r\n?/g, '\n').trim();
  if (text.length > MAX_MAIL_TEXT) bad(`Письмо длиннее ${MAX_MAIL_TEXT} знаков`);
  const files = attachmentIdsFor(body.attachment_ids, dealId);
  if (!files) bad('Проверьте файлы письма: до 10 файлов этой сделки');
  if (files.length && !mayAttachDealFiles(req)) throw new CommsError(403, DENIED);
  if (!text && !files.length) bad('Пустое письмо');
  if (body.subject != null && typeof body.subject !== 'string') bad('subject — строка');

  const replyMeta = reply ? parseMeta(reply.meta_json) : {};
  let to = [];
  let cc = [];
  let contactId = null;
  const allowed = dealAddresses(req, dealId);
  if (body.to != null || body.cc != null) {
    // адреса руками — только тому, кто видит контактные данные, и только адреса этой сделки; в ответе — ещё и адреса,
    // которые уже есть в этой переписке
    if (!mayAddressPeer(req)) throw new CommsError(403, DENIED);
    to = addressList(body.to, 'Кому', MAX_RECIPIENTS);
    cc = addressList(body.cc, 'Копия', MAX_RECIPIENTS);
    const thread = reply ? threadAddresses(reply, dealId) : new Set();
    const stranger = [...to, ...cc].find(
      item => !allowed.has(item.address) && !thread.has(item.address) && item.address !== own,
    );
    if (stranger)
      bad(
        reply
          ? `Адрес ${stranger.address} не из этой сделки и не из этой переписки: добавьте его контакту или компании`
          : `Адрес ${stranger.address} не из этой сделки: добавьте его контакту или компании`,
      );
  } else if (reply) {
    const from = replyMeta.from?.address ? [replyMeta.from] : [];
    to = reply.direction === 'incoming' ? from : Array.isArray(replyMeta.to) ? replyMeta.to : [];
    if (body.reply_all === true) {
      const rest =
        reply.direction === 'incoming' ? [...(replyMeta.to || []), ...(replyMeta.cc || [])] : replyMeta.cc || [];
      cc = rest.filter(
        item => item?.address && item.address !== own && !to.some(other => other.address === item.address),
      );
    }
    contactId = reply.contact_id;
  } else {
    const chosen = optionalId(body.contact_id, 'Контакт не найден в сделке');
    if (chosen == null) bad('Укажите получателя');
    const contact = db
      .prepare(DEAL_CONTACTS_SQL)
      .all({ deal: dealId })
      .find(item => item.id === chosen && seeEntity(req, 'contact', item.id));
    if (!contact) bad('Контакт не найден в сделке');
    const [address] = emailKeys(emailsOf(contact));
    if (!address) bad('У контакта нет почты');
    to = [{ name: contact.name || '', address }];
    contactId = contact.id;
  }
  const clean = list =>
    list
      .map(item => ({ name: String(item.name || '').slice(0, 200), address: String(item.address).toLowerCase() }))
      .filter(item => item.address && item.address !== own);
  to = clean(to);
  cc = clean(cc).filter(item => !to.some(other => other.address === item.address));
  if (!to.length) bad('Укажите получателя');
  if (to.length + cc.length > MAX_RECIPIENTS) bad(`Не больше ${MAX_RECIPIENTS} получателей`);
  contactId ??= to.map(item => allowed.get(item.address)).find(Boolean) ?? null;

  const typedSubject = typeof body.subject === 'string' ? body.subject.replace(/\s+/g, ' ').trim() : null;
  const subject = (typedSubject ?? (reply ? replySubject(reply.subject) : '')).slice(0, MAX_SUBJECT);
  const messageId = `${randomUUID()}@${own.split('@')[1]}`;
  const meta = {
    from: { name: req.user.name || '', address: own },
    to,
    cc,
    message_id: messageId,
    in_reply_to: reply ? replyMeta.message_id || null : null,
    references: reply ? idList([...(replyMeta.references || []), replyMeta.message_id].filter(Boolean)) : [],
  };
  const convKey = mailConvKey(link);
  const live = collectComms();
  const { id, eventId } = db.transaction(() => {
    const createdAt = sqlTime(new Date());
    const id = Number(
      db.prepare(MAIL_INSERT_SQL).run({
        deal: dealId,
        user: req.user.id,
        subject,
        body: text,
        created_at: createdAt,
        link: link.id,
        external: messageId,
        peer: to[0].address,
        conv_key: convKey,
        contact: contactId,
        thread_key: reply?.thread_key || messageId,
        meta_json: JSON.stringify(meta),
        reply: reply?.id ?? null,
        files: JSON.stringify(files),
      }).lastInsertRowid,
    );
    const eventId = enqueueMail(req, link, { id, subject, text, meta, dealId, files });
    live.collect({ what: 'new', communication_id: id, deal_id: dealId });
    // ответ гасит новые письма ящика у всех: клиенту ответили
    const seen = markThreadSeen(dealId, convKey);
    if (seen.count) live.collect({ what: 'seen', communication_id: seen.id, deal_id: dealId });
    return { id, eventId };
  })();
  live.publish();
  countSend(req.user.id);
  res.status(201).json(feedRow(req, id));
  deliverSoon(eventId);
}

// --- маршруты ---

// ошибка проверки (status у ошибки) — ответ браузеру; остальное — общему обработчику ошибок
const answer = (res, run) => {
  try {
    return run();
  } catch (error) {
    if (error instanceof CommsError) return fail(res, error.status, error.message);
    throw error;
  }
};

export default function registerCommsActionRoutes(app) {
  app.post('/api/deals/:id/call', need('deals.edit'), (req, res) =>
    answer(res, () => {
      // первым делом: по ключу (личному, MCP) клиенту не звонят и не пишут — ничего не пишется и не уходит
      if (!mayContactClient(req)) return fail(res, 403, COMMS_BROWSER_ONLY);
      if (publicDemo()) return fail(res, 403, DEMO_OFF);
      const wait = sendWait(req.user.id);
      if (wait) return tooManySends(res, wait);
      const dealId = int(req.params.id);
      const link = activeLink('telephony', 'call.requested');
      if (!link) return fail(res, 409, 'Телефония не подключена');
      const body = bodyOf(req);
      const target = recipient(req, dealId, {
        link,
        channel: null,
        to: body.to,
        contactId: optionalId(body.contact_id, 'Контакт не найден в сделке'),
      });
      const requestId = randomUUID();
      const requestedAt = Date.now();
      const eventId = db.transaction(() =>
        enqueue(
          'call.requested',
          {
            request_id: requestId,
            manager: manager(req.user),
            to: target.to,
            deal_id: dealId,
            contact_id: target.contactId,
            requested_at: new Date(requestedAt).toISOString(),
            expires_at: new Date(requestedAt + CALL_REQUEST_TTL_SEC * 1000).toISOString(),
          },
          link.webhook_endpoint_id,
        ),
      )();
      countSend(req.user.id);
      res.status(202).json({ request_id: requestId });
      deliverSoon(eventId);
    }),
  );

  // Ответ без сделки. Адрес и подключение берём из показанного сообщения, даже если у сотрудника скрыт номер.
  app.post('/api/chats/:thread/messages', need('section.inbox', 'deals.edit'), (req, res) =>
    answer(res, () => {
      if (!mayContactClient(req)) return fail(res, 403, COMMS_BROWSER_ONLY);
      if (!maySendMessage(req)) return fail(res, 403, DENIED);
      if (publicDemo()) return fail(res, 403, DEMO_OFF);
      const wait = sendWait(req.user.id);
      if (wait) return tooManySends(res, wait);
      const body = bodyOf(req);
      if (Object.keys(body).some(k => !['text', 'message_id', 'chat_id', 'lead_id'].includes(k)))
        bad('Получателя определяет диалог');
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > MAX_TEXT) bad('Введите сообщение до 4096 знаков');
      const chat = optionalId(body.chat_id, 'Неверный диалог'),
        lead = optionalId(body.lead_id, 'Неверная заявка');
      if (!!chat === !!lead) bad('Укажите один диалог');
      if (chat ? !seeChatRoom(req, chat) : !seeLead(req, { id: lead })) return fail(res, 404, 'Диалог не найден');
      const row = db
        .prepare(
          `SELECT c.* FROM deal_communications c WHERE c.id=? AND c.conv_key=? AND c.kind='message'
      AND c.source='integration' AND c.peer<>'' AND c.deal_id IS NULL AND c.chat_id IS ? AND c.inbox_lead_id IS ?
      AND (c.chat_id IS NOT NULL OR EXISTS (SELECT 1 FROM inbox_leads WHERE id=c.inbox_lead_id AND status='pending'))`,
        )
        .get(optionalId(body.message_id, 'Проверьте сообщение'), req.params.thread, chat, lead);
      if (!row) return fail(res, 404, 'Диалог не найден');
      const link = retryLink(row, req.user.id);
      if (!link) return fail(res, 409, 'Этот мессенджер не подключён');
      checkSender(link, row.channel);
      const { id, eventId } = db.transaction(() => {
        reserveMessages(db, link.id, 1);
        const id = Number(
          db.prepare(INSERT_SQL).run({
            chat,
            lead,
            deal: null,
            user: req.user.id,
            body: text,
            created_at: sqlTime(new Date()),
            link: link.id,
            channel: row.channel,
            peer: row.peer,
            conv_key: row.conv_key,
            contact: row.contact_id,
            reply: null,
            files: '[]',
          }).lastInsertRowid,
        );
        const eventId = enqueueMessage(req, link, {
          id,
          channel: row.channel,
          to: row.peer,
          text,
          dealId: null,
          reply: null,
          files: [],
        });
        return { id, eventId };
      })();
      const live = collectComms();
      live.collect({ what: 'new', communication_id: id, inbox_lead_id: lead, chat_id: chat });
      live.publish();
      countSend(req.user.id);
      res.status(201).json(feedRow(req, id));
      deliverSoon(eventId);
    }),
  );
  app.post('/api/deals/:id/messages', need('deals.edit'), (req, res) =>
    answer(res, () => {
      // первым делом: по ключу (личному, MCP) клиенту не звонят и не пишут — ничего не пишется и не уходит
      if (!mayContactClient(req)) return fail(res, 403, COMMS_BROWSER_ONLY);
      if (!maySendMessage(req)) return fail(res, 403, DENIED);
      if (publicDemo()) return fail(res, 403, DEMO_OFF);
      const wait = sendWait(req.user.id);
      if (wait) return tooManySends(res, wait);
      const dealId = int(req.params.id);
      const body = bodyOf(req);
      const channel = typeof body.channel === 'string' ? body.channel.trim() : '';
      if (!CHANNEL.test(channel)) bad('Укажите канал');
      if (channel === 'email') return sendMail(req, res, dealId, body);
      const link = activeLink('messaging', 'message.send', channel, req.user.id);
      if (!link) return fail(res, 409, 'Этот мессенджер не подключён');
      checkSender(link, channel);

      if (body.text != null && typeof body.text !== 'string') bad('text — строка');
      const text = (body.text ?? '').trim();
      if (text.length > MAX_TEXT) bad(`Сообщение длиннее ${MAX_TEXT} знаков`);
      const files = attachmentIdsFor(body.attachment_ids, dealId);
      if (!files) bad('Проверьте файлы сообщения: до 10 файлов этой сделки');
      if (!text && !files.length) bad('Пустое сообщение');
      if (files.length && !mayAttachDealFiles(req)) throw new CommsError(403, DENIED);

      const replyId = optionalId(body.reply_to_id, 'Сообщение для ответа не найдено');
      const reply = replyId ? db.prepare(COMMUNICATION_SQL).get({ id: replyId }) : null;
      if (replyId && (reply?.deal_id !== dealId || reply.kind !== 'message' || (reply.channel ?? channel) !== channel))
        bad('Сообщение для ответа не найдено');
      const target = recipient(req, dealId, {
        link,
        channel,
        to: body.to,
        contactId: optionalId(body.contact_id, 'Контакт не найден в сделке'),
        reply,
      });

      const live = collectComms();
      const { id, eventId } = db.transaction(() => {
        const now = new Date();
        reserveMessages(db, link.id, 1, now);
        const createdAt = sqlTime(now);
        const convKey = threadKey(link.id, channel, target.to);
        const id = Number(
          db.prepare(INSERT_SQL).run({
            deal: dealId,
            lead: null,
            chat: null,
            user: req.user.id,
            body: text,
            created_at: createdAt,
            link: link.id,
            channel,
            peer: target.to,
            conv_key: convKey,
            contact: target.contactId,
            reply: replyId,
            files: JSON.stringify(files),
          }).lastInsertRowid,
        );
        const eventId = enqueueMessage(req, link, {
          id,
          channel,
          to: target.to,
          text,
          dealId,
          reply: reply?.external_id ?? null,
          files,
        });
        live.collect({ what: 'new', communication_id: id, deal_id: dealId });
        // ответ из CRM гасит новые своего разговора у всех (описание, «Новые и прочитанные»): клиенту
        // ответили — ждать ответа больше нечего
        const seen = markThreadSeen(dealId, convKey);
        if (seen.count) live.collect({ what: 'seen', communication_id: seen.id, deal_id: dealId });
        return { id, eventId };
      })();
      live.publish();
      countSend(req.user.id);
      res.status(201).json(feedRow(req, id));
      deliverSoon(eventId);
    }),
  );

  // «Повторить» у неотправленного сообщения (пузырь с ошибкой): статус снова pending,
  // ошибка стирается, мостик получает то же событие message.send, что при отправке, со свежими ссылками на файлы.
  // Права и проверки — как у «Написать»: deals.edit, только из браузера, не в демо, предел частоты
  app.post('/api/deals/:id/communications/:cid/retry', need('deals.edit'), (req, res) =>
    answer(res, () => {
      if (!mayContactClient(req)) return fail(res, 403, COMMS_BROWSER_ONLY);
      if (!maySendMessage(req)) return fail(res, 403, DENIED);
      if (publicDemo()) return fail(res, 403, DEMO_OFF);
      const wait = sendWait(req.user.id);
      if (wait) return tooManySends(res, wait);
      const dealId = int(req.params.id);
      const row = db.prepare(FAILED_MESSAGE_SQL).get({ id: int(req.params.cid) });
      if (
        !row ||
        row.deal_id !== dealId ||
        (row.kind !== 'message' && row.kind !== 'email') ||
        row.direction !== 'outgoing' ||
        row.source !== 'integration' ||
        !row.channel
      )
        return fail(res, 404, 'Сообщение не найдено');
      if (row.status !== 'failed') return fail(res, 409, 'Повторить можно только неотправленное сообщение');
      const link =
        row.kind === 'email'
          ? mailLinks(req).find(item => item.id === row.integration_id)
          : retryLink(row, req.user.id);
      if (!link)
        return fail(res, 409, row.kind === 'email' ? 'Этот ящик не подключён' : 'Этот мессенджер не подключён');
      if (row.kind === 'message') checkSender(link, row.channel);
      if (parseJsonList(row.attachments_json).length && !mayAttachDealFiles(req)) throw new CommsError(403, DENIED);
      const reply = row.reply_to_id ? db.prepare(COMMUNICATION_SQL).get({ id: row.reply_to_id }) : null;
      const live = collectComms();
      const eventId = db.transaction(() => {
        const changed = db
          .prepare("UPDATE deal_communications SET status='pending',error_text=NULL WHERE id=? AND status='failed'")
          .run(row.id).changes;
        if (!changed) return null;
        if (row.kind === 'message') reserveMessages(db, link.id, 1);
        const files = parseJsonList(row.attachments_json).map(Number);
        const id =
          row.kind === 'email'
            ? enqueueMail(req, link, {
                id: row.id,
                subject: row.subject,
                text: row.body,
                meta: parseMeta(row.meta_json),
                dealId,
                files,
              })
            : enqueueMessage(req, link, {
                id: row.id,
                channel: row.channel,
                to: row.peer,
                text: row.body,
                dealId,
                reply: reply?.external_id ?? null,
                files,
              });
        live.collect({ what: 'status', communication_id: row.id, deal_id: dealId });
        return id;
      })();
      if (!eventId) return fail(res, 409, 'Повторить можно только неотправленное сообщение');
      live.publish();
      countSend(req.user.id);
      res.json(feedRow(req, row.id));
      deliverSoon(eventId);
    }),
  );

  // привязка переписки мессенджера к контакту сделки руками: разговор — по ключу thread из ленты
  // (подключение, канал, собеседник; номер в адресе не ходит). Собеседник запоминается в channel_peers за контактом,
  // поверх прежнего: следующее его сообщение resolveTarget положит в сделку этого контакта, а не в новую заявку;
  // строки разговора в сделке получают контакт. Контакт — только из этой сделки и видимый сотруднику. Связь
  // с клиентом меняет человек: только из браузера, как «Написать». Ответ — { ok, changed }
  app.post('/api/deals/:id/conversations/:thread/link-contact', need('deals.edit'), (req, res) =>
    answer(res, () => {
      if (!mayContactClient(req)) return fail(res, 403, COMMS_BROWSER_ONLY);
      const dealId = int(req.params.id);
      const contactId = optionalId(bodyOf(req).contact_id, 'Контакт не найден в сделке');
      if (contactId == null) bad('Укажите контакт сделки');
      const row = conversationOf(dealId, String(req.params.thread));
      if (!row) return fail(res, 404, 'Переписка не найдена');
      const contact = db
        .prepare(DEAL_CONTACTS_SQL)
        .all({ deal: dealId })
        .find(item => item.id === contactId && seeEntity(req, 'contact', item.id));
      if (!contact) bad('Контакт не найден в сделке');
      const title =
        channelsOf(
          db.prepare('SELECT channels_json FROM integration_links WHERE id=?').get(row.integration_id) ?? {},
        ).find(channel => channel.code === row.channel)?.title || row.channel;
      const live = collectComms();
      const thread = String(req.params.thread);
      const changed = db.transaction(() => {
        for (const peer of row.peers)
          db.prepare(LINK_PEER_SQL).run({ link: row.integration_id, channel: row.channel, peer, contact: contactId });
        const count = db.prepare(LINK_ROWS_SQL).run({ deal: dealId, key: thread, contact: contactId }).changes;
        event(
          dealId,
          req.user.id,
          `Переписка ${title} привязана к контакту: ${linkedName(req, 'contact', contactId, contact.name)}`,
        );
        live.collect({ what: 'status', communication_id: row.id, deal_id: dealId });
        return count;
      })();
      live.publish();
      res.json({ ok: true, changed });
    }),
  );

  // файл сообщения для мостика: без входа, по подписи; любая неудача — 404 без подсказки, что именно не так
  app.get('/api/public/comms-files/:id', open('файл сообщения для мостика по подписанной ссылке'), (req, res) => {
    const file = signedFile(req.params.id, req.query);
    if (!file) return fail(res, 404, FILE_NOT_FOUND);
    res.set({
      'Content-Type': file.mime_type || 'application/octet-stream',
      'Content-Disposition': disposition('attachment', file.filename),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    res.sendFile(
      resolve(uploadDir, file.stored_name),
      { cacheControl: false, etag: false, lastModified: false, dotfiles: 'deny' },
      error => {
        if (error && !res.headersSent) fail(res, 404, FILE_NOT_FOUND);
      },
    );
  });
}

export { enqueue, deliverSoon };
