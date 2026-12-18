// today CRM: раздел «Диалоги» — разговоры мессенджеров по всем сделкам и заявкам «Входящих» одной лентой.
// GET /api/chats — страница разговоров от свежих к старым: вкладки «Все», «Мои» (сделки сотрудника), «Без ответа»
// (последнее слово за клиентом), отбор по каналу — аккаунту мессенджера. Страница идёт по индексу списка comms_chats
// (server/comms/chat-registry.js) и останавливается, набрав limit; сделка и заявка — по первичному ключу. «Мои» и
// сотрудник с видимостью «только свои» идут по индексу ответственного: чужие разговоры не листаются. Видно то же,
// что в самих сделках: переписку видит роль с see.notes, сделки — по видимости сотрудника, заявки — с разделом
// «Входящие». Курсор — номер последнего сообщения разговора (before), следующий — в заголовке X-Next-Before.
// Сами сообщения разговора сделки читает окно чата (GET /api/deals/:id/communications?thread=), заявки —
// GET /api/inbox/:id/communications.
import { db, fail, int, searchIndex, value } from '../core.js';
import { signedIn } from '../access/route-access.js';
import {
  can,
  dealScopeSql,
  entityScopeSql,
  leadScopeSql,
  pipelineScopeSql,
  seeCommunications,
  visibilityOf,
} from '../access/policy.js';
import { containsSearch, ftsMatch, searchHits, searchParams, searchQuery } from '../search-index.js';
import { heavyRows, sendHeavyError } from '../heavy-pool.js';
import { presentAll, searchNameSql, searchTerms, searchTypes } from '../access/present.js';
import { channelsOf } from './links.js';

export const CHATS_PAGE_MAX = 50;
const CHANNEL = /^[a-z0-9_.-]{1,32}$/;
const TABS = new Set(['all', 'mine', 'waiting']);
const LAST_TEXT = 160;

// По десять страниц кандидатов из каждой ветки. Частое слово («Сделка») не должно
// переносить из потока сотни тысяч номеров ради одного экрана. Предел один и тот же
// на всех страницах: before применяется только к разговорам уже выбранных записей.
const CANDIDATES = 500;
export function chatSearchQueries(req, tab, text) {
  const q = searchTerms(req, text);
  const sq = searchQuery(q);
  // Без триграмм поиск CRM переходит к перебору указателя. Короткий ввод ждёт следующего знака.
  if (!ftsMatch(sq)) return [];
  const deal = dealScopeSql(req, 'd');
  const contact = entityScopeSql(req, 'contact', 'ct');
  const lead = tab !== 'mine' && can(req, 'section.inbox') ? leadScopeSql(req, 'l') : null;
  const pipe = pipelineScopeSql(req, 'p');
  const visible = `d.deleted_at IS NULL AND ${deal.sql}${tab === 'mine' ? ' AND d.owner_id=@self' : ''}`;
  const args = [
    { ...searchParams(sq), ...deal.params, ...contact.params, ...lead?.params, q, self: req.user.id, cap: CANDIDATES },
  ];
  const hits = kind => searchHits(searchTypes(req, kind, { texts: false }), sq);
  // CROSS JOIN ведёт от находок по первичным ключам и индексам связей. Проверка
  // названия отсекает совпадения только в тегах, источнике и своих полях.
  const queries = [
    {
      sql: `SELECT d.id place FROM (${hits('deal')}) h CROSS JOIN deals d ON d.id=h.entity_id
        WHERE ${visible} AND contains_search(d.name,@q) LIMIT @cap`,
      args,
    },
    {
      sql: `WITH named AS MATERIALIZED (
        SELECT ct.id,ct.name FROM (${hits('contact')}) h CROSS JOIN contacts ct ON ct.id=h.entity_id
        WHERE ct.deleted_at IS NULL AND ${contact.sql} AND contains_search(ct.name,@q) LIMIT @cap
      )
      SELECT d.id place,n.name contact_name,NULL thread FROM named n
        CROSS JOIN deals d INDEXED BY idx_deals_contact_live ON d.contact_id=n.id WHERE ${visible}
      UNION ALL SELECT d.id,n.name,NULL FROM named n
        CROSS JOIN deal_contacts dc INDEXED BY idx_deal_contacts_contact ON dc.contact_id=n.id
        CROSS JOIN deals d ON d.id=dc.deal_id WHERE d.contact_id IS NOT n.id AND ${visible}
      UNION ALL SELECT t.place,n.name,t.conv_key FROM named n
        CROSS JOIN deal_communications c INDEXED BY idx_deal_communications_contact ON c.contact_id=n.id
        CROSS JOIN comms_chats t ON t.place=COALESCE(c.deal_id,-c.inbox_lead_id) AND t.conv_key=c.conv_key AND t.last_id=c.id
        WHERE EXISTS(SELECT 1 FROM deals d WHERE d.id=t.place AND ${visible})
          ${lead ? `OR EXISTS(SELECT 1 FROM inbox_leads l WHERE l.id=-t.place AND l.status='pending' AND ${lead.sql})` : ''}
      LIMIT @cap`,
      args,
    },
  ];
  if (lead) {
    // В MATCH попадают только буквенно-цифровые слова в кавычках. Операторы FTS из ввода не исполняются.
    const words = sq.text.match(/[\p{L}\p{N}]+/gu) || [];
    if (words.length) {
      const prefix = words.map(word => `"${word}"*`).join(' AND ');
      queries.push({
        sql: `SELECT -l.id place,l.title,l.contact_name,l.company_name FROM chat_leads_fts f
          CROSS JOIN inbox_leads l ON l.id=f.rowid
          WHERE chat_leads_fts MATCH @prefix AND l.status='pending' AND ${lead.sql} ORDER BY f.rowid DESC LIMIT @cap`,
        args: [{ ...lead.params, cap: CANDIDATES, prefix }],
      });
      queries.push({
        sql: `SELECT 0 place,r.conv_key thread,r.contact_name FROM chat_rooms_fts f
      CROSS JOIN chat_rooms r ON r.id=f.rowid CROSS JOIN pipelines p ON p.id=r.pipeline_id
      WHERE chat_rooms_fts MATCH @prefix AND ${pipe.sql} ORDER BY f.rowid DESC LIMIT @cap`,
        args: [{ ...pipe.params, prefix, cap: CANDIDATES }],
      });
    }
  }
  return queries;
}

