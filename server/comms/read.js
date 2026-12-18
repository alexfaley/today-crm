// Отметка видимого разговора. Из браузера приходит только граница в CRM. Аккаунт, собеседника и номер
// сообщения Telegram берём из новых входящих, привязанных к этому подключению.
import { db } from '../core.js';
import { connectorHooks } from '../telegram-connector.js';

function queueRead(row) {
  const link = db
    .prepare(
      `SELECT w.id,w.url FROM integration_links l JOIN webhook_endpoints w ON w.id=l.webhook_endpoint_id
    WHERE l.id=? AND l.active=1 AND w.active=1 AND l.kind='messaging'`,
    )
    .get(row.integration_id);
  // только адрес своего моста: облако — edge, своя установка — контейнер коннектора (TODAY_CRM_TELEGRAM_HOOKS)
  const hooks = connectorHooks().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!link || !new RegExp(`^${hooks}/send/[a-f0-9-]{36}$`).test(link.url)) return;
  const payload = JSON.stringify({ id: row.id, channel: row.channel, external_id: row.external_id });
  // Внутреннее событие не входит в каталог подписок. Доставка только на подписанный адрес своего мостика.
  const event = db
    .prepare("INSERT INTO webhook_events(event_type,payload_json) VALUES ('telegram.read',?)")
    .run(payload).lastInsertRowid;
  db.prepare('INSERT INTO webhook_deliveries(endpoint_id,event_id) VALUES (?,?)').run(link.id, event);
}

export function markDisplayed({ lead, deal, chat, key, through }) {
  const where = chat
    ? "chat_id=@place AND kind='message'"
    : lead
      ? "inbox_lead_id=@place AND kind='message'"
      : "deal_id=@place AND kind IN ('message','email')";
  const scope = where + " AND conv_key=@key AND source='integration' AND integration_id IS NOT NULL";
  const args = { place: chat || lead || deal, key, through };
  return db.transaction(() => {
    if (!db.prepare('SELECT id FROM deal_communications WHERE id=@through AND ' + scope).get(args)) return null;
    const rows = db
      .prepare(
        `UPDATE deal_communications SET seen_at=CURRENT_TIMESTAMP
      WHERE ${scope} AND id<=@through AND seen_at IS NULL AND direction='incoming'
      RETURNING id,channel,external_id,integration_id`,
      )
      .all(args);
    let id = null;
    const latest = new Map();
    for (const row of rows) {
      id = Math.max(id, row.id);
      if (process.env.TODAY_CRM_TELEGRAM_PORTAL !== '1' || !/^tg_personal(?:_\d+)?$/.test(row.channel)) continue;
      const match = /^(tg@([1-9]\d{0,15})\.[gs]?[1-9]\d{0,15}):([1-9]\d{0,9})$/.exec(row.external_id);
      if (!match || (row.channel !== 'tg_personal' && row.channel !== 'tg_personal_' + match[2])) continue;
      const number = Number(match[3]);
      if (number <= 2147483647 && number > (latest.get(match[1])?.number || 0)) latest.set(match[1], { number, row });
    }
    for (const entry of latest.values()) queueRead(entry.row);
    return { id, count: rows.length };
  })();
}
