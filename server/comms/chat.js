// today CRM: окно чата (описание — «Окно чата», «Нагрузка и скорость»,
// п. 9). Маршруты:
// - GET /api/deals/:id/conversations — шапка окна (сделка, этап, ответственный), вкладки (разговоры сделки: ключ
//   thread, канал, контакт, собеседник, новые, последнее сообщение) и меню «+» (контакты сделки с телефоном
//   и собеседниками в мессенджерах). История разговора — GET /api/deals/:id/communications?thread= (server/routes/deals.js);
// - POST /api/deals/:id/conversations/:thread/seen — новые входящие разговора прочитаны у всех сотрудников. Браузер
//   шлёт её не чаще раза в 5 с на разговор; ждущие запросы узнают о ней событием seen.
// Карточки воронки несут новые (comms_unseen: { count, oldest, channel }) — withUnseen: один запрос на страницу
// карточек через json_each(@ids) по частичному индексу idx_deal_communications_unseen; «ждёт ответа N мин» браузер
// считает сам от oldest. Права: видимость сделки — слой /api/deals/:id (server/routes/deals.js), переписка — see.notes
// (present), «прочитано» — mayMarkCommsSeen; гостю запись закрыта объявлением signedIn
import { db, fail, int } from '../core.js';
import { signedIn } from '../access/route-access.js';
import { mayAddressPeer, mayContactClient, mayMarkCommsSeen, mayStartComms, seeEntity } from '../access/policy.js';
import { present, presentAll } from '../access/present.js';
import { channelsOf } from './links.js';
import { emailKeys, emailsOf } from '../duplicates.js';
import { DEAL_CONTACTS_SQL } from './actions.js';
import { publishComms } from './live.js';
import { markDisplayed } from './read.js';
import { conversationExists, markThreadSeen, THREAD } from './threads.js';

// новые входящие карточек страницы: число, самое раннее и его канал (голый столбец channel при MIN() — из той же
// строки, правило SQLite). Частичный индекс: только новые, по номеру сделки
export const UNSEEN_CARDS_SQL = `SELECT deal_id,COUNT(*) count,MIN(created_at) oldest,channel
  FROM deal_communications INDEXED BY idx_deal_communications_unseen
  WHERE deal_id IN (SELECT value FROM json_each(@ids)) AND direction='incoming' AND seen_at IS NULL
  GROUP BY deal_id`;

// comms_unseen каждой карточке (null — новых нет); без see.notes present уберёт значение
export function withUnseen(cards) {
  if (!cards.length) return cards;
  const found = new Map(
    db
      .prepare(UNSEEN_CARDS_SQL)
      .all({ ids: JSON.stringify(cards.map(card => card.id)) })
      .map(row => [row.deal_id, { count: row.count, oldest: row.oldest, channel: row.channel }]),
  );
  for (const card of cards) card.comms_unseen = found.get(card.id) ?? null;
  return cards;
}

// значки каналов на карточке контакта: новые входящие контакта в его видимых сделках —
// по частичному индексу новых (единицы строк); сделка разговора в канале без новых — самое свежее сообщение контакта
// в этом канале, по индексу контакта (contact_id, created_at) с конца
export const CONTACT_UNSEEN_SQL = `SELECT deal_id,channel,COUNT(*) count,MIN(created_at) oldest
  FROM deal_communications INDEXED BY idx_deal_communications_unseen
  WHERE deal_id IN (SELECT value FROM json_each(@ids)) AND direction='incoming' AND seen_at IS NULL
    AND contact_id=@contact AND kind IN ('message','email') AND conv_key IS NOT NULL AND channel IS NOT NULL
  GROUP BY deal_id,channel`;
export const CONTACT_LAST_DEAL_SQL = `SELECT deal_id FROM deal_communications INDEXED BY idx_deal_communications_contact
  WHERE contact_id=@contact AND channel=@channel AND kind IN ('message','email') AND conv_key IS NOT NULL
    AND deal_id IN (SELECT value FROM json_each(@ids))
  ORDER BY created_at DESC LIMIT 1`;
// каналы мессенджеров из подключений (их единицы)
const MESSAGING_LINKS_SQL = "SELECT channels_json FROM integration_links WHERE kind IN ('messaging','mail')";