async function chatMatches(req, tab, text) {
  const queries = chatSearchQueries(req, tab, text);
  if (!queries.length) return [];
  searchIndex.refresh();
  const [deals, contacts, leads = [], rooms = []] = await heavyRows(queries);
  const q = searchTerms(req, text);
  const places = new Set(deals.map(row => row.place));
  const peers = new Map();
  // Проверка по показанному имени исключает совпадения по скрытой части почты или телефона.
  for (const row of presentAll(req, 'deal', contacts)) {
    if (!containsSearch(row.contact_name, q)) continue;
    if (row.thread) peers.set(row.place + ':' + row.thread, [row.place, row.thread]);
    else places.add(row.place);
  }
  const words = searchQuery(q).text.match(/[\p{L}\p{N}]+/gu) || [];
  for (const row of presentAll(req, 'lead', leads)) {
    const name = [row.title, row.contact_name, row.company_name].join(' ');
    if (words.every(word => containsSearch(name, word))) places.add(row.place);
  }
  for (const row of presentAll(req, 'lead', rooms)) {
    if (words.every(word => containsSearch(row.contact_name, word))) peers.set('0:' + row.thread, [0, row.thread]);
  }
  return [...Array.from(places, place => [place]), ...[...peers.values()].filter(([place]) => !places.has(place))];
}

