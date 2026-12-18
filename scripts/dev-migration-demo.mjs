#!/usr/bin/env node
// today CRM: местная проба экрана «Переезд из ОМА». Только для машины разработчика.
// НИКОГДА НЕ ДЛЯ БОЯ: отдельная точка входа, ничего в server/ её не подключает, Dockerfile её не копирует
// (проверяет tests/migration-screen.test.js). Настоящий сервер поднимается на временной свежей базе в временной папке,
// на свободном локальном порту (MIGRATION_DEMO_PORT, по умолчанию 5199); поддельная только ОМА (tests/fixtures/amo/fake-amo.mjs),
// её подставляет clientFactory исполнителя. Владелец заводится сам, пароль случайный и печатается только в терминал.
//   node scripts/dev-migration-demo.mjs
// В форме подключения: адрес https://agency.amocrm.ru, токен fake-token-for-tests.
// Состояния включаются ссылками, пока демо запущено (после ссылки откроется настройка «Переезд из ОМА»):
//   /__demo/amo?mode=auth     следующая выгрузка получит от ОМА отказ по токену: шаг «ОМА не принимает токен»
//   /__demo/amo?mode=export   следующая выгрузка встанет на ошибке ОМА (5xx): «Выгрузка остановилась», «Повторить»
//   /__demo/amo?mode=ok       сбросить сбои; mode=fast без пауз, mode=slow (по умолчанию) с паузой на запрос
// Файл f-104 в «ОМА» не скачивается (404): в отчёте виден список нескачанных файлов.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
if (process.env.NODE_ENV === 'production' || process.env.VITE_PUBLIC_DEMO === '1') {
  console.error('Эта проба только для местной разработки');
  process.exit(1);
}
if (process.env.DEMO_SKIP_BUILD !== '1' || !existsSync(join(root, 'dist/index.html'))) {
  console.log('Собираю интерфейс (npm run build)…');
  const built = spawnSync(
    process.execPath,
    [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--logLevel', 'error'],
    {
      cwd: root,
      stdio: 'inherit',
    },
  );
  if (built.status !== 0) process.exit(1);
}

const port = Number(process.env.MIGRATION_DEMO_PORT) || 5199;
const workDir = mkdtempSync(join(tmpdir(), 'today-migration-demo-'));
Object.assign(process.env, {
  DATABASE_PATH: join(workDir, 'demo.db'),
  UPLOAD_DIR: join(workDir, 'uploads'),
  // как в tests/access-helpers.mjs и scripts/demo.mjs: сервер сам не слушает порт и не заводит ночные задачи
  NODE_ENV: 'test',
  MIGRATION_PAUSE_MS: process.env.MIGRATION_PAUSE_MS || '1500',
});

const { app, db, migrationRunner } = await import('../server/index.js');
const { setAmoClientFactory } = await import('../server/routes/migration.js');
const { createAmoClient } = await import('../server/migration/amo-client.js');
const { FAKE_BASE, FAKE_TOKEN, fakeAmoFetch, fakeLookup } = await import('../tests/fixtures/amo/fake-amo.mjs');

// ── поддельная ОМА: сбои включаются ссылками ──
const flags = { authOnce: false, exportFails: 0, delayMs: 350 };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const real = fakeAmoFetch(join(root, 'tests/fixtures/amo'), {
  failFiles: new Set(['f-104']),
  authFail: path => {
    if (flags.authOnce && path === '/api/v4/contacts') {
      flags.authOnce = false;
      return true;
    }
    return false;
  },
});
const fakeFetch = async (url, init) => {
  const u = new URL(String(url));
  if (flags.delayMs) await wait(flags.delayMs);
  // 5xx на выдачу контактов: клиент повторяет шесть раз и сдаётся — выгрузка встаёт, повтор проходит
  if (flags.exportFails > 0 && u.pathname === '/api/v4/contacts') {
    flags.exportFails -= 1;
    return new Response('down', { status: 500 });
  }
  return real(url, init);
};
setAmoClientFactory(o =>
  createAmoClient({
    ...o,
    fetchImpl: (url, init) => fakeFetch(url, { ...init, signal: o.signal ?? init?.signal }),
    lookup: fakeLookup,
    // паузы повторов короткие: проба не должна ждать минуту
    sleep: ms => wait(Math.min(ms, 30)),
  }),
);

// ── сервер: наш обработчик ссылок состояния, остальное — настоящее приложение ──
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/__demo/amo') {
    const mode = url.searchParams.get('mode');
    if (mode === 'auth') flags.authOnce = true;
    else if (mode === 'export') flags.exportFails = 6;
    else if (mode === 'fast') flags.delayMs = 0;
    else if (mode === 'slow') flags.delayMs = 350;
    else if (mode === 'ok') Object.assign(flags, { authOnce: false, exportFails: 0 });
    res.writeHead(302, { Location: '/settings' });
    res.end();
    return;
  }
  app(req, res);
});
await new Promise((done, fail) => {
  server.once('error', fail);
  server.listen(port, '127.0.0.1', done);
});
const base = `http://127.0.0.1:${server.address().port}`;

// ── владелец и двое сотрудников CRM (почта Анны совпадает с ОМА: выбор по почте виден сразу) ──
const password = randomBytes(9).toString('base64url');
const call = async (cookie, method, path, body) => {
  const response = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return { body: await response.json().catch(() => null), cookie: response.headers.get('set-cookie')?.split(';')[0] };
};
const login = 'owner@example.test';
const setup = await call('', 'POST', '/setup', { name: 'Владелец пробы', email: login, password });
const roles = (await call(setup.cookie, 'GET', '/roles')).body;
const staffRole = roles.find(r => r.kind === 'staff');
if (staffRole)
  for (const [name, email] of [
    ['Анна Смирнова (CRM)', 'anna@example.test'],
    ['Игорь Новиков', 'igor@example.test'],
  ])
    await call(setup.cookie, 'POST', '/users', {
      name,
      email,
      password: randomBytes(12).toString('base64url'),
      role_id: staffRole.id,
    });

console.log(`
Проба «Переезд из ОМА» (поддельная ОМА, настоящий сервер на временной базе)
  Адрес:   ${base}/settings   → раздел «Переезд из ОМА»
  Вход:    ${login}
  Пароль:  ${password}
  ОМА:     адрес ${FAKE_BASE}, токен ${FAKE_TOKEN}
Состояния (откройте ссылку, когда задание ещё не началось):
  ${base}/__demo/amo?mode=auth      отказ по токену на выгрузке
  ${base}/__demo/amo?mode=export    остановка выгрузки на ошибке ОМА
  ${base}/__demo/amo?mode=ok        без сбоев;  mode=fast / mode=slow: скорость
Остановить: Ctrl+C. Временная папка ${workDir} удаляется при выходе.`);

const stop = () => {
  migrationRunner.stop();
  server.close();
  db.close?.();
  rmSync(workDir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
