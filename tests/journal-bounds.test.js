// «Журнал действий»: грубая граница дня по строке времени (server/journal.js) не меняет ответ — проверка на краях
// московских суток. created_at — текст UTC; московский день D идёт с D-1 21:00 до D 20:59:59 UTC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb } from '../server/db.js';
import { journalQuery } from '../server/journal.js';

// видимость «все сделки и вся база, без записей о ролях и сотрудниках» — как journalScope у такого смотрящего
const ALL_BUT_ACCESS = { userIds: null, where: "j.entity_type NOT IN ('role','user')", params: {} };

test('журнал: грубая граница дня даёт тот же ответ на краях московских суток', () => {
  const db = createDb(':memory:');
  const pipeline = Number(db.prepare("INSERT INTO pipelines (name) VALUES ('Воронка')").run().lastInsertRowid);
  const stage = Number(
    db.prepare("INSERT INTO stages (pipeline_id,name,kind) VALUES (?,'Новые','active')").run(pipeline).lastInsertRowid,
  );
  const deal = Number(db.prepare("INSERT INTO deals (name,stage_id) VALUES ('Сделка',?)").run(stage).lastInsertRowid);
  const contact = Number(db.prepare("INSERT INTO contacts (name) VALUES ('Контакт')").run().lastInsertRowid);
  const at = [];
  for (const day of ['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25'])
    for (const time of ['00:00:00', '20:59:59', '21:00:00', '21:01:00', '23:59:59']) at.push(`${day} ${time}`);
  for (const created of at) {
    db.prepare('INSERT INTO activity (deal_id,event,created_at) VALUES (?,?,?)').run(deal, created, created);
    db.prepare("INSERT INTO entity_activity (entity_type,entity_id,event,created_at) VALUES ('contact',?,?,?)").run(
      contact,
      created,
      created,
    );
  }
  const events = (query, loose) => {
    const jq = journalQuery(query, { scope: ALL_BUT_ACCESS, loose });
    return db.prepare(`SELECT j.key,j.event ${jq.from} WHERE ${jq.where} ORDER BY j.key`).all(jq.params);
  };
  for (const query of [
    { from: '2026-11-24', to: '2026-11-24' },
    { from: '2026-11-23', to: '2026-11-24' },
    { from: '2026-11-24' },
    { to: '2026-11-23' },
    { from: '2026-11-24', to: '2026-11-24', time_from: '00:00', time_to: '00:30' },
  ])
    assert.deepEqual(events(query, true), events(query, false), JSON.stringify(query));
  // московский день 24.11 — от 23.11 21:00 до 24.11 20:59:59 UTC
  const day = [...new Set(events({ from: '2026-11-24', to: '2026-11-24' }, true).map(r => r.event))].sort();
  assert.deepEqual(day, [
    '2026-11-23 21:00:00',
    '2026-11-23 21:01:00',
    '2026-11-23 23:59:59',
    '2026-11-24 00:00:00',
    '2026-11-24 20:59:59',
  ]);
});
