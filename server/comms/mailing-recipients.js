// Отбор и повторная проверка перед отправкой используют одно условие для входящего.
// Ни адрес, ни список разговоров от браузера не принимаются.
import { db } from '../core.js';
import { dealScopeSql, entityScopeSql, visibilityOf } from '../access/policy.js';
import { presentAll } from '../access/present.js';

export const MAX_RECIPIENTS = 2000;
const DAY = 86400000;
export const sqlTime = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const incoming = `SELECT i.id FROM deal_communications i INDEXED BY idx_deal_communications_conv
  WHERE i.deal_id=t.place AND i.conv_key=t.conv_key AND i.integration_id=t.integration_id AND i.channel=t.channel
  AND i.kind='message' AND i.source='integration' AND i.direction='incoming' AND i.peer<>''
  ORDER BY i.id DESC LIMIT 1`;
const contact = 'COALESCE(m.contact_id,last.contact_id,d.contact_id)';
const chat = `CROSS JOIN deals d ON d.id=t.place
  CROSS JOIN deal_communications last ON last.id=t.last_id`;

// В карточке можно отказаться и до первого ответа клиента.
export const OPT_OUT_SQL = `SELECT c.id,c.name contact_name,o.contact_id IS NOT NULL blocked
  FROM comms_chats t ${chat} LEFT JOIN deal_communications m ON m.id=(${incoming})
  JOIN contacts c ON c.id=${contact} AND c.deleted_at IS NULL
  LEFT JOIN mailing_optouts o ON o.contact_id=c.id
  WHERE t.place=@deal AND t.conv_key=@thread AND d.deleted_at IS NULL`;

// При отправке повторяем только обязательные условия. Смена этапа или тега после
// старта не меняет состав, а отзыв прав, смена контакта или отказ клиента действуют сразу.
export function recipientsQuery(req, mailing, now, recipient = null) {
  const scope = dealScopeSql(req, 'd');
  const f = recipient ? {} : JSON.parse(mailing.filters);
  const owner = f.owner_id || (visibilityOf(req)?.deals === 'own' ? req.user.id : null);
  const params = { ...scope.params, link: mailing.integration_id, channel: mailing.channel, since: now - DAY };
  const where = [
    't.place>0',
    't.integration_id=@link',
    't.channel=@channel',
    "m.peer NOT GLOB 'tg@*.[gs][0-9]*'",
    'd.deleted_at IS NULL',
    scope.sql,
    `NOT EXISTS(SELECT 1 FROM mailing_optouts WHERE contact_id=${contact})`,
    `NOT EXISTS(SELECT 1 FROM mailing_recipients r WHERE r.conv_key=t.conv_key AND r.sent_ms>@since AND r.status IN ('pending','sent'))`,
    `NOT EXISTS(SELECT 1 FROM mailing_recipients r WHERE r.contact_id=${contact} AND r.sent_ms>@since AND r.status IN ('pending','sent'))`,
  ];
  if (recipient) {
    where.push('t.place=@deal', 't.conv_key=@thread', `${contact} IS @contact`);
    Object.assign(params, { deal: recipient.deal_id, thread: recipient.conv_key, contact: recipient.contact_id });
  } else {
    where.push('t.last_id<@before');
    Object.assign(params, { before: Number.MAX_SAFE_INTEGER, cap: MAX_RECIPIENTS });
    if (owner) {
      where.push('t.owner_id=@owner');
      params.owner = owner;
    }
    if (f.pipeline_id) {
      where.push('EXISTS(SELECT 1 FROM stages s WHERE s.id=d.stage_id AND s.pipeline_id=@pipeline)');
      params.pipeline = f.pipeline_id;
    }
    if (f.stage_id) {
      where.push('d.stage_id=@stage');
      params.stage = f.stage_id;
    }
    if (f.tag) {
      where.push('has_entity_tag(d.tags,@tag)');
      params.tag = f.tag;
    }
    if (f.min_days != null) {
      where.push('last.created_at<=@older');
      params.older = sqlTime(now - f.min_days * DAY);
    }
    if (f.max_days != null) {
      where.push('last.created_at>=@newer');
      params.newer = sqlTime(now - f.max_days * DAY);
    }
  }
  const index = recipient ? 'sqlite_autoindex_comms_chats_1' : owner ? 'idx_comms_chats_owner' : 'idx_mailing_account';
  const sql = `SELECT t.place deal_id,t.conv_key,t.last_id,${contact} contact_id${recipient ? ',m.peer,d.name deal_name' : ''}
    FROM comms_chats t INDEXED BY ${index} ${chat}
    CROSS JOIN deal_communications m ON m.id=(${incoming})
    WHERE ${where.join(' AND ')} ${recipient ? '' : 'ORDER BY t.last_id DESC LIMIT @cap'}`;
  return { sql, params };
}

export function selectRecipients(req, mailing, now) {
  const { sql, params } = recipientsQuery(req, mailing, now);
  const statement = db.prepare(sql);
  const chats = new Set(),
    contacts = new Set(),
    rows = [];
  // Один собеседник бывает в нескольких сделках, один контакт — в нескольких чатах.
  // Дубли не занимают места. Останавливаем сам курсор, как только набрали предел.
  for (;;) {
    let read = 0;
    for (const row of statement.iterate(params)) {
      read++;
      params.before = row.last_id;
      if (chats.has(row.conv_key) || contacts.has(row.contact_id)) continue;
      chats.add(row.conv_key);
      if (row.contact_id) contacts.add(row.contact_id);
      rows.push(row);
      if (rows.length === MAX_RECIPIENTS) return rows;
    }
    if (read < MAX_RECIPIENTS) return rows;
  }
}

// Имена не сохраняем в очереди. Невидимая теперь сделка не раскрывает ни номера, ни названия.
export function describeRecipients(req, rows) {
  const deal = dealScopeSql(req, 'd'),
    ct = entityScopeSql(req, 'contact', 'c');
  const details = db
    .prepare(
      `SELECT d.name deal_name,d.id deal_id,c.name contact_name
    FROM json_each(@rows) r LEFT JOIN deals d ON d.id=json_extract(r.value,'$.deal_id') AND d.deleted_at IS NULL AND ${deal.sql}
    LEFT JOIN contacts c ON d.id IS NOT NULL AND c.id=json_extract(r.value,'$.contact_id') AND c.deleted_at IS NULL AND ${ct.sql}
    ORDER BY r.key`,
    )
    .all({ ...deal.params, ...ct.params, rows: JSON.stringify(rows) });
  return presentAll(req, 'deal', details).map((row, i) => ({ ...row, status: rows[i].status }));
}
