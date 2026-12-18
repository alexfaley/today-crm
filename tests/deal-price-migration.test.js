// today CRM: бюджет сделки — колонка price. Старая база с deals.amount переезжает при старте:
// значения на месте, история и вебхуки пишут price, сохранённые настройки и фильтры переведены.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';

test('старая база: deals.amount становится price, настройки переведены', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deal-price-'));
  const oldDb = join(dir, 'legacy.db');
  try {
    const legacy = new Database(oldDb);
    legacy.exec(`
      CREATE TABLE pipelines (id INTEGER PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE stages (id INTEGER PRIMARY KEY, pipeline_id INTEGER NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '#dce7fb', sort_order INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'active' CHECK(kind IN ('active','won','lost')));
      CREATE TABLE deals (id INTEGER PRIMARY KEY, name TEXT NOT NULL, stage_id INTEGER NOT NULL REFERENCES stages(id), company_id INTEGER, contact_id INTEGER, owner_id INTEGER, amount INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', loss_reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT);
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO pipelines (id,name) VALUES (1,'Воронка');
      INSERT INTO stages (id,pipeline_id,name) VALUES (1,1,'Новая');
      INSERT INTO deals (id,name,stage_id,amount) VALUES (1,'Старая сделка',1,150000);
      INSERT INTO app_settings (key,value) VALUES ('deal_field_order','["amount","tags"]');
    `);
    legacy.close();

    const { createDb } = await import('../server/db.js');
    const db = createDb(oldDb);
    const columns = db
      .prepare('PRAGMA table_info(deals)')
      .all()
      .map(c => c.name);
    assert.ok(columns.includes('price') && !columns.includes('amount'));
    assert.equal(db.prepare('SELECT price FROM deals WHERE id=1').get().price, 150000);
    assert.equal(
      db.prepare("SELECT value FROM app_settings WHERE key='deal_field_order'").get().value,
      '["price","tags"]',
    );
    db.prepare("INSERT INTO users (id,name,email,password_hash) VALUES (1,'Админ','admin@example.test','x')").run();
    db.prepare("INSERT INTO deal_saved_filters (user_id,name,filter_json) VALUES (1,'Крупные',?)").run(
      JSON.stringify({ amountFrom: '100000', tags: [] }),
    );
    db.close();
    // повторный старт: фильтр со старыми ключами тоже переводится, повтор ничего не ломает
    const again = createDb(oldDb);
    assert.deepEqual(JSON.parse(again.prepare('SELECT filter_json FROM deal_saved_filters').get().filter_json), {
      tags: [],
      priceFrom: '100000',
    });
    // история и вебхук пишут price
    again.function('crm_actor', () => null);
    again.prepare('UPDATE deals SET price=? WHERE id=1').run(200000);
    assert.equal(
      again.prepare("SELECT new_value FROM deal_field_history WHERE deal_id=1 AND field='price'").get().new_value,
      '200000',
    );
    again.prepare("INSERT INTO deals (name,stage_id,price) VALUES ('Новая',1,5000)").run();
    const payload = JSON.parse(
      again.prepare("SELECT payload_json FROM webhook_events WHERE event_type='deal.created' ORDER BY id DESC").get()
        .payload_json,
    );
    assert.equal(payload.price, 5000);
    assert.ok(!('amount' in payload));
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
