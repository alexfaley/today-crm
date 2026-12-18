// Принятие заявки из звонка или сообщения. Звонки и сообщения заявки
// переходят в сделку той же транзакцией, что меняет статус заявки (server/routes/inbox.js); собеседник мессенджера
// запоминается в channel_peers за контактом сделки — следующее его сообщение resolveTarget (PEER_CONTACT_SQL) положит
// в сделку, а не в новую заявку. Отклонённая и восстановленная заявка свои записи держит при себе.
// Все запросы — по индексу idx_deal_communications_inbox (сторож tests/query-plans.test.js). Перенос — событие ждущим
// запросам (server/comms/live.js): окно заявки и сделки перечитывают переписку. Событие копит транзакция принятия
// (collectComms в server/routes/inbox.js) и раздаёт после неё.
// Заявка переполнения (server/comms/resolve.js, «много звонков подряд») собирает события многих собеседников: за
// контактом сделки запоминается только собеседник самой заявки (его ключ — peer_key заявки), остальные остаются
// незнакомыми и следующим сообщением снова приходят заявкой
import { peerKeyOf, peerPhones } from './resolve.js';

// первый собеседник мессенджера заявки: имя контакта, если других данных у заявки нет (Telegram без номера)
export const LEAD_PEER_SQL = `SELECT peer FROM deal_communications
  WHERE inbox_lead_id=@lead AND channel IS NOT NULL AND peer IS NOT NULL AND peer<>'' ORDER BY id LIMIT 1`;
// собеседники мессенджеров заявки (их немного: у обычной заявки — один)
export const LEAD_PEERS_SQL = `SELECT DISTINCT integration_id,channel,peer,contact_id FROM deal_communications
  WHERE inbox_lead_id=@lead AND integration_id IS NOT NULL AND channel IS NOT NULL AND peer IS NOT NULL AND peer<>''`;
// собеседник → контакт записи или сделки; уже известный собеседник остаётся за своим контактом
export const REMEMBER_PEER_SQL = `INSERT OR IGNORE INTO channel_peers (integration_id,channel,peer,contact_id)
  VALUES (@link,@channel,@peer,@contact)`;
// записи заявки — в сделку; seen_at не трогается: непрочитанное остаётся новым и в сделке
export const MOVE_TO_DEAL_SQL = `UPDATE deal_communications SET deal_id=@deal,inbox_lead_id=NULL,
  contact_id=COALESCE(contact_id,@contact) WHERE inbox_lead_id=@lead`;

export const leadPeer = (db, leadId) => db.prepare(LEAD_PEER_SQL).pluck().get({ lead: leadId }) ?? null;

// собеседники заявки за контактом: у заявки с ключом собеседника (peer_key) — только тот, чей ключ с ним совпадает
function rememberPeers(db, leadId, contactId) {
  const leadKey = db.prepare('SELECT peer_key FROM inbox_leads WHERE id=?').pluck().get(leadId) ?? null;
  for (const row of db.prepare(LEAD_PEERS_SQL).all({ lead: leadId })) {
    const contact = row.contact_id ?? contactId;
    if (contact == null) continue;
    const key = peerKeyOf({
      linkId: row.integration_id,
      channel: row.channel,
      peer: row.peer,
      phones: peerPhones(row.channel, row.peer),
    });
    if (leadKey != null && key !== leadKey) continue;
    db.prepare(REMEMBER_PEER_SQL).run({ link: row.integration_id, channel: row.channel, peer: row.peer, contact });
  }
}

// перенос записей заявки в сделку; вызывать внутри транзакции принятия, live — collectComms() этой транзакции
// (событие moved раздаётся после неё). Ответ — сколько записей перенесено
export function moveLeadComms(db, { leadId, dealId, contactId = null }, live = null) {
  rememberPeers(db, leadId, contactId);
  const moved = db.prepare(MOVE_TO_DEAL_SQL).run({ lead: leadId, deal: dealId, contact: contactId }).changes;
  if (moved) live?.collect({ what: 'moved', deal_id: dealId, inbox_lead_id: leadId });
  return moved;
}
