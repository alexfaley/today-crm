// В очереди храним ключ разговора, но не адрес клиента. Адрес берём заново из входящего
// сообщения непосредственно перед отправкой. При удалении сделки история остаётся без ссылки.
export const MAILING_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mailing_optouts (
    contact_id INTEGER PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS mailings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    integration_id INTEGER REFERENCES integration_links(id) ON DELETE SET NULL,
    channel TEXT NOT NULL,
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    filters TEXT NOT NULL,
    pause_sec INTEGER NOT NULL CHECK(pause_sec>=20),
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','running','paused','done','stopped')),
    reason TEXT,
    next_ms INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    sent INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    streak INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_mailings_creator ON mailings(creator_id,id);
  CREATE INDEX IF NOT EXISTS idx_mailings_link ON mailings(integration_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_mailings_running ON mailings(integration_id,channel) WHERE state='running';
  CREATE INDEX IF NOT EXISTS idx_mailings_due ON mailings(state,next_ms,id);
  CREATE TABLE IF NOT EXISTS mailing_recipients (
    mailing_id INTEGER NOT NULL REFERENCES mailings(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL,
    conv_key TEXT NOT NULL,
    contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','pending','sent','failed','skipped')),
    message_id INTEGER UNIQUE REFERENCES deal_communications(id) ON DELETE SET NULL,
    event_id INTEGER UNIQUE REFERENCES webhook_events(id) ON DELETE SET NULL,
    sent_ms INTEGER,
    PRIMARY KEY(mailing_id,seq),
    UNIQUE(mailing_id,conv_key)
  );
  CREATE INDEX IF NOT EXISTS idx_mailing_deal ON mailing_recipients(deal_id);
  CREATE INDEX IF NOT EXISTS idx_mailing_queue ON mailing_recipients(mailing_id,status,seq);
  CREATE INDEX IF NOT EXISTS idx_mailing_client ON mailing_recipients(contact_id,sent_ms);
  CREATE INDEX IF NOT EXISTS idx_mailing_chat ON mailing_recipients(conv_key,sent_ms);
  CREATE INDEX IF NOT EXISTS idx_mailing_account ON comms_chats(integration_id,channel,last_id) WHERE place>0;

  -- Мостик присылает итог и после паузы или остановки. Счётчики и результат меняются
  -- вместе с лентой, даже когда очередь не работает. Повтор из чата не добавляет получателя.
  CREATE TRIGGER IF NOT EXISTS mailing_delivery AFTER UPDATE OF status ON webhook_deliveries
    WHEN NEW.status='failed' BEGIN
      UPDATE deal_communications SET status='failed',error_text='Не удалось доставить сообщение мостику'
        WHERE id=(SELECT message_id FROM mailing_recipients WHERE event_id=NEW.event_id) AND status='pending';
    END;
  CREATE TRIGGER IF NOT EXISTS mailing_message AFTER UPDATE OF status ON deal_communications
    WHEN NEW.subject='mailing' AND OLD.status IS NOT NEW.status BEGIN
      UPDATE mailing_recipients SET status=CASE WHEN NEW.status IN ('sent','read','delivered') THEN 'sent'
        ELSE NEW.status END WHERE message_id=NEW.id;
    END;
  CREATE TRIGGER IF NOT EXISTS mailing_result AFTER UPDATE OF status ON mailing_recipients
    WHEN NEW.status<>OLD.status BEGIN
      UPDATE mailings SET
        sent=sent+(NEW.status='sent')-(OLD.status='sent'),
        errors=errors+(NEW.status='failed')-(OLD.status='failed'),
        skipped=skipped+(NEW.status='skipped'),
        streak=CASE WHEN NEW.status='failed' THEN streak+1 WHEN NEW.status='sent' THEN 0 ELSE streak END
        WHERE id=NEW.mailing_id;
      UPDATE mailings SET state=CASE WHEN streak>=5 THEN 'paused' ELSE 'done' END,
        reason=CASE WHEN streak>=5 THEN 'errors' END
        WHERE id=NEW.mailing_id AND state='running' AND (streak>=5 OR sent+errors+skipped=total);
    END;`;
