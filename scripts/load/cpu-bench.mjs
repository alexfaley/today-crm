#!/usr/bin/env node
// today CRM: одинаковая работа на одном ядре — SQLite в памяти и разбор JSON, как в отчётах. Запускается на тестовом
// сервере и на боевой в одноразовом контейнере --cpus 1; отношение времён — поправка цифр теста на процессор боевой.
//   node scripts/load/cpu-bench.mjs   → печатает время в мс (лучшее из трёх)
import Database from 'better-sqlite3';

const run = () => {
  const t0 = performance.now();
  const db = new Database(':memory:');
  db.exec('CREATE TABLE d (id INTEGER PRIMARY KEY, owner INTEGER, stage INTEGER, price INTEGER, name TEXT)');
  const ins = db.prepare('INSERT INTO d (owner,stage,price,name) VALUES (?,?,?,?)');
  db.transaction(() => {
    for (let i = 0; i < 200000; i++) ins.run(i % 50, i % 125, (i * 7919) % 100000, `Сделка ${i}`);
  })();
  db.prepare('SELECT owner,stage,COUNT(*),SUM(price) FROM d GROUP BY owner,stage').all();
  db.prepare("SELECT * FROM d WHERE name LIKE '%99%' ORDER BY price DESC LIMIT 50").all();
  const rows = db.prepare('SELECT * FROM d').all();
  JSON.parse(JSON.stringify(rows)).sort((a, b) => a.price - b.price);
  db.close();
  return performance.now() - t0;
};
const best = Math.min(run(), run(), run());
console.log(Math.round(best));
