// Проверка на отдельной базе seed-scale с --users: добавляет вымышленные записи и открывает собранную CRM.
// npm run build && node scripts/load/search-typos.mjs /tmp/scale.db
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { chromium } from '@playwright/test';
import { login } from './route-tour.mjs';

const file = process.argv[2];
assert.ok(file, 'Укажите тестовую базу seed-scale');
Object.assign(process.env, { DATABASE_PATH: file, UPLOAD_DIR: join(dirname(file), 'uploads'), NODE_ENV: 'test' });
const { app, db } = await import('../../server/index.js');
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const records = {
  contacts: 'Мира Журавлёва',
  companies: 'Привет Северстрой Холод',
  deals: 'Аэропорт Сочи Hello',
};
const cases = [
  ['замена', 'Мыра', 'contacts'],
  ['пропуск', 'Журавлва', 'contacts'],
  ['лишняя', 'Мирра', 'contacts'],
  ['две ошибки', 'Жыравлёфа', 'contacts'],
  ['перестановка', 'Мриа', 'contacts'],
  ['е вместо ё', 'Журавлева', 'contacts'],
  ['двойники', 'Жуpaвлёва', 'contacts'],
  ['имя и фамилия', 'Мираа Журавлева', 'contacts'],
  ['фамилия и имя', 'Журавлева Мриа', 'contacts'],
  ['телефон', '+7 (962) 587-40-91', 'contacts'],
  ['почта', 'mira.zhuravlena@inbox.test', 'contacts'],
  ['ошибка в домене', 'mira.zhuravleva@inbax.test', 'contacts'],
  ['перестановка в телефоне', '89625873491', 'contacts'],
  ['замена', 'Холад', 'companies'],
  ['пропуск', 'Холд', 'companies'],
  ['лишняя', 'Холлод', 'companies'],
  ['две ошибки', 'Сиверстрай', 'companies'],
  ['перестановка', 'Хлоод', 'companies'],
  ['раскладка', 'ghbdtn', 'companies'],
  ['раскладка со знаком', '[jkjl', 'companies'],
  ['двойники', 'Ceвepcтpoй', 'companies'],
  ['первое слово', 'Превет Северстрой Холод', 'companies'],
  ['последнее слово', 'Привет Северстрой Холад', 'companies'],
  ['замена', 'Сачи', 'deals'],
  ['пропуск', 'Аропорт', 'deals'],
  ['лишняя', 'Соочи', 'deals'],
  ['две ошибки', 'Аиропарт', 'deals'],
  ['перестановка', 'Соич', 'deals'],
  ['раскладка', 'руддщ', 'deals'],
  ['двойники', 'Cочи', 'deals'],
  ['два слова', 'Аэропотр Сочи', 'deals'],
];
const p95 = times => times.toSorted((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
let browser;
try {
  const { cookie } = await login(base, 'load01@load.test');
  const id = 900001;
  db.transaction(() => {
    const stage = db.prepare("SELECT id FROM stages WHERE kind='active' ORDER BY id LIMIT 1").pluck().get();
    if (!db.prepare('SELECT 1 FROM contacts WHERE id=?').get(id))
      db.prepare('INSERT INTO contacts (id,name,phone,email) VALUES (?,?,?,?)').run(
        id,
        records.contacts,
        '+7 (962) 587-43-91',
        'mira.zhuravleva@inbox.test',
      );
    if (!db.prepare('SELECT 1 FROM companies WHERE id=?').get(id))
      db.prepare('INSERT INTO companies (id,name) VALUES (?,?)').run(id, records.companies);
    if (!db.prepare('SELECT 1 FROM deals WHERE id=?').get(id))
      db.prepare('INSERT INTO deals (id,name,stage_id) VALUES (?,?,?)').run(id, records.deals, stage);
    for (const [table, name] of Object.entries(records))
      assert.equal(db.prepare(`SELECT name FROM ${table} WHERE id=?`).pluck().get(id), name);
  })();
  const search = async q => {
    const r = await fetch(base + '/api/search?limit=10&q=' + encodeURIComponent(q), { headers: { Cookie: cookie } });
    assert.equal(r.status, 200);
    return r.json();
  };
  await search('Журавлева');
  const http = [],
    quick = [];
  for (const [, q, kind] of cases) {
    const t = performance.now();
    const result = await search(q);
    http.push({ ms: performance.now() - t, hit: result[kind].some(row => row.id === id), total: result.totals[kind] });
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const page = await browser.newPage();
  const [name, value] = cookie.split('=');
  await page.context().addCookies([{ name, value, url: base }]);
  await page.goto(base);
  await page.locator('.global-search-nav').first().waitFor({ timeout: 5000 });
  await page.keyboard.press('Meta+k');
  const input = page.locator('.global-search-panel input');
  await input.waitFor({ timeout: 5000 });
  for (const [, q, kind] of cases) {
    const response = page.waitForResponse(
      r => new URL(r.url()).pathname === '/api/search' && new URL(r.url()).searchParams.get('q') === q,
    );
    const t = performance.now();
    await input.fill(q);
    const r = await response;
    assert.equal(r.status(), 200);
    const result = await r.json();
    const names = ['deals', 'contacts', 'companies'].flatMap(k => result[k].map(row => row.name));
    await page.waitForFunction(
      expected => {
        const actual = [...globalThis.document.querySelectorAll('.global-search-group strong')].map(e => e.textContent);
        return expected.length
          ? JSON.stringify(actual) === JSON.stringify(expected)
          : globalThis.document.querySelector('.global-search-hint')?.textContent === 'Ничего не найдено';
      },
      names,
      { timeout: 5000 },
    );
    quick.push({ ms: performance.now() - t, hit: result[kind].slice(0, 8).some(row => row.id === id) });
  }
  const format = row => (row.hit ? 'да' : 'нет') + ' ' + row.ms.toFixed(1);
  cases.forEach(([label, q, kind], i) =>
    console.log(`| ${kind} · ${label} | ${q} | ${format(http[i])} | ${format(quick[i])} | ${http[i].total} |`),
  );
  for (const rows of [http, quick])
    console.log(`${rows.filter(r => r.hit).length}/${rows.length}, p95 ${p95(rows.map(r => r.ms)).toFixed(1)} мс`);
} finally {
  await browser?.close();
  server.close();
}