// разговоры страницы: индекс по номеру последнего сообщения (у «Без ответа» и у канала — свои), сделка и заявка —
// подзапросами по первичному ключу
// owned — разговоры сделок одного сотрудника (@self): вкладка «Мои» и сотрудник, которому видны только свои сделки,
// идут по индексу своих разговоров; only — одна половина списка: 'deals' или 'leads' (заявки — по своему индексу)
export function chatsPageSql({ tab, channel, deal, lead, pipe = '0', owned = false, only = null, search = false }) {
  const mine = tab === 'mine' || owned;
  const leads = !!lead && tab !== 'mine' && only !== 'deals';
  const index =
    only === 'leads'
      ? 'idx_comms_chats_leads'
      : mine
        ? 'idx_comms_chats_owner'
        : channel
          ? tab === 'waiting'
            ? 'idx_comms_chats_channel_waiting'
            : 'idx_comms_chats_channel'
          : tab === 'waiting'
            ? 'idx_comms_chats_waiting'
            : 'idx_comms_chats_last';
  const places = [];
  if (only !== 'leads')
    places.push(
      `(t.place>0${mine ? ' AND t.owner_id=@self' : ''}
        AND EXISTS(SELECT 1 FROM deals d WHERE d.id=t.place AND d.deleted_at IS NULL AND ${deal}))`,
    );
  // заявки ничьи: во вкладке «Мои» их нет
  if (leads)
    places.push(
      `(t.place<0 AND EXISTS(SELECT 1 FROM inbox_leads l WHERE l.id=-t.place AND l.status='pending' AND ${lead}))`,
    );
  if (leads)
    places.push(
      `(t.place=0 AND EXISTS(SELECT 1 FROM chat_rooms r JOIN pipelines p ON p.id=r.pipeline_id WHERE r.conv_key=t.conv_key AND ${pipe}))`,
    );
  // Без явного ключа при отборе по каналу SQLite заново читает все его разговоры на каждую находку.
  const source = search
    ? `json_each(@matches) m CROSS JOIN comms_chats t INDEXED BY sqlite_autoindex_comms_chats_1 ON t.place=json_extract(m.value,'$[0]')
        AND (json_array_length(m.value)=1 OR t.conv_key=json_extract(m.value,'$[1]'))`
    : `comms_chats t INDEXED BY ${index}`;
  return `SELECT t.place,t.conv_key,t.integration_id,t.channel,t.last_id,t.waiting,t.unseen
    FROM ${source}
    WHERE ${only === 'leads' ? 't.place<=0 AND ' : ''}t.last_id<@before${channel ? ' AND t.channel=@channel' : ''}${tab === 'waiting' ? ' AND t.waiting=1' : ''}
      AND (${places.join(' OR ')})
    ORDER BY t.last_id DESC LIMIT @limit`;
}
// шапка строки списка: сделка с этапом и ответственным, заявка, последнее сообщение, контакт — по первичным ключам
export const CHAT_DEALS_SQL = `SELECT d.id,d.name,d.owner_id,u.name owner_name,d.stage_id,s.name stage_name,
    s.color stage_color,s.pipeline_id,ct.name contact_name
  FROM deals d JOIN stages s ON s.id=d.stage_id LEFT JOIN users u ON u.id=d.owner_id
  LEFT JOIN contacts ct ON ct.id=d.contact_id AND ct.deleted_at IS NULL
  WHERE d.id IN (SELECT value FROM json_each(@ids))`;
export const CHAT_LEADS_SQL = `SELECT l.id,l.title,l.contact_name,l.pipeline_id FROM inbox_leads l
  WHERE l.id IN (SELECT value FROM json_each(@ids))`;
const chatLastSql = (
  req,
  contact,
) => `SELECT c.id,c.deal_id,c.inbox_lead_id,c.kind,c.source,c.integration_id,c.channel,c.peer,
    c.peer GLOB 'tg@*.[gs][0-9]*' telegram_group,c.conv_key,c.direction,c.body,c.created_at,c.status,c.contact_id,${searchNameSql(req, 'ct.name')} peer_contact_name
  FROM deal_communications c LEFT JOIN contacts ct ON ct.id=c.contact_id AND ct.deleted_at IS NULL AND ${contact.sql}
  WHERE c.id IN (SELECT value FROM json_each(@ids))`;
// названия каналов подключений (подключений единицы): «Telegram · Иван Петров»
const CHANNEL_TITLES_SQL = "SELECT id,name,channels_json FROM integration_links WHERE kind='messaging'";

const shortText = text => {
  const value = String(text || '').trim();
  return value.length > LAST_TEXT ? value.slice(0, LAST_TEXT) + '…' : value;
};
const byId = rows => new Map(rows.map(row => [row.id, row]));

