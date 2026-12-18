// окно «Отчётов» для промо-сайта (server/embed.js, src/EmbedReports.jsx): встраивание разрешено только этой странице,
// только в демо и только заданным сайтам; остальные страницы — frame-ancestors 'none'
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import { embedAncestors, registerEmbedRoutes } from '../server/embed.js';

const CSP = "default-src 'self'; object-src 'none'; frame-ancestors 'none'";
const SITES = 'https://crm.example.com https://crm-test.example.com';

test('today CRM: список сайтов окна — только https-адреса без пути', () => {
  assert.equal(embedAncestors(SITES), SITES);
  assert.equal(embedAncestors('https://a.ru,https://a.ru'), 'https://a.ru');
  for (const bad of ['', '*', "'self'", 'http://a.ru', 'https://a.ru/x', 'https://a.ru; script-src *', 'https://*.ru'])
    assert.equal(embedAncestors(bad), null, bad);
});

async function serve(env) {
  const dir = mkdtempSync(join(tmpdir(), 'today-embed-'));
  const file = join(dir, 'embed-reports.html');
  writeFileSync(file, '<!doctype html><title>окно</title>');
  const app = express();
  app.use((_req, res, next) => (res.set('Content-Security-Policy', CSP), next()));
  const on = registerEmbedRoutes(app, { csp: CSP, cspHeader: 'Content-Security-Policy', file, env });
  app.get('/{*path}', (_req, res) => res.send('приложение'));
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    on,
    get: path => fetch(base + path),
    close: () => (server.close(), rmSync(dir, { recursive: true, force: true })),
  };
}

test('today CRM: /embed/reports в демо встраивается только на промо-сайт, остальное — нигде', async () => {
  const s = await serve({ VITE_PUBLIC_DEMO: '1', TODAY_CRM_EMBED_ANCESTORS: SITES });
  try {
    assert.equal(s.on, true);
    const page = await s.get('/embed/reports');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), new RegExp(`frame-ancestors ${SITES}$`));
    assert.equal(page.headers.get('cache-control'), 'no-cache');
    for (const path of ['/', '/reports', '/embed/reports/x', '/embed-reports.html'])
      assert.match((await s.get(path)).headers.get('content-security-policy'), /frame-ancestors 'none'$/, path);
  } finally {
    s.close();
  }
});

test('today CRM: вне демо и без списка сайтов страницы окна нет', async () => {
  for (const env of [
    { TODAY_CRM_EMBED_ANCESTORS: SITES },
    { VITE_PUBLIC_DEMO: '1' },
    { VITE_PUBLIC_DEMO: '1', TODAY_CRM_EMBED_ANCESTORS: '*' },
  ]) {
    const s = await serve(env);
    try {
      assert.equal(s.on, false);
      assert.match((await s.get('/embed/reports')).headers.get('content-security-policy'), /frame-ancestors 'none'$/);
    } finally {
      s.close();
    }
  }
});

test('today CRM: окно отчётов — свой контейнер: встраивание только на промо-сайт, наружу только чтение отчётов', () => {
  const win = readFileSync('scripts/reports-window.mjs', 'utf8'),
    start = win.indexOf('new Worker(');
  // сервер CRM — в потоках, по одному на язык: настройки задаются до первого потока
  assert.ok(start > 0);
  assert.ok(readFileSync('scripts/reports-window-worker.mjs', 'utf8').includes("import('../server/index.js')"));
  // адреса сайтов задаёт выкладка, в коде их нет: без переменной окно никуда не встраивается
  assert.ok(!win.includes('TODAY_CRM_EMBED_ANCESTORS ||='));
  for (const name of ['RATE_LIMIT_BURST', 'RATE_LIMIT_RPS', 'HEAVY_PER_CLIENT'])
    assert.ok(win.indexOf(`process.env.${name} ||=`) > 0 && win.indexOf(`process.env.${name} ||=`) < start, name);
  assert.ok(!win.includes('HEAVY_CONCURRENCY'), 'общая очередь тяжёлых прежняя');
  assert.ok(win.indexOf("process.env.VITE_PUBLIC_DEMO !== '1'") < start);
  assert.match(win, /'--coffee', '--lang', lang/);
  assert.match(win, /const LANGS = \['ru', 'en', 'sr'\]/);
  // нынешнее демо окно не встраивает
  assert.ok(!readFileSync('scripts/public-demo.mjs', 'utf8').includes('TODAY_CRM_EMBED_ANCESTORS'));
});

test('today CRM: окно отчётов не пропускает «..» в адресах файлов', () => {
  const win = readFileSync('scripts/reports-window.mjs', 'utf8');
  const FILES = new RegExp(/const FILES = \/(.+)\/;/.exec(win)[1]);
  for (const ok of ['/assets/embed/embed-kGIUGNZu.js', '/embed-boot.js', '/skins/barbie/backdrop.jpg'])
    assert.ok(FILES.test(ok), ok);
  for (const bad of [
    '/assets/embed/..',
    '/assets/embed/.env',
    '/skins/barbie/..png',
    '/skins/../x.png',
    '/assets/x.js',
  ])
    assert.ok(!FILES.test(bad), bad);
});

test('today CRM: окно отчётов — вымышленные данные на трёх языках, у каждого своя валюта', () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-window-lang-'));
  try {
    const seen = {};
    for (const lang of ['ru', 'en', 'sr']) {
      const file = join(dir, `${lang}.db`);
      execFileSync(process.execPath, ['scripts/seed-reports-demo.mjs', file, '--coffee', '--lang', lang], {
        stdio: 'ignore',
      });
      const db = new Database(file, { readonly: true });
      seen[lang] = {
        currency: db.prepare("SELECT value FROM app_settings WHERE key='currency'").get().value,
        pipelines: db
          .prepare('SELECT name FROM pipelines ORDER BY sort_order')
          .all()
          .map(r => r.name),
        cyrillic: db
          .prepare('SELECT name FROM deals UNION ALL SELECT name FROM users UNION ALL SELECT title FROM tasks')
          .all()
          .filter(r => /[а-яё]/i.test(r.name)).length,
      };
      db.close();
    }
    assert.deepEqual(seen.ru.pipelines, ['Новые клиенты', 'Повторные поставки']);
    assert.deepEqual(seen.en.pipelines, ['New clients', 'Repeat deliveries']);
    assert.deepEqual(seen.sr.pipelines, ['Novi klijenti', 'Ponovne isporuke']);
    assert.deepEqual([seen.ru.currency, seen.en.currency, seen.sr.currency], ['RUB', 'USD', 'RSD']);
    // по-английски и по-сербски в сделках, сотрудниках и задачах нет кириллицы
    assert.equal(seen.en.cyrillic, 0);
    assert.equal(seen.sr.cyrillic, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
