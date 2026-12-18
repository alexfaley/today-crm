// Звонки и переписка из интеграций: новые колонки deal_communications,
// deal_id необязателен (звонок живёт при заявке «Входящих» до её принятия), таблицы integration_links и channel_peers.
// Пересборка таблицы в server/db.js не должна терять строки, индексы и триггеры старой базы
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { createDb } from '../server/db.js';
import { SCHEMA } from '../server/schema.js';
import { dealParams } from '../src/deal-query.js';
import { cookieClient, openServer } from './api-harness.mjs';

const withFolder = run => {
  const folder = mkdtempSync(join(tmpdir(), 'today-crm-comms-'));
  try {
    return run(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

// база прежней версии: таблица из schema.js, колонки attachments_json и important, как их добавлял прежний запуск,
// свой триггер на таблице (как триггеры поиска) и строки переписки
function legacyDb(path) {
  const old = new Database(path);
  old.exec(SCHEMA);
  old.exec(`ALTER TABLE deal_communications ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE deal_communications ADD COLUMN important INTEGER NOT NULL DEFAULT 0 CHECK(important IN (0,1));
    CREATE TABLE comm_marks (comm_id INTEGER NOT NULL);
    CREATE TRIGGER trg_test_comm_mark AFTER INSERT ON deal_communications BEGIN
      INSERT INTO comm_marks (comm_id) VALUES (NEW.id);
    END;
    CREATE TABLE deal_comm_counts (deal_id INTEGER NOT NULL, n INTEGER NOT NULL);
    CREATE TRIGGER trg_test_deal_reads_comms AFTER INSERT ON deals BEGIN
      INSERT INTO deal_comm_counts (deal_id,n) SELECT NEW.id, COUNT(*) FROM deal_communications;
    END;
    CREATE VIEW v_test_comms AS SELECT deal_id, COUNT(*) n FROM deal_communications GROUP BY deal_id;
    INSERT INTO pipelines (id,name) VALUES (1,'Воронка');
    INSERT INTO stages (id,pipeline_id,name) VALUES (1,1,'Новый');
    INSERT INTO users (id,name,email,password_hash) VALUES (1,'Анна','anna@example.test','x');
    INSERT INTO deals (id,name,stage_id) VALUES (10,'Первая',1),(11,'Вторая',1);
    INSERT INTO deal_communications (id,deal_id,user_id,kind,direction,subject,body,created_at,attachments_json,important)
      VALUES (1,10,1,'call','incoming','','Звонил','2026-11-01 10:00:00','[]',0),
             (2,10,NULL,'email','outgoing','Тема','Письмо','2026-11-02 11:00:00','[5,6]',1),
             (3,11,1,'message','incoming','','Сообщение','2026-11-03 12:00:00','[]',0);`);
  old.close();
}

const objects = db =>
  db
    .prepare(
      "SELECT type,name,sql FROM sqlite_master WHERE tbl_name IN ('deal_communications','integration_links','channel_peers') AND sql IS NOT NULL ORDER BY type,name",
    )
    .all();

const dealWithInbox = db => {
  const stage = db.prepare('SELECT id,pipeline_id FROM stages ORDER BY id LIMIT 1').get();
  const dealId = db.prepare('INSERT INTO deals (name,stage_id) VALUES (?,?)').run('Сделка', stage.id).lastInsertRowid;
  const inboxId = db
    .prepare('INSERT INTO inbox_leads (pipeline_id,title) VALUES (?,?)')
    .run(stage.pipeline_id, 'Звонок с незнакомого номера').lastInsertRowid;
  return { dealId, inboxId };
};

const insertComm = db =>
  db.prepare(
    `INSERT INTO deal_communications (deal_id,inbox_lead_id,integration_id,external_id,kind,direction,body)
     VALUES (@deal_id,@inbox_lead_id,@integration_id,@external_id,@kind,@direction,'')`,
  );
const comm = over => ({
  deal_id: null,
  inbox_lead_id: null,
  integration_id: null,
  external_id: null,
  kind: 'call',
  direction: 'incoming',
  ...over,
});

test('comms-db: старая база мигрирует без потери строк', () =>
  withFolder(folder => {
    const path = join(folder, 'legacy.db');
    legacyDb(path);
    const db = createDb(path);
    try {
      const rows = db
        .prepare(
          'SELECT id,deal_id,user_id,kind,direction,subject,body,created_at,attachments_json,important FROM deal_communications ORDER BY id',
        )
        .all();
      assert.deepEqual(
        rows.map(r => [
          r.id,
          r.deal_id,
          r.user_id,
          r.kind,
          r.direction,
          r.subject,
          r.body,
          r.attachments_json,
          r.important,
        ]),
        [
          [1, 10, 1, 'call', 'incoming', '', 'Звонил', '[]', 0],
          [2, 10, null, 'email', 'outgoing', 'Тема', 'Письмо', '[5,6]', 1],
          [3, 11, 1, 'message', 'incoming', '', 'Сообщение', '[]', 0],
        ],
      );
      // deal_id теперь необязателен, новые колонки на месте
      const info = Object.fromEntries(db.pragma('table_info(deal_communications)').map(c => [c.name, c]));
      assert.equal(info.deal_id.notnull, 0);
      for (const column of [
        'source',
        'integration_id',
        'external_id',
        'channel',
        'peer',
        'contact_id',
        'status',
        'duration_sec',
        'recording_url',
        'inbox_lead_id',
        'reply_to_id',
        'attachments_json',
        'seen_at',
        'important',
      ])
        assert.ok(info[column], `нет колонки ${column}`);
      assert.deepEqual(
        db.prepare('SELECT DISTINCT source FROM deal_communications').pluck().all(),
        ['manual'],
        'прежние строки — ручные',
      );
      // свой триггер старой базы пересоздан и работает
      const triggers = db
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='deal_communications'")
        .pluck()
        .all();
      assert.ok(triggers.includes('trg_test_comm_mark'), 'триггер старой базы потерян');
      const { lastInsertRowid } = insertComm(db).run(comm({ deal_id: 11 }));
      assert.equal(db.prepare('SELECT COUNT(*) FROM comm_marks WHERE comm_id=?').pluck().get(lastInsertRowid), 1);
      // триггер другой таблицы и представление, которые читают переписку, пересозданы и видят перенесённые строки
      const readers = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name IN ('trg_test_deal_reads_comms','v_test_comms') ORDER BY name",
        )
        .pluck()
        .all();
      assert.deepEqual(readers, ['trg_test_deal_reads_comms', 'v_test_comms']);
      const newDeal = db.prepare("INSERT INTO deals (name,stage_id) VALUES ('Третья',1)").run().lastInsertRowid;
      assert.equal(db.prepare('SELECT n FROM deal_comm_counts WHERE deal_id=?').pluck().get(newDeal), 4);
      assert.deepEqual(db.prepare('SELECT deal_id,n FROM v_test_comms ORDER BY deal_id').raw().all(), [
        [10, 2],
        [11, 2],
      ]);
      // индексы: прежний и новые
      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='deal_communications' AND sql IS NOT NULL",
        )
        .pluck()
        .all()
        .sort();
      assert.deepEqual(indexes, [
        'idx_communications_chat',
        'idx_deal_communications',
        'idx_deal_communications_contact',
        'idx_deal_communications_conv',
        'idx_deal_communications_created',
        'idx_deal_communications_deal',
        'idx_deal_communications_external',
        'idx_deal_communications_inbox',
        'idx_deal_communications_link',
        'idx_deal_communications_reply',
        'idx_deal_communications_thread',
        'idx_deal_communications_unseen',
      ]);
      assert.equal(db.pragma('foreign_key_check').length, 0);
      assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    } finally {
      db.close();
    }
  }));

test('comms-db: старая переписка не новая, новое входящее — новое', () =>
  withFolder(folder => {
    const path = join(folder, 'legacy.db');
    legacyDb(path);
    const db = createDb(path);
    try {
      for (const row of db.prepare('SELECT seen_at,created_at FROM deal_communications').all())
        assert.equal(row.seen_at, row.created_at);
      const { lastInsertRowid } = insertComm(db).run(comm({ deal_id: 10 }));
      assert.equal(db.prepare('SELECT seen_at FROM deal_communications WHERE id=?').pluck().get(lastInsertRowid), null);
      // новые входящие на карточках воронки считаются по частичному индексу
      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT deal_id,COUNT(*) FROM deal_communications WHERE deal_id IN (SELECT value FROM json_each(@ids)) AND direction='incoming' AND seen_at IS NULL GROUP BY deal_id",
        )
        .all({ ids: '[10,11]' })
        .map(step => step.detail)
        .join('\n');
      assert.match(plan, /idx_deal_communications_unseen/);
      assert.equal(
        db
          .prepare(
            "SELECT COUNT(*) FROM deal_communications WHERE deal_id IN (SELECT value FROM json_each(@ids)) AND direction='incoming' AND seen_at IS NULL",
          )
          .pluck()
          .get({ ids: '[10,11]' }),
        1,
      );
    } finally {
      db.close();
    }
  }));

