// Триграммы поиска (search_fts) при откате версии: их обновляют триггеры базы на search_index, поэтому строки индекса,
// которые пишет любой код (в том числе прежняя версия CRM без search_fts), сразу попадают в триграммы. База, где
// триграммы уже были, а триггеров ещё нет, при запуске пересобирает триграммы из индекса.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../server/db.js';
import { createSearchIndex, searchCond, searchHits, searchParams, searchQuery } from '../server/search-index.js';

const TYPES = ['contact', 'company', 'deal'];

// находки через триграммы и перебором строк индекса — должны совпасть
const both = (db, text) => {
  const sq = searchQuery(text),
    p = searchParams(sq);
  const list = TYPES.map(t => `'${t}'`).join(',');
  return {
    fts: db
      .prepare(`SELECT entity_id FROM (${searchHits(TYPES, sq)}) ORDER BY 1`)
      .pluck()
      .all(p),
    scan: db
      .prepare(`SELECT entity_id FROM search_index WHERE entity_type IN (${list}) AND ${searchCond(sq)} ORDER BY 1`)
      .pluck()
      .all(p),
  };
};

test('триграммы поиска: правки индекса в обход нового кода и запуск после отката', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-fts-rollback-'));
  const path = join(dir, 'crm.db');
  try {
    let db = createDb(path);
    createSearchIndex(db);
    const company = id => db.prepare('INSERT INTO companies (id,name) VALUES (?,?)').run(id, `Ромашкоцвет ${id}`);
    for (const id of [1, 2, 3]) company(id);
    createSearchIndex(db).refresh();
    assert.deepEqual(both(db, 'ромашкоцвет').fts, [1, 2, 3]);

    // прежняя версия пишет строки индекса сама: замена (INSERT OR REPLACE), удаление, новая строка
    db.prepare(
      "INSERT OR REPLACE INTO search_index (entity_type,entity_id,text) VALUES ('company',1,' лютикоцвет 1')",
    ).run();
    db.prepare("DELETE FROM search_index WHERE entity_type='company' AND entity_id=2").run();
    db.prepare("INSERT INTO search_index (entity_type,entity_id,text) VALUES ('deal',9,' ромашкоцвет сделка')").run();
    for (const text of ['ромашкоцвет', 'лютикоцвет']) {
      const { fts, scan } = both(db, text);
      assert.deepEqual(fts, scan, text);
    }
    assert.deepEqual(both(db, 'ромашкоцвет').fts, [3, 9]);
    assert.deepEqual(both(db, 'лютикоцвет').fts, [1]);

    // база с триграммами без триггеров (прежняя версия) и с устаревшими строками: запуск их пересобирает
    db.exec(
      'DROP TRIGGER trg_search_fts_insert; DROP TRIGGER trg_search_fts_delete; DROP TRIGGER trg_search_fts_update',
    );
    db.prepare(
      "INSERT OR REPLACE INTO search_index (entity_type,entity_id,text) VALUES ('company',3,' васильковый 3')",
    ).run();
    assert.notDeepEqual(both(db, 'васильковый').fts, both(db, 'васильковый').scan, 'триграммы должны были устареть');
    db.close();
    db = createDb(path);
    createSearchIndex(db);
    for (const text of ['ромашкоцвет', 'лютикоцвет', 'васильковый']) {
      const { fts, scan } = both(db, text);
      assert.deepEqual(fts, scan, text);
    }
    assert.deepEqual(both(db, 'васильковый').fts, [3]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// версия 7: у строк данных свои коды типа. База, где триггеры триграмм записаны прежней версией (без этих кодов),
// при запуске получает новые триггеры; база версии 6 пересобирает индекс — почта уходит в строку данных
test('триграммы поиска: триггеры прежнего набора типов заменяются, индекс версии 6 пересобирается', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-fts-v6-'));
  const path = join(dir, 'crm.db');
  try {
    let db = createDb(path);
    createSearchIndex(db);
    db.prepare("INSERT INTO contacts (id,name,email) VALUES (1,'Иван Чижов','snegir.box@example.test')").run();
    // как оставила версия 6: триггер вставки без кода строк данных, контакт одной строкой с почтой, версия 6
    db.exec(`DROP TRIGGER trg_search_fts_insert;
      CREATE TRIGGER trg_search_fts_insert AFTER INSERT ON search_index BEGIN
        INSERT INTO search_fts (rowid,text) VALUES (NEW.entity_id*16 + CASE NEW.entity_type WHEN 'contact' THEN 0 END, NEW.text);
      END;`);
    db.exec("DELETE FROM search_index WHERE entity_type='contact_details'");
    db.prepare("UPDATE search_index SET text='иван чижов\nsnegir.box@example.test' WHERE entity_type='contact'").run();
    db.prepare("UPDATE search_meta SET value='6' WHERE key='version'").run();
    db.close();
    db = createDb(path);
    createSearchIndex(db);
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='trg_search_fts_insert'").pluck().get();
    assert.match(sql, /contact_details/, 'триггер вставки знает код строки данных');
    const text = type =>
      db.prepare('SELECT text FROM search_index WHERE entity_type=? AND entity_id=1').pluck().get(type);
    assert.doesNotMatch(text('contact'), /snegir/);
    assert.match(text('contact_details'), /snegir box example test/);
    const sq = searchQuery('snegir');
    const hits = types => db.prepare(searchHits(types, sq)).pluck().all(searchParams(sq));
    assert.deepEqual(hits(['contact']), []);
    assert.deepEqual(hits(['contact', 'contact_details']), [1]);
    // триграммы — ровно строки индекса: ни одной лишней (строки прежней версии убраны вместе с таблицей)
    assert.equal(
      db.prepare('SELECT COUNT(*) FROM search_fts').pluck().get(),
      db.prepare('SELECT COUNT(*) FROM search_index').pluck().get(),
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