export function chatsPage(req, { tab, channel, before, limit, matches = null }) {
  const deal = dealScopeSql(req, 'd');
  const lead = can(req, 'section.inbox') && tab !== 'mine' ? leadScopeSql(req, 'l') : null;
  // сотруднику видны только свои сделки: его разговоры — по индексу ответственного, заявки — отдельной половиной
  const pipe = pipelineScopeSql(req, 'p');
  const owned = visibilityOf(req)?.deals === 'own';
  const mine = tab === 'mine' || owned;
  const common = { ...(channel ? { channel } : {}), before: before ?? Number.MAX_SAFE_INTEGER, limit: limit + 1 };
  const half = only =>
    db
      .prepare(
        chatsPageSql({ tab, channel, deal: deal.sql, lead: lead?.sql, pipe: pipe.sql, owned, only, search: !!matches }),
      )
      .all({
        ...common,
        ...(matches ? { matches: JSON.stringify(matches) } : {}),
        ...(only === 'leads' ? {} : deal.params),
        ...(only === 'deals' ? {} : lead?.params),
        ...(mine && only !== 'leads' ? { self: req.user.id } : {}),
      });
  const found =
    !matches && owned && lead
      ? [...half('deals'), ...half('leads')].sort((a, b) => b.last_id - a.last_id).slice(0, limit + 1)
      : half(null);
  const rows = found.slice(0, limit);
  const ids = list => JSON.stringify(list);
  const deals = byId(
    presentAll(
      req,
      'deal',
      db.prepare(CHAT_DEALS_SQL).all({ ids: ids(rows.filter(row => row.place > 0).map(row => row.place)) }),
    ),
  );
  const leads = byId(
    presentAll(
      req,
      'lead',
      db.prepare(CHAT_LEADS_SQL).all({ ids: ids(rows.filter(row => row.place < 0).map(row => -row.place)) }),
    ),
  );
  const rooms = new Map(
    presentAll(
      req,
      'lead',
      db
        .prepare(
          `SELECT id,conv_key,contact_name,pipeline_id FROM chat_rooms
    WHERE conv_key IN (SELECT value FROM json_each(?))`,
        )
        .all(ids(rows.filter(r => r.place === 0).map(r => r.conv_key))),
    ).map(r => [r.conv_key, r]),
  );
  // Имя собеседника может быть адресом почты или телефоном. В списке оно должно
  // выглядеть так же, как при поиске контакта, даже когда нашли по названию сделки.
  const contact = entityScopeSql(req, 'contact', 'ct');
  const last = byId(
    presentAll(
      req,
      'communication',
      db.prepare(chatLastSql(req, contact)).all({ ...contact.params, ids: ids(rows.map(row => row.last_id)) }),
    ),
  );
  const titles = new Map();
  for (const link of db.prepare(CHANNEL_TITLES_SQL).all())
    for (const item of channelsOf(link)) titles.set(link.id + ':' + item.code, item.title);
  const items = rows.map(row => {
    const message = last.get(row.last_id);
    const inDeal = row.place > 0 ? deals.get(row.place) : null;
    const room = row.place === 0 && rooms.get(row.conv_key);
    const inLead = row.place < 0 ? leads.get(-row.place) : null;
    return {
      id: row.place + ':' + row.conv_key,
      deal_id: inDeal?.id ?? null,
      lead_id: inLead?.id ?? null,
      ...(room && { chat_id: room.id }),
      ...(message?.telegram_group && { telegram_group: true }),
      thread: row.conv_key,
      channel: row.channel,
      channel_title: titles.get(row.integration_id + ':' + row.channel) || '',
      // кто пишет: контакт разговора, иначе основной контакт сделки или имя из заявки
      name: message?.peer_contact_name || inDeal?.contact_name || inLead?.contact_name || room?.contact_name || '',
      deal_name: inDeal?.name ?? null,
      lead_title: inLead?.title ?? null,
      stage_id: inDeal?.stage_id ?? null,
      stage_name: inDeal?.stage_name ?? null,
      stage_color: inDeal?.stage_color ?? null,
      pipeline_id: inDeal?.pipeline_id ?? inLead?.pipeline_id ?? room?.pipeline_id ?? null,
      owner_id: inDeal?.owner_id ?? null,
      owner_name: inDeal?.owner_name ?? null,
      last_id: row.last_id,
      last_at: message?.created_at ?? null,
      last_direction: message?.direction ?? null,
      last_text: shortText(message?.body),
      waiting: !!row.waiting,
      unseen: row.unseen,
    };
  });
  return { items, before: found.length > limit ? rows.at(-1).last_id : null };
}

export default function registerChatListRoutes(app) {
  app.get('/api/chats', signedIn, async (req, res, next) => {
    const tab = req.query.tab === undefined ? 'all' : req.query.tab;
    if (typeof tab !== 'string' || !TABS.has(tab)) return fail(res, 400, 'Проверьте вкладку: all, mine или waiting');
    const channel = req.query.channel === undefined || req.query.channel === '' ? null : req.query.channel;
    if (channel !== null && (typeof channel !== 'string' || !CHANNEL.test(channel)))
      return fail(res, 400, 'Проверьте канал');
    const before = req.query.before === undefined ? null : int(req.query.before);
    if (before === null && req.query.before !== undefined) return fail(res, 400, 'Проверьте курсор before');
    const limit = Math.min(CHATS_PAGE_MAX, Math.max(1, Number.parseInt(req.query.limit, 10) || CHATS_PAGE_MAX));
    // без права видеть переписку разговоров нет: запрос не нужен
    if (!seeCommunications(req)) return res.json([]);
    if (req.query.q !== undefined && typeof req.query.q !== 'string') return fail(res, 400, 'Проверьте запрос');
    const text = value(req.query.q, 120);
    let matches = null;
    if (text) {
      try {
        matches = await chatMatches(req, tab, text);
      } catch (error) {
        return sendHeavyError(res, error, next);
      }
      if (!matches.length) return res.json([]);
    }
    const page = chatsPage(req, { tab, channel, before, limit, matches });
    if (page.before) {
      res.set('X-Next-Before', String(page.before));
      res.set('Access-Control-Expose-Headers', 'X-Next-Before');
    }
    res.json(page.items);
  });
}
