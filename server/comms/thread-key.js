// Ключ разговора мессенджера: одно подключение, один канал, один собеседник → непрозрачная
// строка. Браузер собирает по нему окно переписки и по нему же просит привязать разговор к контакту: номер или ник
// собеседника сотруднику без see.contact_details не отдаётся («скрыто»), а два скрытых собеседника — два разных
// разговора. Ключ — HMAC-SHA256 тройки на своём секрете CRM (comms_thread_secret в app_settings), обрезанный:
// по ключу номер не подобрать даже перебором всех номеров. Номер собеседника в ключе — цифрами (peerPhones):
// входящее «+7 916 123-45-67» и исходящее «+79161234567» — один разговор. Базу для секрета называет тот, кто её
// открыл (useThreadSecret): модуль берёт present.js, а core.js сам берёт present.js
import { createHmac, randomBytes } from 'node:crypto';
import { phoneKeys } from '../duplicates.js';

// у Telegram собеседник — номер пользователя, а не телефон (похожие на телефон цифры дали бы чужой контакт),
// у почты — адрес. Телефон в них — только явный, с «+»
const NOT_PHONE_CHANNELS = new Set(['telegram', 'email']);
export const peerPhones = (channel, peer) => {
  const text = String(peer || '').trim();
  if (!text) return [];
  if (channel && NOT_PHONE_CHANNELS.has(channel) && !text.startsWith('+')) return [];
  // суффикс мостика WhatsApp («79161234567@c.us») к номеру не относится
  return phoneKeys(text.replace(/@[\w.-]+$/, ''));
};
// собеседник в ключе: телефон цифрами, иначе ник как есть
const peerIdentity = (channel, peer) => {
  const [phone] = peerPhones(channel, peer);
  return phone ? 'phone:' + phone : String(peer).trim();
};

// секрет создаёт подготовка базы в основном процессе (createDb → createThreadSecret); потоки отчёта и поиска
// открывают базу только для чтения и его только читают
const SECRET_SQL = "SELECT value FROM app_settings WHERE key='comms_thread_secret'";
export function createThreadSecret(db) {
  db.prepare("INSERT OR IGNORE INTO app_settings (key,value) VALUES ('comms_thread_secret',?)").run(
    randomBytes(32).toString('hex'),
  );
}
let read = () => null;
let secret = null;
// база, из которой берётся секрет: core.js — своя, потоки отчёта и поиска — своя только для чтения
export function useThreadSecret(db) {
  read = () => db.prepare(SECRET_SQL).pluck().get();
  secret = null;
}

const keyWith = (key, link, channel, peer) =>
  link == null || !channel || !peer || !key
    ? null
    : createHmac('sha256', key)
        .update(`${link}\n${channel}\n${peerIdentity(channel, peer)}`)
        .digest('base64url')
        .slice(0, 22);

export function threadKey(link, channel, peer) {
  if (link == null || !channel || !peer) return null;
  secret ??= read() || null;
  return keyWith(secret, link, channel, peer);
}

// Ключ хранится столбцом deal_communications.conv_key: окно чата находит разговор по индексу
// (deal_id, conv_key, id) и читает только его строки. Пишут ключ все места записи сообщений подключения (мостик —
// server/comms/api.js, «Написать» — server/comms/actions.js); принятие заявки и привязка к контакту подключение, канал
// и собеседника не меняют. Ручные записи и загрузчики из amo (server/migration, tools/import) пишут строки без
// подключения: ключа у них нет. Старые строки заполняет перенос ниже — пачками по номеру строки, при подготовке базы
// один раз (отметка comms_conv_key_filled в app_settings); повтор берёт только строки без ключа
const FILL_PAGE_SQL = `SELECT id,integration_id,channel,peer FROM deal_communications
  WHERE id>@after AND conv_key IS NULL AND integration_id IS NOT NULL AND channel IS NOT NULL AND peer IS NOT NULL
    AND peer<>'' ORDER BY id LIMIT @batch`;
export function backfillConvKeys(db, { batch = 5000 } = {}) {
  const key = db.prepare(SECRET_SQL).pluck().get();
  if (!key) return 0;
  const page = db.prepare(FILL_PAGE_SQL);
  const write = db.prepare('UPDATE deal_communications SET conv_key=? WHERE id=?');
  let after = 0;
  let filled = 0;
  for (;;) {
    const rows = page.all({ after, batch });
    if (!rows.length) break;
    db.transaction(() => {
      for (const row of rows)
        filled += write.run(keyWith(key, row.integration_id, row.channel, row.peer), row.id).changes;
    })();
    after = rows.at(-1).id;
  }
  db.prepare("INSERT OR REPLACE INTO app_settings (key,value) VALUES ('comms_conv_key_filled','1')").run();
  return filled;
}
export function fillConvKeysOnce(db) {
  if (db.prepare("SELECT value FROM app_settings WHERE key='comms_conv_key_filled'").pluck().get() === '1') return;
  backfillConvKeys(db);
}
