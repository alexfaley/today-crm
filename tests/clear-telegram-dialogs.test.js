import test from 'node:test';
import assert from 'node:assert/strict';
import { createDb } from '../server/db.js';
import { createSearchIndex } from '../server/search-index.js';
import { clearTelegramDialogs } from '../scripts/clear-telegram-dialogs.mjs';
test('Очистка отключённого Telegram удаляет только его сообщения и пустые автоматические заявки', t => {
  const db = createDb(':memory:');
  t.after(() => db.close());
  const search = createSearchIndex(db);
  const channel = 'tg_personal_25';
  db.prepare("INSERT INTO integration_links (id,name,kind,channels_json,active) VALUES(5,'CRM','messaging',?,0)").run(
    JSON.stringify([{ code: channel }]),
  );
  const pipe = db.prepare('SELECT id FROM pipelines LIMIT 1').pluck().get();
  const lead = (id, text = '') =>
    db
      .prepare(
        "INSERT INTO inbox_leads(id,pipeline_id,title,source,peer_key,message) VALUES (?,?, 'Сообщение: Гость','Telegram',?,?)",
      )
      .run(id, pipe, '5:' + channel + ':tg@25.' + id, text);
  lead(1);
  lead(2, 'Записано сотрудником');
  lead(3);
  const add = (id, code = channel) =>
    db
      .prepare(
        `INSERT INTO deal_communications(inbox_lead_id,kind,direction,body,source,integration_id,channel,peer,conv_key)
 VALUES (?,'message','incoming','Текст сообщения','integration',5,?,?,?)`,
      )
      .run(id, code, 'tg@25.' + id, code + id);
  add(1);
  add(2);
  add(3);
  add(3, 'telegram_55');
  db.prepare(
    "INSERT INTO chat_rooms(id,conv_key,peer_key,pipeline_id,title,contact_name,source) VALUES(1,'room','abc',?,'Группа','Группа','Telegram')",
  ).run(pipe);
  db.prepare(
    "INSERT INTO deal_communications(chat_id,kind,direction,body,source,integration_id,channel,peer,conv_key) VALUES (1,'message','incoming','Пример','integration',5,?,'tg@25.s10','room')",
  ).run(channel);
  search.refresh();
  const count = table =>
    db
      .prepare('SELECT count(*) FROM ' + table)
      .pluck()
      .get();
  const preview = () => clearTelegramDialogs(db, channel);
  const plan = preview();
  assert.equal(plan.dialogs, 4);
  assert.equal(plan.autoLeads, 1);
  assert.equal(plan.other, 1);
  assert.equal(count('deal_communications'), 5);
  db.exec('UPDATE integration_links SET active=1');
  assert.throws(() => clearTelegramDialogs(db, channel, plan.fingerprint), /отключённое/);
  db.exec('UPDATE integration_links SET active=0');
  add(1);
  assert.throws(() => clearTelegramDialogs(db, channel, plan.fingerprint), /изменился/);
  assert.equal(count('deal_communications'), 6);
  const result = clearTelegramDialogs(db, channel, preview().fingerprint);
  assert.equal(result.remaining, 0);
  assert.equal(count('comms_chats'), 1);
  assert.equal(count('chat_rooms'), 0);
  assert.equal(count('deal_communications'), 1);
  assert.equal(count('inbox_leads'), 2);
  assert.equal(db.prepare("SELECT count(*) FROM webhook_events WHERE event_type='lead.created'").pluck().get(), 2);
  assert.equal(db.prepare("SELECT count(*) FROM search_index WHERE entity_type='communication'").pluck().get(), 1);
  assert.equal(preview().messages, 0);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
