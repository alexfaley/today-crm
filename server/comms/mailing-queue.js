import { db } from '../core.js';
import { publicDemo } from '../env.js';
import { isWriting } from '../write-state.js';
import { can, maySendMessage, mayStartComms, MAY_USE_MESSENGER_SQL } from '../access/policy.js';
import { MAX_TEXT, enqueue, deliverSoon } from './actions.js';
import { CommsError } from './errors.js';
import { channelsOf } from './links.js';
import { reserveMessages } from './limits.js';
import { publishComms } from './live.js';
import { recipientsQuery, describeRecipients, sqlTime } from './mailing-recipients.js';

const DAY = 86400000;
export const ACCOUNT_SQL = `SELECT l.id,l.name,l.channels_json,l.webhook_endpoint_id,${MAY_USE_MESSENGER_SQL} can_send,
  (l.active=1 AND w.active=1 AND EXISTS(SELECT 1 FROM json_each(w.events_json) WHERE value='message.send')) connected
  FROM integration_links l LEFT JOIN webhook_endpoints w ON w.id=l.webhook_endpoint_id WHERE l.kind='messaging'`;
export const accountFor = (user, mailing) =>
  db.prepare(ACCOUNT_SQL + ' AND l.id=@id').get({ user, id: mailing.integration_id });
export const DUE_SQL = "SELECT * FROM mailings WHERE state='running' AND next_ms<=? ORDER BY next_ms,id LIMIT 1";
export const NEXT_SQL = `SELECT seq,deal_id,contact_id,conv_key,message_id,sent_ms FROM mailing_recipients
  WHERE mailing_id=? AND status=? ORDER BY seq LIMIT 1`;
const INSERT_SQL = `INSERT INTO deal_communications
  (deal_id,user_id,kind,direction,subject,body,created_at,source,integration_id,channel,peer,conv_key,contact_id,status,seen_at)
  VALUES (@deal_id,@creator_id,'message','outgoing','mailing',@body,@at,'integration',@integration_id,@channel,@peer,
    @conv_key,@contact_id,'pending',@at)`;

// Москва, UTC+3. Интервал может пересекать полночь, правая граница не включена.
function nextWindow(mailing, now) {
  const local = (now + 3 * 3600000) % DAY;
  const time = value => Number(value.slice(0, 2)) * 3600000 + Number(value.slice(3)) * 60000;
  const from = time(mailing.start_time),
    to = time(mailing.end_time);
  const inside = from < to ? local >= from && local < to : local >= from || local < to;
  return inside ? now : now + ((from - local + DAY) % DAY);
}

function dispatch(now) {
  const mailing = db.prepare(DUE_SQL).get(now);
  if (!mailing) return;
  const { id, channel, integration_id, creator_id } = mailing;
  const pause = reason => {
    db.prepare("UPDATE mailings SET state='paused',reason=? WHERE id=?").run(reason, id);
  };
  const wait = (reason, ms) => {
    db.prepare('UPDATE mailings SET reason=?,next_ms=? WHERE id=?').run(reason, ms, id);
  };
  const user = db.prepare('SELECT id,email,name FROM users WHERE id=?').get(creator_id);
  const req = { user };
  const account = accountFor(creator_id, mailing);
  if (!user || !can(req, 'settings.integrations') || !mayStartComms(req) || !maySendMessage(req) || !account?.can_send)
    return pause('access');
  const current = channelsOf(account).find(item => item.code === channel);
  if (current?.status === 'reauth') return pause('reauth');
  // Как в visibleChannels: два пропущенных сигнала. У старых мостиков статуса не было.
  if (
    !account.connected ||
    !current ||
    current.status === 'offline' ||
    (current.status === 'online' && now - Date.parse(current.status_at.replace(' ', 'T') + 'Z') >= 600000)
  )
    return pause('offline');
  const next = db.prepare(NEXT_SQL);
  const pending = next.get(id, 'pending');
  // До ответа мостика не начинаем следующую доставку. Итог пишет триггер ленты, в том числе
  // при окончательной ошибке вебхука. Удалённое сообщение повторно не отправляем.
  if (pending) {
    if (!pending.message_id)
      db.prepare("UPDATE mailing_recipients SET status='failed' WHERE mailing_id=? AND seq=?").run(id, pending.seq);
    else if (now - pending.sent_ms >= 1800000) return pause('timeout');
    else return wait('pending', now + 5000);
    return;
  }
  const recipient = next.get(id, 'waiting');
  if (!recipient) {
    db.prepare("UPDATE mailings SET state='done',reason=NULL WHERE id=?").run(id);
    return;
  }
  const window = nextWindow(mailing, now);
  if (window !== now) return wait('hours', window);
  const { sql, params } = recipientsQuery(req, mailing, now, recipient);
  const row = db.prepare(sql).get(params);
  const skip = () => {
    wait(null, now);
    db.prepare("UPDATE mailing_recipients SET status='skipped' WHERE mailing_id=? AND seq=?").run(id, recipient.seq);
  };
  if (!row) return skip();
  const [detail] = describeRecipients(req, [recipient]);
  const values = { имя: detail.contact_name, менеджер: user.name, сделка: row.deal_name };
  const body = mailing.text.replace(/\{(имя|менеджер|сделка)\}/gu, (_, key) => values[key] || '').trim();
  if (!body || body.length > MAX_TEXT) return skip();
  try {
    reserveMessages(db, integration_id, 1, new Date(now));
  } catch (error) {
    if (!(error instanceof CommsError && error.status === 429)) throw error;
    const midnight = now + DAY - ((now + 3 * 3600000) % DAY);
    return wait('limit', nextWindow(mailing, midnight));
  }
  const message = Number(
    db.prepare(INSERT_SQL).run({ ...row, creator_id, channel, integration_id, body, at: sqlTime(now) }).lastInsertRowid,
  );
  const event = enqueue(
    'message.send',
    {
      id: message,
      channel,
      to: row.peer,
      text: body,
      manager: user,
      deal_id: row.deal_id,
      reply_to: null,
      attachments: [],
    },
    account.webhook_endpoint_id,
  );
  db.prepare(
    "UPDATE mailing_recipients SET status='pending',message_id=?,event_id=?,sent_ms=? WHERE mailing_id=? AND seq=?",
  ).run(message, event, now, id, recipient.seq);
  wait(null, now + mailing.pause_sec * 1000 + Math.floor(Math.random() * 10001));
  return { event, message, deal: row.deal_id };
}

// Выбор одной строки, проверка, резерв, сообщение, вебхук и шаг очереди — одна транзакция.
// Даже два процесса не заберут одну строку. Уведомляем чат только после фиксации.
export function mailingTick(at = new Date()) {
  if (publicDemo() || isWriting() || !db.open) return;
  const result = db.transaction(dispatch).immediate(at.getTime());
  if (!result) return;
  publishComms({ what: 'new', communication_id: result.message, deal_id: result.deal });
  deliverSoon(result.event);
  return result.message;
}

export function startMailings() {
  setInterval(() => {
    try {
      mailingTick();
    } catch (error) {
      console.error('Ошибка рассылки', error.code || error.name);
    }
  }, 1000).unref();
}
