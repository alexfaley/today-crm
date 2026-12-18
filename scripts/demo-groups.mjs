#!/usr/bin/env node
// today CRM: группа воронок и избранное в публичном демо.
// Группа «НАПРАВЛЕНИЯ» из трёх вымышленных воронок-направлений (направления бизнеса: рестораны,
// девелоперы, а не конкретный ресторан) сразу после двух демо-воронок; избранное гостю ставит
// public-demo.mjs функцией favoriteDemo (гость появляется позже). Только вымышленные данные.
//   node scripts/demo-groups.mjs <путь к базе>
import { pathToFileURL } from 'node:url';
import { createDb } from '../server/db.js';
import { renumber } from '../server/pipeline-order.js';

const GROUP = 'НАПРАВЛЕНИЯ';
const PIPELINES = ['РЕСТОРАНЫ', 'ДЕВЕЛОПЕРЫ', 'ВЫСТАВКИ'];
const STAGES = [
  ['Новый лид', '#f5e768', 'active'],
  ['В работе', '#bcd3f6', 'active'],
  ['КП отправлено', '#f3c98b', 'active'],
  ['Успешно реализовано', '#a9ddb1', 'won'],
  ['Закрыто и не реализовано', '#e8b7b7', 'lost'],
];

export function seedDemoGroups(db) {
  db.transaction(() => {
    const top = db.prepare('SELECT COUNT(*) n FROM pipelines WHERE archived_at IS NULL').get().n;
    const group = db
      .prepare('INSERT INTO pipeline_groups (name,sort_order) VALUES (?,?)')
      .run(GROUP, top).lastInsertRowid;
    const stage = db.prepare(
      'INSERT INTO stages (pipeline_id, sort_order, name, kind, color) VALUES (@pipeline, @at, @title, @kind, @color)',
    );
    PIPELINES.forEach((name, i) => {
      const id = db
        .prepare('INSERT INTO pipelines (name,sort_order,group_id) VALUES (?,?,?)')
        .run(name, top + i, group).lastInsertRowid;
      STAGES.forEach(([title, color, kind], at) => stage.run({ pipeline: id, at, title, kind, color }));
    });
  })();
  renumber(db);
}

// избранное гостя демо: первая демо-воронка и воронка из группы — видно и раздел, и флажок в колонке группы
export function favoriteDemo(db, userId) {
  const add = db.prepare('INSERT OR IGNORE INTO pipeline_favorites (user_id,pipeline_id,sort_order) VALUES (?,?,?)');
  ['ДЕМО: ВХОДЯЩИЕ ЗАЯВКИ', 'ВЫСТАВКИ'].forEach((name, i) => {
    const pipeline = db.prepare('SELECT id FROM pipelines WHERE name=? ORDER BY id LIMIT 1').get(name);
    if (pipeline) add.run(userId, pipeline.id, i);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dbPath = process.argv[2];
  if (!dbPath) {
    console.error('Укажите путь к демо-базе');
    process.exit(1);
  }
  const db = createDb(dbPath);
  seedDemoGroups(db);
  db.close();
}
