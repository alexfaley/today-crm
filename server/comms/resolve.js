// Привязка звонка или сообщения из подключения (описание «Звонки, переписка и почта», раздел «Куда привязывается
// событие»). Порядок:
// 1. собеседник мессенджера в channel_peers (контакт, у которого в мессенджере нет номера);
// 2. телефон — ключ phoneKeys и таблица entity_keys (те же ключи, что у защиты от дублей): контакт, затем компания;
// 3. сделка — открытая, где контакт в контактах сделки (у компании — сделки компании), с самым поздним движением
//    (deals.updated_at, его же берут списки сделок); открытых нет — последняя закрытая;
// 4. сделок нет — заявка во «Входящих» в воронке подключения, источник — название подключения; у найденного контакта
//    в заявке его имя и телефон, принятие заявки возьмёт этот же контакт. Повтор с того же номера, пока заявка
//    не разобрана, ложится в ту же заявку (inbox_leads.peer_key, частичный индекс неразобранных).
// Мостик может прислать deal_id или contact_id сам — запись должна существовать и не лежать в корзине, иначе 400.
// Права здесь не считаются: событие приходит от подключения, ключ проверяет маршрут.
//
// Договор для вызывающего:
// - link — строка integration_links целиком (id, name, pipeline_id);
// - звонок передаёт channel = null (пусто), сообщение — код канала ('whatsapp', 'telegram', 'email'…). По channel
//   решается, звонок это или сообщение: название новой заявки «Звонок: …» или «Сообщение: …», и считать ли собеседника
//   телефоном (peerPhones);
// - peer — номер или адрес собеседника, как прислал мостик; dealId и contactId — что прислал мостик, или null;
// - ошибка ResolveError несёт status 400 — ответ мостику как есть;
// - resolveTarget может создать заявку: вызывать в одной транзакции с записью звонка или сообщения, чтобы при ошибке
//   записи не осталось пустой заявки.
// Заявка помнит известный контакт (inbox_leads.contact_id): принятие заявки берёт его, а не ищет заново
import { peerPhones, threadKey } from './thread-key.js';
import { insertInboxLead, leadFields } from '../integrations/inbox-lead.js';
import { emailKeys } from '../duplicates.js';

export class ResolveError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const validId = value => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

// телефоны собеседника — server/comms/thread-key.js (их же берёт ключ разговора)
export { peerPhones };

// сделки контактов: первая — открытая в рабочей (не архивной) воронке с самым поздним движением, иначе последняя
// из остальных (закрытые; открытые в архивной воронке — тоже)
const OPEN_FIRST = `ORDER BY (s.kind='active' AND p.archived_at IS NULL) DESC, d.updated_at DESC, d.id DESC LIMIT 1`;
export const CONTACT_DEAL_SQL = `SELECT d.id, dc.contact_id contact_id
  FROM deal_contacts dc INDEXED BY idx_deal_contacts_contact
  JOIN deals d ON d.id=dc.deal_id
  JOIN stages s ON s.id=d.stage_id
  JOIN pipelines p ON p.id=s.pipeline_id
  WHERE dc.contact_id IN (SELECT value FROM json_each(@ids)) AND d.deleted_at IS NULL
  ${OPEN_FIRST}`;
export const COMPANY_DEAL_SQL = `SELECT d.id
  FROM deals d INDEXED BY idx_deals_company_live
  JOIN stages s ON s.id=d.stage_id
  JOIN pipelines p ON p.id=s.pipeline_id
  WHERE d.company_id IN (SELECT value FROM json_each(@ids)) AND d.deleted_at IS NULL
  ${OPEN_FIRST}`;
// живые контакты или компании с таким телефоном (в entity_keys только записи не из корзины)
export const KEY_HITS_SQL = `SELECT DISTINCT k.entity_id FROM json_each(@keys) j
  CROSS JOIN entity_keys k ON k.kind=@kind AND k.key=j.value
  ORDER BY k.entity_id`;
