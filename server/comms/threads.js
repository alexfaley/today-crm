// today CRM: разговор мессенджера по ключу thread. Ключ —
// непрозрачный HMAC тройки «подключение, канал, собеседник» (server/comms/thread-key.js), номер собеседника в адресе
// не ходит. Ключ хранится столбцом deal_communications.conv_key, разговор сделки находится
// по индексу idx_deal_communications_conv (deal_id, conv_key, id): привязка к контакту (server/comms/actions.js),
// страница истории окна чата (server/routes/deals.js), вкладки (server/comms/chat.js), «прочитано» и ответ из CRM,
// который гасит новые своего разговора, читают только строки своего разговора, а не всю переписку сделки
import { db } from '../core.js';

// вид ключа: base64url, 22 знака (thread-key.js); иное — 400 до поиска
export const THREAD = /^[A-Za-z0-9_-]{22}$/;

// строки разговора, свежие первыми: в порядке индекса, без сортировки. Условия — прежние условия разговора окна:
// сообщение из подключения, подключение не удалено, собеседник известен
// Почта: письма ящика подключения — тоже разговор окна чата (вкладка «Почта», ключ — ящик, mailConvKey
// в server/comms/mail.js); привязка к контакту руками — только у мессенджеров
const CONVERSATION_WHERE = `deal_id=@deal AND conv_key=@key AND kind IN ('message','email') AND source='integration'
    AND integration_id IS NOT NULL AND channel IS NOT NULL AND peer IS NOT NULL AND peer<>''`;
export const CONVERSATION_ROWS_SQL = `SELECT id,integration_id,channel,peer FROM deal_communications
  WHERE ${CONVERSATION_WHERE.replace("kind IN ('message','email')", "kind='message'")} ORDER BY id DESC`;
// есть ли разговор в сделке: одна строка индекса
export const CONVERSATION_EXISTS_SQL = `SELECT id FROM deal_communications WHERE ${CONVERSATION_WHERE}
  ORDER BY id DESC LIMIT 1`;

export const conversationExists = (dealId, thread) =>
  !!thread && !!db.prepare(CONVERSATION_EXISTS_SQL).get({ deal: dealId, key: thread });

// разговор сделки по ключу: подключение, канал, все написания собеседника в нём (входящее «+7 916 …» и исходящее
// «+7916…» — один разговор) и самая свежая его строка; нет такого — null. Читает все строки разговора: только для
// привязки к контакту (написания собеседника запоминаются в channel_peers)
export function conversationOf(dealId, thread) {
  if (!thread) return null;
  let found = null;
  for (const row of db.prepare(CONVERSATION_ROWS_SQL).iterate({ deal: dealId, key: thread })) {
    found ??= { id: row.id, integration_id: row.integration_id, channel: row.channel, peers: new Set() };
    found.peers.add(row.peer);
  }
  return found && { ...found, peers: [...found.peers] };
}

// страница истории одного разговора (окно чата): по индексу разговора (deal_id, conv_key, id) в его порядке
export const THREAD_PAGE_SQL = `SELECT c.*,u.name author,l.name link_name FROM deal_communications c
  LEFT JOIN users u ON u.id=c.user_id LEFT JOIN integration_links l ON l.id=c.integration_id
  WHERE c.deal_id=@deal AND c.conv_key=@key AND c.id<@before AND c.kind IN ('message','email')
    AND c.integration_id IS NOT NULL
  ORDER BY c.id DESC LIMIT @limit`;

// новые входящие разговора становятся прочитанными по индексу разговора; повтор не перезаписывает время
export const MARK_SEEN_SQL = `UPDATE deal_communications SET seen_at=CURRENT_TIMESTAMP
  WHERE deal_id=@deal AND conv_key=@key AND direction='incoming' AND seen_at IS NULL AND integration_id IS NOT NULL
  RETURNING id`;

// новые входящие разговора thread в сделке становятся прочитанными — для всех сотрудников сразу (счётчик общий).
// В транзакции вызывающего или сама по себе. Ответ — { count, id } (id — самая свежая отмеченная строка)
export function markThreadSeen(dealId, thread) {
  if (!thread) return { count: 0, id: null };
  const ids = db.prepare(MARK_SEEN_SQL).pluck().all({ deal: dealId, key: thread });
  return ids.length ? { count: ids.length, id: Math.max(...ids) } : { count: 0, id: null };
}
