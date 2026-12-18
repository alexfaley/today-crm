// В общем поиске CRM нет заявок. Отдельный индекс хранит только слова и номера заявок,
// без копии текста. Триггеры работают и при записи в обход сервера, без функций JavaScript.
const fields = ['title', 'contact_name', 'company_name'];
const values = prefix => fields.map(key => `replace(replace(${prefix}${key},'ё','е'),'Ё','Е')`).join(',');

export function createChatLeadIndex(db) {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chat_rooms_fts USING fts5(contact_name,content='',contentless_delete=1);
    CREATE TRIGGER IF NOT EXISTS chat_rooms_insert AFTER INSERT ON chat_rooms BEGIN
      INSERT INTO chat_rooms_fts(rowid,contact_name) VALUES(NEW.id,replace(replace(NEW.contact_name,'ё','е'),'Ё','Е'));
    END;
    CREATE TRIGGER IF NOT EXISTS chat_rooms_delete AFTER DELETE ON chat_rooms BEGIN
      DELETE FROM chat_rooms_fts WHERE rowid=OLD.id;
    END;`);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_leads_fts'").get()) return;
  const insert = `INSERT INTO chat_leads_fts(rowid,title,contact_name,company_name)`;
  const add = `${insert} VALUES (NEW.id,${values('NEW.')});`;
  const remove = 'DELETE FROM chat_leads_fts WHERE rowid=OLD.id;';
  db.transaction(() => {
    db.exec(`CREATE VIRTUAL TABLE chat_leads_fts USING fts5(title,contact_name,company_name,
        content='',contentless_delete=1);
      ${insert} SELECT id,${values('')} FROM inbox_leads;
      CREATE TRIGGER chat_leads_insert AFTER INSERT ON inbox_leads BEGIN ${add} END;
      CREATE TRIGGER chat_leads_update AFTER UPDATE OF title,contact_name,company_name ON inbox_leads
        BEGIN ${remove} ${add} END;
      CREATE TRIGGER chat_leads_delete AFTER DELETE ON inbox_leads BEGIN ${remove} END;`);
  })();
}