export const PEER_CONTACT_SQL = `SELECT cp.contact_id FROM channel_peers cp
  JOIN contacts c ON c.id=cp.contact_id AND c.deleted_at IS NULL
  WHERE cp.integration_id=@link AND cp.channel=@channel AND cp.peer=@peer`;
export const PENDING_LEAD_SQL = `SELECT id FROM inbox_leads INDEXED BY idx_inbox_peer_pending
  WHERE peer_key=@key AND status='pending' ORDER BY id DESC LIMIT 1`;

const keyHits = (db, kind, keys) =>
  keys.length
    ? db
        .prepare(KEY_HITS_SQL)
        .pluck()
        .all({ keys: JSON.stringify(keys), kind })
    : [];

// ключи entity_keys собеседника: у почты — адрес, у остальных — телефоны
export const peerKeys = (channel, peer, phones) =>
  channel === 'email' ? emailKeys(peer).map(key => 'email:' + key) : phones.map(key => 'phone:' + key);

// контакты собеседника: channel_peers, затем телефон (у почты — адрес)
function peerContacts(db, link, channel, peer, phones) {
  if (channel && peer) {
    const known = db
      .prepare(PEER_CONTACT_SQL)
      .pluck()
      .get({ link: link.id, channel, peer: String(peer) });
    if (known) return [known];
  }
  return keyHits(db, 'contact', peerKeys(channel, peer, phones));
}