// канал → сделка, в которой открыть окно чата с контактом, и его новые: [{ channel, deal_id, unseen }]. Есть новые —
// сделка самого раннего непрочитанного, нет — сделка последнего сообщения. dealIds — видимые сотруднику сделки
// контакта; канал без переписки браузер открывает в свежей сделке контакта
export function contactChats(contactId, dealIds) {
  if (!dealIds.length) return [];
  const ids = JSON.stringify(dealIds);
  const found = new Map();
  for (const row of db.prepare(CONTACT_UNSEEN_SQL).all({ ids, contact: contactId })) {
    const item = found.get(row.channel);
    if (!item)
      found.set(row.channel, { channel: row.channel, deal_id: row.deal_id, unseen: row.count, oldest: row.oldest });
    else {
      item.unseen += row.count;
      if (row.oldest < item.oldest) Object.assign(item, { deal_id: row.deal_id, oldest: row.oldest });
    }
  }
  const codes = new Set(
    db
      .prepare(MESSAGING_LINKS_SQL)
      .all()
      .flatMap(link => channelsOf(link).map(item => item.code)),
  );
  for (const channel of codes) {
    if (found.has(channel)) continue;
    const deal = db.prepare(CONTACT_LAST_DEAL_SQL).pluck().get({ contact: contactId, channel, ids });
    if (deal) found.set(channel, { channel, deal_id: deal, unseen: 0 });
  }
  return [...found.values()].map(({ channel, deal_id, unseen }) => ({ channel, deal_id, unseen }));
}

// шапка окна: сделка, этап, воронка, ответственный — по первичным ключам
export const CHAT_DEAL_SQL = `SELECT d.id,d.name,d.owner_id,u.name owner_name,s.name stage_name,p.name pipeline_name
  FROM deals d JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id
  LEFT JOIN users u ON u.id=d.owner_id WHERE d.id=@deal`;
// разговоры сделки с числом новых и последним сообщением: группы по ключу разговора conv_key (несколько написаний
// собеседника — один ключ) в порядке индекса (deal_id, conv_key, id), без сортировки во временном дереве
export const CONVERSATION_GROUPS_SQL = `SELECT conv_key,MAX(id) last_id,
    SUM(direction='incoming' AND seen_at IS NULL) unseen,
    MIN(CASE WHEN direction='incoming' AND seen_at IS NULL THEN created_at END) oldest
  FROM deal_communications
  WHERE deal_id=@deal AND conv_key IS NOT NULL AND kind IN ('message','email') AND source='integration'
    AND integration_id IS NOT NULL AND channel IS NOT NULL AND peer IS NOT NULL AND peer<>''
  GROUP BY conv_key`;
// последние сообщения разговоров — по первичному ключу
export const LAST_MESSAGES_SQL = `SELECT c.*,l.name link_name,
  c.peer GLOB 'tg@*.[gs][0-9]*' telegram_group FROM deal_communications c
  LEFT JOIN integration_links l ON l.id=c.integration_id
  WHERE c.id IN (SELECT value FROM json_each(@ids))`;
// собеседники контактов сделки в мессенджерах (Telegram без номера) — по индексу контакта
export const CONTACT_PEERS_SQL = `SELECT contact_id,integration_id,channel,peer FROM channel_peers
  INDEXED BY idx_channel_peers_contact WHERE contact_id IN (SELECT value FROM json_each(@ids))`;

const LAST_TEXT = 160;
const shortText = text => {
  const value = String(text || '').trim();
  return value.length > LAST_TEXT ? value.slice(0, LAST_TEXT) + '…' : value;
};

function conversationsOf(req, dealId, contacts) {
  const groups = db.prepare(CONVERSATION_GROUPS_SQL).all({ deal: dealId });
  if (!groups.length) return [];
  const last = new Map(
    presentAll(
      req,
      'communication',
      db.prepare(LAST_MESSAGES_SQL).all({ ids: JSON.stringify(groups.map(group => group.last_id)) }),
    ).map(row => [row.id, row]),
  );
  const named = new Map(contacts.map(contact => [contact.id, contact]));
  return groups
    .filter(group => last.get(group.last_id)?.thread === group.conv_key)
    .map(group => {
      const row = last.get(group.last_id);
      const contact = named.get(row.contact_id) ?? null;
      return {
        thread: group.conv_key,
        ...(row.telegram_group && { telegram_group: true }),
        link_id: row.integration_id,
        link_name: row.link_name || '',
        channel: row.channel,
        contact_id: contact?.id ?? null,
        contact_name: contact?.name ?? '',
        peer: row.peer,
        unseen: group.unseen,
        oldest_unseen_at: group.oldest,
        last_id: row.id,
        last_at: row.created_at,
        last_direction: row.direction,
        last_text: shortText(row.body),
        last_files: (row.attachments?.length || 0) + (row.external_files?.length || 0),
      };
    })
    .sort((a, b) => b.last_id - a.last_id);
}