// лента и окно чата листают переписку сделки страницами, карточка берёт последнее касание (server/core.js):
// поиск по индексу без сортировки во временном B-дереве
test('comms-db: переписка сделки страницами по индексу (deal_id, id)', () => {
  const db = createDb(':memory:');
  try {
    const plan = (sql, params) =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(params)
        .map(step => step.detail)
        .join('\n');
    const page = plan('SELECT * FROM deal_communications WHERE deal_id=? AND id<? ORDER BY id DESC LIMIT 50', [1, 100]);
    assert.match(page, /SEARCH deal_communications USING INDEX idx_deal_communications_deal \(deal_id=\? AND id<\?\)/);
    assert.doesNotMatch(page, /TEMP B-TREE/);
    const last = plan(
      'SELECT (SELECT m.kind FROM deal_communications m WHERE m.deal_id=d.id ORDER BY m.id DESC LIMIT 1) FROM deals d WHERE d.id=?',
      [1],
    );
    assert.match(last, /SEARCH m USING INDEX idx_deal_communications_deal \(deal_id=\?\)/);
    assert.doesNotMatch(last, /TEMP B-TREE/);
  } finally {
    db.close();
  }
});

test('comms-db: ровно одно из deal_id и inbox_lead_id', () => {
  const db = createDb(':memory:');
  try {
    const { dealId, inboxId } = dealWithInbox(db);
    const insert = insertComm(db);
    assert.throws(() => insert.run(comm({})), /CHECK constraint failed/);
    assert.throws(() => insert.run(comm({ deal_id: dealId, inbox_lead_id: inboxId })), /CHECK constraint failed/);
    insert.run(comm({ deal_id: dealId }));
    insert.run(comm({ inbox_lead_id: inboxId }));
    // источник и состояние — только из списка
    const set = db.prepare('UPDATE deal_communications SET source=?,status=? WHERE deal_id=?');
    assert.throws(() => set.run('amo', null, dealId), /CHECK constraint failed/);
    assert.throws(() => set.run('integration', 'lost', dealId), /CHECK constraint failed/);
    for (const status of [null, 'answered', 'missed', 'busy', 'failed', 'pending', 'sent', 'delivered', 'read'])
      set.run('integration', status, dealId);
    // заявку приняли: её звонок переезжает в сделку
    db.prepare('UPDATE deal_communications SET deal_id=?,inbox_lead_id=NULL WHERE inbox_lead_id=?').run(
      dealId,
      inboxId,
    );
    assert.equal(db.prepare('SELECT COUNT(*) FROM deal_communications WHERE deal_id=?').pluck().get(dealId), 2);
  } finally {
    db.close();
  }
});