const liveRow = (db, table, id) =>
  id ? db.prepare(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL`).get(id) : null;

// воронка заявки: воронка подключения; её удалили или убрали в архив — первая рабочая, и в источнике заявки пометка,
// чтобы это было видно во «Входящих»
const NO_LINK_PIPELINE = ' (воронка подключения не найдена)';
const SOURCE_LIMIT = 255;
function leadPipeline(db, link) {
  const own =
    link.pipeline_id &&
    db.prepare('SELECT id FROM pipelines WHERE id=? AND archived_at IS NULL').pluck().get(link.pipeline_id);
  if (own) return { id: own, source: link.name };
  const first = db
    .prepare('SELECT id FROM pipelines WHERE archived_at IS NULL ORDER BY sort_order, id LIMIT 1')
    .pluck()
    .get();
  const name = String(link.name || '').trim();
  return { id: first, source: name.slice(0, SOURCE_LIMIT - NO_LINK_PIPELINE.length) + NO_LINK_PIPELINE };
}

// поток звонков с незнакомых номеров: новых заявок от одного подключения
// не больше LEADS_PER_MINUTE за минуту, дальше события ложатся в последнюю заявку подключения с пометкой FLOOD_MARK
// (один раз). Счёт — в памяти процесса: после перезапуска минута начинается заново. Последняя заявка уже разобрана —
// новая заявка, и она становится последней
export const LEADS_PER_MINUTE = 60;
export const FLOOD_MARK = 'Много звонков подряд: события с новых номеров сверх 60 в минуту собраны в этой заявке';
const FLOOD_WINDOW_MS = 60_000;
// последняя заявка подключения, если она ещё не разобрана: пометка дописывается к тексту заявки один раз
export const FLOOD_LEAD_SQL = `UPDATE inbox_leads SET message=CASE WHEN instr(message,@mark)>0 THEN message
  WHEN message='' THEN @mark ELSE message || char(10) || @mark END WHERE id=@id AND status='pending'`;
// подключение → { times: время новых заявок за минуту, last: номер последней }
const linkLeads = new Map();
function floodLead(db, link) {
  const now = Date.now();
  const entry = linkLeads.get(link.id);
  if (!entry) return null;
  entry.times = entry.times.filter(at => now - at < FLOOD_WINDOW_MS);
  if (entry.times.length < LEADS_PER_MINUTE) return null;
  return db.prepare(FLOOD_LEAD_SQL).run({ id: entry.last, mark: FLOOD_MARK }).changes ? entry.last : null;
}
function countLead(link, id) {
  const entry = linkLeads.get(link.id) ?? { times: [], last: null };
  entry.times.push(Date.now());
  if (entry.times.length > LEADS_PER_MINUTE) entry.times.splice(0, entry.times.length - LEADS_PER_MINUTE);
  entry.last = id;
  linkLeads.set(link.id, entry);
}

// ключ собеседника заявки (inbox_leads.peer_key): телефон (в любом подключении), иначе собеседник этого подключения
// в канале, иначе (мостик прислал только contact_id) — сам контакт. Им же принятие заявки (server/comms/accept.js)
// отличает собеседника заявки от чужих в заявке переполнения
export function peerKeyOf({ linkId, channel, peer, phones, contactId = null }) {
  const handle = String(peer || '').trim();
  return phones.length
    ? 'phone:' + phones[0]
    : handle
      ? `${linkId}:${channel || ''}:${handle}`
      : `contact:${contactId}`;
}

// неразобранная заявка этого собеседника или новая (сверх предела подключения — его последняя заявка)
function inboxLead(db, link, { channel, peer, phones, contact = null, company = null, name = '' }) {
  const handle = String(peer || '').trim();
  const peerKey = peerKeyOf({ linkId: link.id, channel, peer, phones, contactId: contact?.id });
  return db.transaction(() => {
    const pending = db.prepare(PENDING_LEAD_SQL).pluck().get({ key: peerKey });
    if (pending) {
      // контакт появился, пока заявка ждала: заявка его запоминает
      if (contact)
        db.prepare('UPDATE inbox_leads SET contact_id=? WHERE id=? AND contact_id IS NULL').run(contact.id, pending);
      return Number(pending);
    }
    const flood = floodLead(db, link);
    if (flood) return flood;
    const pipeline = leadPipeline(db, link);
    if (!pipeline.id) throw new ResolveError('Нет воронки для заявки');
    const phone = phones.length ? '+' + phones[0] : contact?.phone || company?.phone || '';
    // незнакомого собеседника называем именем, которое прислал мостик: «tg@12345.67890» человеку ничего не говорит
    const who = contact?.name || company?.name || name || phone || handle;
    const fields = leadFields(
      {
        pipeline_id: pipeline.id,
        title: `${channel === 'email' ? 'Письмо' : channel ? 'Сообщение' : 'Звонок'}: ${who}`,
        contact_name: contact?.name || (company ? '' : name),
        company_name: contact ? '' : company?.name || '',
        phone,
        email: contact?.email || company?.email || (channel === 'email' ? handle : ''),
        source: pipeline.source,
      },
      'Подключение',
    );
    const id = Number(insertInboxLead(db, { ...fields, peer_key: peerKey, contact_id: contact?.id ?? null }));
    countLead(link, id);
    return id;
  })();
}

// куда положить событие подключения: { dealId, inboxLeadId, contactId }; создаёт заявку, если привязать не к чему
export function resolveTarget(db, { link, peer = '', channel = null, dealId = null, contactId = null, peerName }) {
  const phones = peerPhones(channel, peer);
  const name = typeof peerName === 'string' ? peerName.trim() : '';
  let contact = null;
  if (contactId != null) {
    contact = liveRow(db, 'contacts', validId(contactId));
    if (!contact) throw new ResolveError('Контакт не найден');
  }
  if (dealId != null) {
    const deal = liveRow(db, 'deals', validId(dealId));
    if (!deal) throw new ResolveError('Сделка не найдена');
    const known = contact ? contact.id : (peerContacts(db, link, channel, peer, phones)[0] ?? null);
    return { dealId: deal.id, inboxLeadId: null, contactId: known };
  }
  if (!contact && !String(peer || '').trim()) throw new ResolveError('Не указан собеседник');

  // Диалог Telegram до ручного создания заявки. Старые заявки продолжают получать свою переписку.
  const standalone = /^(tg_personal|telegram)(_\d+)?$/.test(channel) && /^tg@\d+\.[gs]?\d+$/.test(peer);
  const conv = standalone && threadKey(link.id, channel, peer);
  const key = standalone && peerKeyOf({ linkId: link.id, channel, peer, phones });
  if (conv) {
    const room = db.prepare('SELECT id,contact_id FROM chat_rooms WHERE conv_key=?').get(conv);
    if (room) return { dealId: null, inboxLeadId: null, chatId: room.id, contactId: room.contact_id };
  }
  const contactIds = contact ? [contact.id] : peerContacts(db, link, channel, peer, phones);
  if (conv && !db.prepare(PENDING_LEAD_SQL).get({ key })) {
    const hit = contactIds.length && db.prepare(CONTACT_DEAL_SQL).get({ ids: JSON.stringify(contactIds) });
    if (hit) return { dealId: hit.id, inboxLeadId: null, contactId: hit.contact_id };
    const pipeline = leadPipeline(db, link);
    if (!pipeline.id) throw new ResolveError('Нет доступной воронки для диалога');
    const person = contact || liveRow(db, 'contacts', contactIds[0]);
    const fields = leadFields(
      {
        pipeline_id: pipeline.id,
        title: 'Сообщение: ' + (person?.name || name || 'Telegram'),
        contact_name: person?.name || name || 'Telegram',
        source: String(pipeline.source || 'Telegram').replace(/^Telegram Personal/, 'Telegram'),
      },
      'Telegram',
    );
    const chatId = Number(
      db
        .prepare(
          `INSERT INTO chat_rooms(conv_key,peer_key,pipeline_id,title,contact_name,source,contact_id)
      VALUES (?,?,?,?,?,?,?)`,
        )
        .run(conv, key, pipeline.id, fields.title, fields.contact_name, fields.source, person?.id ?? null)
        .lastInsertRowid,
    );
    return { dealId: null, inboxLeadId: null, chatId, contactId: person?.id ?? null };
  }
  if (contactIds.length) {
    const hit = db.prepare(CONTACT_DEAL_SQL).get({ ids: JSON.stringify(contactIds) });
    if (hit) return { dealId: hit.id, inboxLeadId: null, contactId: hit.contact_id };
    contact ||= liveRow(db, 'contacts', contactIds[0]);
    const inboxLeadId = inboxLead(db, link, { channel, peer, phones, contact });
    return { dealId: null, inboxLeadId, contactId: contact.id };
  }
  const companyIds = keyHits(db, 'company', peerKeys(channel, peer, phones));
  if (companyIds.length) {
    const hit = db.prepare(COMPANY_DEAL_SQL).get({ ids: JSON.stringify(companyIds) });
    if (hit) return { dealId: hit.id, inboxLeadId: null, contactId: null };
    const company = liveRow(db, 'companies', companyIds[0]);
    return { dealId: null, inboxLeadId: inboxLead(db, link, { channel, peer, phones, company }), contactId: null };
  }
  return { dealId: null, inboxLeadId: inboxLead(db, link, { channel, peer, phones, name }), contactId: null };
}

// автор записи: включённый сотрудник (не гость) по почте или номеру; не нашёлся — null («Система» в ленте)
const ENABLED_MANAGER = `u.disabled_at IS NULL AND (u.access_until IS NULL OR u.access_until>@now)
  AND NOT EXISTS (SELECT 1 FROM roles r WHERE r.id=u.role_id AND r.kind='guest')`;
export function findManager(db, manager) {
  const now = Math.floor(Date.now() / 1000);
  const text = typeof manager === 'string' ? manager.trim() : '';
  if (text.includes('@'))
    return (
      db
        .prepare(`SELECT u.id FROM users u WHERE lower(u.email)=@email AND ${ENABLED_MANAGER}`)
        .pluck()
        .get({ email: text.toLowerCase(), now }) ?? null
    );
  const id = typeof manager === 'number' || /^\d+$/.test(text) ? validId(manager) : null;
  if (!id) return null;
  return db.prepare(`SELECT u.id FROM users u WHERE u.id=@id AND ${ENABLED_MANAGER}`).pluck().get({ id, now }) ?? null;
}