// контакты сделки для меню «+»: телефон (скрыт без контактных данных, но «есть ли» известно — писать можно и без
// номера: мостик получит номер контакта) и известные собеседники в мессенджерах
function contactsOf(req, dealId) {
  const rows = db
    .prepare(DEAL_CONTACTS_SQL)
    .all({ deal: dealId })
    .filter(contact => seeEntity(req, 'contact', contact.id));
  const details = mayAddressPeer(req);
  const peers = new Map();
  if (rows.length)
    for (const peer of db.prepare(CONTACT_PEERS_SQL).all({ ids: JSON.stringify(rows.map(row => row.id)) })) {
      const list = peers.get(peer.contact_id) ?? [];
      list.push({ channel: peer.channel, link_id: peer.integration_id, peer: details ? peer.peer : '' });
      peers.set(peer.contact_id, list);
    }
  return rows.map(row => {
    const email = emailKeys(emailsOf(row))[0] || '';
    const shown = present(req, 'contact', {
      id: row.id,
      name: row.name,
      phone: row.phone || row.work_phone || '',
      email,
    });
    return {
      id: row.id,
      name: shown.name,
      phone: shown.phone,
      has_phone: !!(row.phone || row.work_phone),
      // почта контакта: новое письмо из вкладки «Почта»; без контактных данных — «скрыто»
      email: shown.email,
      has_email: !!email,
      peers: (peers.get(row.id) ?? []).sort((a, b) => a.channel.localeCompare(b.channel)),
    };
  });
}

// с какого подключения уйдёт первое сообщение в канал: старшее активное с вебхуком message.send — те же условия, что
// у «Написать» (LINKS_SQL в server/comms/actions.js); подключений единицы
export const SENDERS_SQL = `SELECT l.name,l.channels_json FROM integration_links l
  JOIN webhook_endpoints w ON w.id=l.webhook_endpoint_id AND w.active=1
  WHERE l.kind='messaging' AND l.active=1 AND EXISTS (SELECT 1 FROM json_each(w.events_json) WHERE value='message.send')
  ORDER BY l.id`;
function sendersOf(req) {
  if (!mayStartComms(req)) return {};
  const out = {};
  for (const link of db.prepare(SENDERS_SQL).all())
    for (const channel of channelsOf(link)) out[channel.code] ??= link.name || '';
  return out;
}

export default function registerChatRoutes(app) {
  app.get('/api/deals/:id/conversations', signedIn, (req, res) => {
    const dealId = int(req.params.id);
    const deal = db.prepare(CHAT_DEAL_SQL).get({ deal: dealId });
    if (!deal) return fail(res, 404, 'Сделка не найдена');
    const contacts = contactsOf(req, dealId);
    res.json({
      deal: present(req, 'deal', deal),
      conversations: conversationsOf(req, dealId, contacts),
      contacts,
      senders: sendersOf(req),
    });
  });

  app.post('/api/deals/:id/conversations/:thread/seen', signedIn, (req, res) => {
    const thread = String(req.params.thread);
    if (!THREAD.test(thread)) return fail(res, 400, 'Проверьте ключ переписки');
    // без see.notes переписки не видно: как несуществующая
    if (!mayMarkCommsSeen(req) || (req.body?.through_id !== undefined && !mayContactClient(req)))
      return fail(res, 404, 'Переписка не найдена');
    const dealId = int(req.params.id);
    const through = req.body?.through_id;
    if (through !== undefined && (!Number.isSafeInteger(through) || through <= 0))
      return fail(res, 400, 'Проверьте номер сообщения');
    // Старые вкладки не передают номер сообщения. Они по-прежнему отмечают только внутри CRM.
    const seen =
      through === undefined
        ? db.transaction(() => markThreadSeen(dealId, thread))()
        : markDisplayed({ deal: dealId, key: thread, through });
    if (!seen) return fail(res, 404, 'Переписка не найдена');
    // новых не было: есть ли такой разговор в сделке вообще (выдуманный ключ — 404)
    if (!seen.count && !conversationExists(dealId, thread)) return fail(res, 404, 'Переписка не найдена');
    if (seen.count) publishComms({ what: 'seen', communication_id: seen.id, deal_id: dealId });
    res.json({ ok: true, seen: seen.count });
  });
}
