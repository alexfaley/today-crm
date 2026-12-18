// Ответ готовится после возврата из saveCommunication. Модуль приёма работает и на отдельных
// базах без core.js, поэтому очередь именно этой CRM подключает регистрация маршрутов.
import { publicDemo } from '../env.js';
import { isWriting } from '../write-state.js';
import { channelsOf } from './links.js';
import { publishComms } from './live.js';
import { reserveMessages } from './limits.js';
import { CommsError } from './errors.js';
import { peerPhones } from './thread-key.js';

// У сообщения мессенджера нет темы. Bubble узнаёт по ней автоответ, при повторе наружу идёт только body.
const AUTO_SUBJECT = 'autoreply';
export const AUTO_PER_MINUTE = 30;
const senders = new WeakMap();
export function configureAutoReplies(db, sender) {
  // Без правил пропускаем чтение сообщения, контакта, сделки и вебхука.
  const enabled = db.prepare(`SELECT 1 FROM autoreply_rules WHERE integration_id IS NULL AND enabled=1
    UNION ALL SELECT 1 FROM autoreply_rules WHERE integration_id=? AND enabled=1`);
  const send = db.transaction(request => reply(db, sender, request));
  senders.set(db, { enabled, send, deliverSoon: sender.deliverSoon });
}

// Границы слов для кириллицы и латиницы, знаки препинания внутри фразы равны пробелам.
export const words = text =>
  text
    .normalize('NFC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .match(/[\p{L}\p{M}\p{N}_]+/gu)
    ?.join(' ') || '';

export const ACTIVE_RULES_SQL = `SELECT kind,keywords_json,text,sort_order,id FROM autoreply_rules
    WHERE integration_id IS NULL AND enabled=1
  UNION ALL SELECT kind,keywords_json,text,sort_order,id FROM autoreply_rules
    WHERE integration_id=@link AND enabled=1 ORDER BY sort_order,id`;
// В других сделках и заявках достаточно проверить реестр разговоров. В своей ленте
// учитываем и исходящее, которое сотрудник успел отправить после записи входящего.
export const OTHER_PLACE_SQL = `SELECT 1 FROM comms_chats
  WHERE conv_key=@conv_key AND place<>COALESCE(@deal_id,-@inbox_lead_id,0)`;
const prior = `conv_key=@conv_key AND kind='message' AND (id<@id OR direction='outgoing')`;
export const DEAL_PRIOR_SQL = `SELECT 1 FROM deal_communications WHERE deal_id=@deal_id AND ${prior}`;
export const LEAD_PRIOR_SQL = `SELECT 1 FROM deal_communications WHERE inbox_lead_id=@inbox_lead_id AND ${prior}`;
export const MINUTE_SQL = 'SELECT count(*) FROM autoreply_state WHERE integration_id=? AND sent_ms>?';
const MESSAGE_SQL = `SELECT m.id,m.integration_id link,m.channel,m.peer,m.conv_key,m.contact_id,m.deal_id,m.inbox_lead_id,m.chat_id,
    m.body,c.name contact,u.name manager,d.name deal,l.channels_json,w.id endpoint
  FROM deal_communications m
  JOIN integration_links l ON l.id=m.integration_id AND l.active=1 AND l.kind='messaging'
  JOIN webhook_endpoints w ON w.id=l.webhook_endpoint_id AND w.active=1
  LEFT JOIN contacts c ON c.id=m.contact_id AND c.deleted_at IS NULL
  LEFT JOIN deals d ON d.id=m.deal_id AND d.deleted_at IS NULL
  LEFT JOIN inbox_leads i ON i.id=m.inbox_lead_id AND i.status='pending'
  LEFT JOIN users u ON u.id=COALESCE(d.owner_id,m.user_id) AND u.disabled_at IS NULL
  WHERE m.id=@id AND m.integration_id=@link AND m.external_id=@external AND m.kind='message' AND m.direction='incoming'
    AND (d.id IS NOT NULL OR i.id IS NOT NULL OR m.chat_id IS NOT NULL) AND EXISTS (SELECT 1 FROM json_each(w.events_json) WHERE value='message.send')`;
const INSERT_SQL = `INSERT INTO deal_communications
  (deal_id,inbox_lead_id,chat_id,user_id,kind,direction,subject,body,source,integration_id,channel,peer,conv_key,contact_id,status,seen_at)
  VALUES (@deal_id,@inbox_lead_id,@chat_id,NULL,'message','outgoing',@subject,@text,'integration',@link,@channel,@peer,@conv_key,
    @contact_id,'pending',CURRENT_TIMESTAMP)`;

function choose(db, row) {
  let first, body;
  for (const rule of db.prepare(ACTIVE_RULES_SQL).iterate({ link: row.link })) {
    if (rule.kind === 'first') {
      first ??=
        !db.prepare(OTHER_PLACE_SQL).get(row) &&
        !db
          .prepare(
            row.chat_id
              ? `SELECT 1 FROM deal_communications WHERE chat_id=@chat_id AND ${prior}`
              : row.deal_id
                ? DEAL_PRIOR_SQL
                : LEAD_PRIOR_SQL,
          )
          .get(row);
      if (first) return rule;
    } else {
      body ??= ' ' + words(row.body) + ' ';
      if (JSON.parse(rule.keywords_json).some(k => body.includes(' ' + words(k) + ' '))) return rule;
    }
  }
}

function reply(db, sender, request) {
  const row = db.prepare(MESSAGE_SQL).get(request);
  if (!row?.conv_key) return;
  const channel = channelsOf(row).find(c => c.code === row.channel);
  if (!channel || channel.status === 'reauth') return;

  const now = Date.now();
  // Тот же телефон с пробелами и без них делит один лимит. Вебхуку нужен исходный адрес.
  const [phone] = peerPhones(row.channel, row.peer);
  const peer = phone ? 'phone:' + phone : row.peer;
  const state = db
    .prepare('SELECT sent_ms,fast FROM autoreply_state WHERE integration_id=? AND peer=?')
    .get(row.link, peer);
  if (state) {
    // Три подряд входящих за первые три секунды после нашего ответа считаем петлёй.
    // Считаем и те, которые уже остановил часовой предел. Более позднее сообщение сбрасывает серию.
    const delta = request.received - state.sent_ms;
    const fast = delta >= 0 && delta < 3000 ? Math.min(3, state.fast + 1) : 0;
    if (fast !== state.fast)
      db.prepare('UPDATE autoreply_state SET fast=? WHERE integration_id=? AND peer=?').run(fast, row.link, peer);
    if (fast === 3 || now - state.sent_ms < 3600000) return;
  }
  const rule = choose(db, row);
  if (!rule) return;
  // Один проход, как в src/message-template.js. Данные неизвестного собеседника берём из текущего
  // сообщения: в заявке переполнения могут быть имена других людей.
  const values = { имя: row.contact || request.name, менеджер: row.manager, сделка: row.deal };
  const text = rule.text.replace(/\{(имя|менеджер|сделка)\}/gu, (_, key) => values[key] || '').trim();
  if (!text || text.length > sender.maxText) return;
  // За час на пару «подключение и собеседник» возможна только одна запись, поэтому за минуту
  // число таких пар равно числу отправок.
  if (
    db
      .prepare(MINUTE_SQL)
      .pluck()
      .get(row.link, now - 60000) >= AUTO_PER_MINUTE
  )
    return;
  reserveMessages(db, row.link, 1, new Date(now));
  const id = Number(db.prepare(INSERT_SQL).run({ ...row, subject: AUTO_SUBJECT, text }).lastInsertRowid);
  db.prepare(
    `INSERT INTO autoreply_state(integration_id,peer,sent_ms) VALUES (?,?,?)
    ON CONFLICT(integration_id,peer) DO UPDATE SET sent_ms=excluded.sent_ms,fast=0`,
  ).run(row.link, peer, now);
  const event = sender.enqueue(
    'message.send',
    {
      id,
      channel: row.channel,
      to: row.peer,
      text,
      manager: null,
      deal_id: row.deal_id,
      ...(row.inbox_lead_id && { inbox_lead_id: row.inbox_lead_id }),
      reply_to: null,
      attachments: [],
    },
    row.endpoint,
  );
  return { event, id, deal_id: row.deal_id, inbox_lead_id: row.inbox_lead_id, chat_id: row.chat_id };
}

export function scheduleAutoReply(db, link, input, id) {
  const sender = senders.get(db);
  if (
    !sender ||
    link.kind !== 'messaging' ||
    input.kind !== 'message' ||
    input.direction !== 'incoming' ||
    !input.peer ||
    /^tg@\d+\.[gs]\d+$/.test(input.peer) ||
    input.channel === 'email'
  )
    return;
  const received = Date.now();
  const sent = input.created_at ? Date.parse(input.created_at.replace(' ', 'T') + 'Z') : received;
  const expires = Math.floor(sent / 1000) + 600;
  const request = { id, link: link.id, external: input.external_id, name: input.peer_name, received };
  function run() {
    try {
      if (!db.open || publicDemo() || Math.floor(Date.now() / 1000) > expires) return;
      // Загрузчик мог занять базу между приёмом и этим тактом. Не ждём блокировку в основном потоке.
      if (isWriting()) {
        setTimeout(run, 1000).unref();
        return;
      }
      if (!sender.enabled.get(request.link)) return;
      const result = sender.send(request);
      if (!result) return;
      publishComms({
        what: 'new',
        communication_id: result.id,
        deal_id: result.deal_id,
        inbox_lead_id: result.inbox_lead_id,
        chat_id: result.chat_id,
      });
      sender.deliverSoon(result.event);
    } catch (error) {
      if (error instanceof CommsError && error.status === 429) return;
      console.error('Ошибка автоответа', id, error.code || error.name);
    }
  }
  setImmediate(run);
}
