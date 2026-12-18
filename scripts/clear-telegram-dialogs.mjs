// Очистка переписки отключённого рабочего аккаунта внутри одной CRM после backup.mjs verify.
// Предпросмотр: node scripts/clear-telegram-dialogs.mjs tg_personal_<id>
// Для применения добавить --apply <отпечаток из предпросмотра>. Сеансы и сам Telegram не меняются.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

function requireClean(ok, reason) {
  if (!ok) throw new Error(reason);
}

function preview(db, channel) {
  requireClean(/^tg_personal_[1-9]\d{0,15}$/.test(channel), 'Нужен канал рабочего аккаунта');
  const links = db
    .prepare(
      `SELECT id,active FROM integration_links l WHERE kind='messaging' AND EXISTS (
    SELECT 1 FROM json_each(l.channels_json) j WHERE CASE WHEN j.type='text' THEN j.value ELSE j.value->>'code' END=?
  )`,
    )
    .all(channel);
  requireClean(links.length === 1 && !links[0].active, 'Нужно одно отключённое подключение этого канала');
  const link = links[0].id;
  const messages = db
    .prepare(
      `SELECT id,chat_id,inbox_lead_id,deal_id,conv_key FROM deal_communications
    WHERE integration_id=? AND channel=? AND kind='message' AND source='integration' ORDER BY id`,
    )
    .all(link, channel);
  const ids = JSON.stringify(messages.map(m => m.id));
  const leads = db
    .prepare(
      `SELECT id FROM inbox_leads l
    WHERE id IN (SELECT inbox_lead_id FROM deal_communications WHERE id IN (SELECT value FROM json_each(@ids)))
    AND l.status='pending' AND l.created_by IS NULL AND l.form_id IS NULL AND l.deal_id IS NULL
    AND l.contact_id IS NULL AND l.resolved_by IS NULL AND l.message='' AND l.repeats=0
    AND l.phone='' AND l.website='' AND l.email='' AND l.company_name='' AND l.title LIKE 'Сообщение:%'
    AND l.peer_key GLOB @prefix
    AND NOT EXISTS(SELECT 1 FROM deal_communications c WHERE c.inbox_lead_id=l.id
      AND c.id NOT IN (SELECT value FROM json_each(@ids)))
    AND NOT EXISTS(SELECT 1 FROM api_idempotency WHERE lead_id=l.id) ORDER BY l.id`,
    )
    .pluck()
    .all({ ids, prefix: link + ':' + channel + ':tg@*' });
  const rooms = [...new Set(messages.map(m => m.chat_id).filter(Boolean))];
  const dialogs = db
    .prepare('SELECT count(*) FROM comms_chats WHERE channel=? AND integration_id=?')
    .pluck()
    .get(channel, link);
  const other = db
    .prepare('SELECT count(*) FROM comms_chats WHERE channel<>? OR integration_id<>?')
    .pluck()
    .get(channel, link);
  const dealMessages = messages.filter(m => m.deal_id).length;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([channel, link, messages, leads]))
    .digest('hex');
  return {
    ids,
    leads: JSON.stringify(leads),
    rooms: JSON.stringify(rooms),
    report: {
      dialogs,
      other,
      messages: messages.length,
      dealMessages,
      autoLeads: leads.length,
      rooms: rooms.length,
      fingerprint,
    },
  };
}

export function clearTelegramDialogs(db, channel, confirm) {
  const operation = db.transaction(() => {
    const { report, ids, leads, rooms } = preview(db, channel);
    if (confirm === undefined) return report;
    requireClean(confirm === report.fingerprint && report.messages > 0, 'Состав диалогов изменился или нет сообщений');
    requireClean(!report.dealMessages, 'Есть переписка в сделках');
    requireClean(db.pragma('foreign_keys', { simple: true }) === 1, 'Нужна проверка внешних ключей');
    // Не оставляем текст сообщений и заявки в очереди повторной отправки. Отбор по типу, каналу и ID.
    db.prepare(
      `DELETE FROM webhook_events WHERE
      (event_type IN ('message.send','telegram.read') AND json_extract(payload_json,'$.channel')=@channel
       AND json_extract(payload_json,'$.id') IN (SELECT value FROM json_each(@ids)))
      OR (event_type='lead.created' AND json_extract(payload_json,'$.id') IN (SELECT value FROM json_each(@leads))
        AND json_extract(payload_json,'$.source')=(SELECT source FROM inbox_leads WHERE id=json_extract(payload_json,'$.id')))`,
    ).run({ channel, ids, leads });
    const removed = db.prepare('DELETE FROM deal_communications WHERE id IN (SELECT value FROM json_each(?))').run(ids);
    requireClean(removed.changes === report.messages, 'Число сообщений изменилось');
    db.prepare(
      "DELETE FROM search_index WHERE entity_type='communication' AND entity_id IN (SELECT value FROM json_each(?))",
    ).run(ids);
    db.prepare(
      "DELETE FROM search_dirty WHERE entity_type='communication' AND entity_id IN (SELECT value FROM json_each(?))",
    ).run(ids);
    const removedLeads = db
      .prepare(
        `DELETE FROM inbox_leads WHERE id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS(SELECT 1 FROM deal_communications WHERE inbox_lead_id=inbox_leads.id)`,
      )
      .run(leads);
    const removedRooms = db
      .prepare(
        `DELETE FROM chat_rooms WHERE id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS(SELECT 1 FROM deal_communications WHERE chat_id=chat_rooms.id)`,
      )
      .run(rooms);
    requireClean(
      removedLeads.changes === report.autoLeads && removedRooms.changes === report.rooms,
      'Есть другие связанные записи',
    );
    const after = preview(db, channel).report;
    requireClean(!after.dialogs && !after.messages && report.other === after.other, 'Список диалогов не совпал');
    requireClean(!db.pragma('foreign_key_check').length, 'Нарушена целостность ссылок');
    return { removed: report, remaining: after.dialogs, other: after.other };
  });
  return confirm === undefined ? operation.deferred() : operation.immediate();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [channel, mode, confirm, ...rest] = process.argv.slice(2);
  requireClean(
    process.env.DATABASE_PATH &&
      !rest.length &&
      (mode === undefined || (mode === '--apply' && /^[a-f0-9]{64}$/.test(confirm))),
    'Проверьте параметры команды',
  );
  const db = new Database(process.env.DATABASE_PATH, { fileMustExist: true, readonly: !mode });
  try {
    db.pragma('foreign_keys=ON');
    console.log(JSON.stringify(clearTelegramDialogs(db, channel, confirm)));
  } finally {
    db.close();
  }
}
