// today CRM: список разговоров мессенджеров для раздела «Диалоги» (server/comms/chat-list.js). Разговор — собеседник
// одного подключения в одной сделке или заявке «Входящих» (ключ conv_key, server/comms/thread-key.js). Список «последние
// разговоры по всем сделкам» из самой ленты deal_communications не собрать без перебора всей таблицы, поэтому у каждого
// разговора своя строка в comms_chats: номер последнего сообщения, ждёт ли клиент ответа, число новых и ответственный
// сделки (owner_id): вкладка «Мои» и сотрудник, которому видны только свои сделки, идут по индексу своих разговоров,
// а не листают чужие. Ответственного обновляет триггер на deals.
// Строку ведёт сама база триггерами на deal_communications: ни одно место записи (мостик, «Написать», принятие заявки,
// отметка «прочитано», очистка корзины, загрузчики) о списке не знает и забыть его обновить не может.
// Сторож — tests/comms-chat-list.test.js: после любых действий список равен пересчёту с нуля.

// место разговора одним числом: сделка — её номер, заявка — минус её номер, самостоятельный диалог — 0 и уникальный conv_key
const place = row => `COALESCE(${row}.deal_id, -${row}.inbox_lead_id, 0)`;
// строка ленты — сообщение разговора мессенджера (почта и звонки в «Диалоги» не входят)
const chatRow = row => `${row}.kind='message' AND ${row}.source='integration' AND ${row}.integration_id IS NOT NULL
  AND ${row}.conv_key IS NOT NULL AND ${row}.channel IS NOT NULL AND ${row}.peer IS NOT NULL AND ${row}.peer<>''`;
const unseen = row => `(${row}.direction='incoming' AND ${row}.seen_at IS NULL)`;

// сообщение появилось в разговоре: разговор создаётся или получает новое последнее сообщение
const add = row => `
  INSERT INTO comms_chats (place,conv_key,integration_id,channel,last_id,waiting,unseen,owner_id)
  VALUES (${place(row)},${row}.conv_key,${row}.integration_id,${row}.channel,${row}.id,${row}.direction='incoming',
    ${unseen(row)},(SELECT d.owner_id FROM deals d WHERE d.id=${row}.deal_id))
  ON CONFLICT(place,conv_key) DO UPDATE SET
    owner_id=excluded.owner_id,
    integration_id=CASE WHEN excluded.last_id>=last_id THEN excluded.integration_id ELSE integration_id END,
    channel=CASE WHEN excluded.last_id>=last_id THEN excluded.channel ELSE channel END,
    waiting=CASE WHEN excluded.last_id>=last_id THEN excluded.waiting ELSE waiting END,
    unseen=unseen+excluded.unseen,
    last_id=MAX(last_id,excluded.last_id);`;
// сообщения, оставшиеся в разговоре строки row (сама строка к этому времени удалена или уже в другом месте)
const rest = row => `SELECT MAX(c.id) FROM deal_communications c
  WHERE ((${row}.deal_id IS NOT NULL AND c.deal_id=${row}.deal_id)
      OR (${row}.chat_id IS NOT NULL AND c.chat_id=${row}.chat_id) OR (${row}.inbox_lead_id IS NOT NULL AND c.inbox_lead_id=${row}.inbox_lead_id))
    AND c.conv_key=${row}.conv_key AND ${chatRow('c')}`;
// сообщение ушло из разговора: новых меньше; ушло последнее — последним становится предыдущее, пустой разговор исчезает
const drop = row => `
  UPDATE comms_chats SET unseen=MAX(unseen-${unseen(row)},0) WHERE place=${place(row)} AND conv_key=${row}.conv_key;
  DELETE FROM comms_chats WHERE place=${place(row)} AND conv_key=${row}.conv_key AND last_id=${row}.id
    AND (${rest(row)}) IS NULL;
  UPDATE comms_chats SET (last_id,waiting)=(SELECT c.id,c.direction='incoming' FROM deal_communications c
      WHERE c.id=(${rest(row)}))
    WHERE place=${place(row)} AND conv_key=${row}.conv_key AND last_id=${row}.id;`;

const moved = `OLD.deal_id IS NOT NEW.deal_id OR OLD.chat_id IS NOT NEW.chat_id OR OLD.inbox_lead_id IS NOT NEW.inbox_lead_id
  OR OLD.conv_key IS NOT NEW.conv_key OR OLD.integration_id IS NOT NEW.integration_id`;