test('comms-db: external_id уникален в паре с integration_id', () => {
  const db = createDb(':memory:');
  try {
    const { dealId } = dealWithInbox(db);
    const link = db.prepare('INSERT INTO integration_links (name,kind) VALUES (?,?)');
    const first = link.run('АТС', 'telephony').lastInsertRowid;
    const second = link.run('Мессенджеры', 'messaging').lastInsertRowid;
    assert.throws(() => link.run('Факс', 'fax'), /CHECK constraint failed/);
    const row = db.prepare('SELECT * FROM integration_links WHERE id=?').get(first);
    assert.equal(row.channels_json, '[]');
    assert.equal(row.missed_task, 1);
    assert.equal(row.active, 1);
    assert.ok(row.created_at);

    const insert = insertComm(db);
    insert.run(comm({ deal_id: dealId, integration_id: first, external_id: 'evt-1' }));
    assert.throws(
      () => insert.run(comm({ deal_id: dealId, integration_id: first, external_id: 'evt-1' })),
      /UNIQUE constraint failed/,
    );
    insert.run(comm({ deal_id: dealId, integration_id: second, external_id: 'evt-1' }));
    // ручные записи без номера события не мешают друг другу
    insert.run(comm({ deal_id: dealId }));
    insert.run(comm({ deal_id: dealId }));
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM deal_communications WHERE source='manual'").pluck().get(),
      4,
      'source по умолчанию — manual',
    );

    // кто есть кто в мессенджере: одна строка на подключение, канал и собеседника
    const contactId = db.prepare('INSERT INTO contacts (name) VALUES (?)').run('Пётр').lastInsertRowid;
    const peer = db.prepare('INSERT INTO channel_peers (integration_id,channel,peer,contact_id) VALUES (?,?,?,?)');
    peer.run(second, 'telegram', '@petr', contactId);
    assert.throws(() => peer.run(second, 'telegram', '@petr', contactId), /UNIQUE constraint failed|PRIMARY KEY/);
    peer.run(first, 'telegram', '@petr', contactId);
  } finally {
    db.close();
  }
});

