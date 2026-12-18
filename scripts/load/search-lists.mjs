// Последовательные запросы на отдельной базе seed-scale. Время синхронного обработчика
// без сети, отдельно — сколько из него занял подбор опечаток (у «Базы» две ветки).
// node scripts/load/search-lists.mjs /tmp/scale.db
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { login } from './route-tour.mjs';

const file = process.argv[2];
assert.ok(file, 'Укажите тестовую базу seed-scale');
Object.assign(process.env, { DATABASE_PATH: file, UPLOAD_DIR: join(dirname(file), 'uploads'), NODE_ENV: 'test' });
const { app, db } = await import('../../server/index.js');
const { searchIndex } = await import('../../server/core.js');
const original = searchIndex.withTypos;
let typoMs = 0,
  syncMs = 0;
searchIndex.withTypos = (...args) => {
  const t = performance.now();
  const result = original(...args);
  typoMs += performance.now() - t;
  return result;
};
const server = createServer((req, res) => {
  const t = performance.now();
  app(req, res);
  syncMs = performance.now() - t;
  if (req.method === 'GET') assert.ok(res.writableEnded, 'Обработчик стал асинхронным');
}).listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const pipeline = db.prepare("SELECT id FROM pipelines WHERE name='Демо: большая база 1'").pluck().get();
assert.ok(pipeline);
const paths = [
  `deals?pipeline_id=${pipeline}&limit=100`,
  'tasks?state=open&limit=100',
  'entity-list?kind=all&page_size=100',
];
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(1);
// Для замера самого подбора считаем только кандидатов, переданных в JS.
// Полная выдача с подсчётом связей и сортировкой сюда не входит.
async function probes() {
  const { searchQuery, withSearchTypos } = await import('../../server/search-index.js');
  const types = ['contact', 'contact_details', 'company', 'company_details', 'deal'];
  let count;
  const observed = {
    exec: sql => db.exec(sql),
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (!sql.includes('FROM search_fts f') || !sql.includes('JOIN')) return stmt;
      return {
        pluck() {
          stmt.pluck();
          return this;
        },
        *iterate(...args) {
          for (const row of stmt.iterate(...args)) {
            count++;
            yield row;
          }
        },
      };
    },
  };
  for (const q of [
    'Сдолка',
    'Кедп',
    'Векр',
    'Вектар',
    'Аннаа',
    'Аннс',
    'Агентстов',
    'Архипоф',
    'Миронво',
    'ОООа',
    'Завот',
    'persxn123@example.test',
    'persxn123@exampla.test',
    'person13@exomple.test',
    'exomple',
    '4951999999',
    'Сиверстрай',
    'Сачи',
    'Журавлва',
    'Мирра',
  ]) {
    const times = [];
    let result;
    for (let i = 0; i < 3; i++) {
      count = 0;
      const t = performance.now();
      result = withSearchTypos(observed, searchQuery(q), types);
      times.push(performance.now() - t);
    }
    console.log(q, median(times), count, result.fuzzy, result.words[0].at(-1));
  }
}
try {
  if (process.argv.includes('--probes')) await probes();
  else {
    const { cookie } = await login(base, 'load01@load.test');
    for (const path of paths) {
      for (const q of ['Архипоф', 'Кедп']) {
        const sync = [],
          typos = [],
          totals = [];
        for (let i = 0; i < 4; i++) {
          typoMs = 0;
          const r = await fetch(base + '/api/' + path + '&q=' + encodeURIComponent(q), { headers: { Cookie: cookie } });
          assert.equal(r.status, 200);
          const body = await r.json();
          assert.ok(typoMs > 0);
          sync.push(syncMs);
          typos.push(typoMs);
          totals.push(Number(r.headers.get('x-total-count') ?? body.total));
        }
        assert.equal(new Set(totals).size, 1);
        console.log(
          path,
          q,
          totals[0],
          'первый',
          sync[0].toFixed(1),
          typos[0].toFixed(1),
          'медиана',
          median(sync.slice(1)),
          median(typos.slice(1)),
        );
      }
    }
  }
} finally {
  searchIndex.withTypos = original;
  server.close();
}