export const CHAT_REGISTRY_SQL = `
  CREATE TABLE IF NOT EXISTS comms_chats (
    place INTEGER NOT NULL,
    conv_key TEXT NOT NULL,
    integration_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    last_id INTEGER NOT NULL,
    waiting INTEGER NOT NULL CHECK(waiting IN (0,1)),
    unseen INTEGER NOT NULL DEFAULT 0,
    owner_id INTEGER,
    PRIMARY KEY (place, conv_key)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_comms_chats_last ON comms_chats(last_id);
  CREATE INDEX IF NOT EXISTS idx_comms_chats_conv ON comms_chats(conv_key);
  CREATE INDEX IF NOT EXISTS idx_comms_chats_waiting ON comms_chats(last_id) WHERE waiting=1;
  CREATE INDEX IF NOT EXISTS idx_comms_chats_channel ON comms_chats(channel, last_id);
  CREATE INDEX IF NOT EXISTS idx_comms_chats_channel_waiting ON comms_chats(channel, last_id) WHERE waiting=1;
  CREATE INDEX IF NOT EXISTS idx_comms_chats_owner ON comms_chats(owner_id, last_id);
  CREATE INDEX IF NOT EXISTS idx_comms_chats_leads ON comms_chats(last_id) WHERE place<=0;
  CREATE TRIGGER IF NOT EXISTS comms_chats_owner AFTER UPDATE OF owner_id ON deals
    WHEN OLD.owner_id IS NOT NEW.owner_id BEGIN
      UPDATE comms_chats SET owner_id=NEW.owner_id WHERE place=NEW.id;
    END;
  CREATE TRIGGER IF NOT EXISTS comms_chats_insert AFTER INSERT ON deal_communications
    WHEN ${chatRow('NEW')} BEGIN ${add('NEW')} END;
  CREATE TRIGGER IF NOT EXISTS comms_chats_seen AFTER UPDATE OF seen_at ON deal_communications
    WHEN ${chatRow('NEW')} AND NEW.direction='incoming' AND (OLD.seen_at IS NULL)<>(NEW.seen_at IS NULL) BEGIN
      UPDATE comms_chats SET unseen=MAX(unseen+(NEW.seen_at IS NULL)-(OLD.seen_at IS NULL),0)
        WHERE place=${place('NEW')} AND conv_key=NEW.conv_key;
    END;
  CREATE TRIGGER IF NOT EXISTS comms_chats_move_out
    AFTER UPDATE OF deal_id,inbox_lead_id,chat_id,conv_key,integration_id ON deal_communications
    WHEN (${moved}) AND ${chatRow('OLD')} BEGIN ${drop('OLD')} END;
  CREATE TRIGGER IF NOT EXISTS comms_chats_move_in
    AFTER UPDATE OF deal_id,inbox_lead_id,chat_id,conv_key,integration_id ON deal_communications
    WHEN (${moved}) AND ${chatRow('NEW')} BEGIN ${add('NEW')} END;
  CREATE TRIGGER IF NOT EXISTS comms_chats_delete AFTER DELETE ON deal_communications
    WHEN ${chatRow('OLD')} BEGIN ${drop('OLD')} END;`;

// список с нуля по всей ленте: один раз при появлении таблицы и в стороже. У строки с MAX(id) SQLite берёт и остальные
// столбцы без агрегата (подключение, канал, направление) — из того же последнего сообщения
export const CHAT_REBUILD_SQL = `SELECT ${place('c')} place,c.conv_key,c.integration_id,c.channel,MAX(c.id) last_id,
    c.direction='incoming' waiting,SUM(${unseen('c')}) unseen,
    (SELECT d.owner_id FROM deals d WHERE d.id=c.deal_id) owner_id
  FROM deal_communications c WHERE ${chatRow('c')} GROUP BY 1,2`;

const TRIGGERS = ['insert', 'seen', 'move_out', 'move_in', 'delete', 'owner'];

export function createChatRegistry(db) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='comms_chats'").get();
  // список прежнего вида (без ответственного) собирается заново: это производные данные, первичные — лента
  const stale =
    table &&
    !db
      .prepare('PRAGMA table_info(comms_chats)')
      .all()
      .some(column => column.name === 'owner_id');
  if (stale)
    db.exec(TRIGGERS.map(name => `DROP TRIGGER IF EXISTS comms_chats_${name};`).join('') + 'DROP TABLE comms_chats;');
  db.exec(CHAT_REGISTRY_SQL);
  if (!table || stale)
    db.exec(
      `INSERT INTO comms_chats (place,conv_key,integration_id,channel,last_id,waiting,unseen,owner_id) ${CHAT_REBUILD_SQL}`,
    );
}