test('comms-db: миграция повторно ничего не делает, новая база такая же, как перенесённая', () =>
  withFolder(folder => {
    const path = join(folder, 'legacy.db');
    legacyDb(path);
    const first = createDb(path);
    const migrated = objects(first);
    const rows = first.prepare('SELECT * FROM deal_communications ORDER BY id').all();
    first.close();
    const again = createDb(path);
    try {
      assert.deepEqual(objects(again), migrated);
      assert.deepEqual(again.prepare('SELECT * FROM deal_communications ORDER BY id').all(), rows);
    } finally {
      again.close();
    }
    const fresh = createDb(':memory:');
    try {
      // в новой базе нет только тестового триггера старой
      assert.deepEqual(
        objects(fresh),
        migrated.filter(o => o.name !== 'trg_test_comm_mark'),
      );
    } finally {
      fresh.close();
    }
  }));

// поиск на доске сделок находит сделку по её переписке; переписка заявки «Входящих» без сделки ничего не находит
// и не ломает поиск
test('comms-db: поиск по переписке заявки без сделки не находит сделку', async () => {
  const { db, base } = await openServer('comms-search');
  const client = cookieClient(base);
  await client('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' });
  const pipeline = db.prepare("INSERT INTO pipelines (name) VALUES ('Звонки')").run().lastInsertRowid;
  const stage = db.prepare("INSERT INTO stages (pipeline_id,name) VALUES (?,'Новый')").run(pipeline).lastInsertRowid;
  const dealId = db.prepare("INSERT INTO deals (name,stage_id) VALUES ('Поставка',?)").run(stage).lastInsertRowid;
  const inboxId = db
    .prepare("INSERT INTO inbox_leads (pipeline_id,title) VALUES (?,'Звонок')")
    .run(pipeline).lastInsertRowid;
  const add = db.prepare(
    "INSERT INTO deal_communications (deal_id,inbox_lead_id,kind,direction,body) VALUES (?,?,'message','incoming',?)",
  );
  add.run(dealId, null, 'пришлите реквизиты');
  const inboxComm = add.run(null, inboxId, 'перезвоните насчёт кровли').lastInsertRowid;
  const search = q => client.full('/deals?' + dealParams({ pipeline, search: q }));
  const found = await search('реквизиты');
  assert.deepEqual(
    found.data.map(deal => deal.id),
    [Number(dealId)],
  );
  const inboxOnly = await search('кровли');
  // переписка заявки в поисковом индексе есть, совпадение по ней — без сделки
  assert.equal(
    db
      .prepare("SELECT COUNT(*) FROM search_index WHERE entity_type='communication' AND entity_id=?")
      .pluck()
      .get(inboxComm),
    1,
  );
  assert.equal(inboxOnly.total, 0);
  assert.deepEqual(inboxOnly.data, []);
});
