// Коннектор Telegram для своей установки CRM: отдельный процесс рядом с одной CRM (контейнер «telegram» из
// compose.telegram.yaml, тот же образ, что у CRM). Тот же мост, что в облаке, только организация одна:
//   - страница подключения — порт 3087, путь /telegram/crm/; браузер приходит на неё через CRM (/telegram/), CRM
//     сверяет Origin и передаёт только куку сессии (server/telegram-connector.js);
//   - события CRM для моста (отправка, отметка прочтения) — порт 3088, их подпись проверяет мост;
//   - сессии Telegram и токены ботов — в своей базе telegram.db, зашифрованы ключом telegram.key; оба файла в своём
//     томе, отдельно от базы и копий CRM. Ключ создаётся при первом запуске; без него сохранённые подключения не
//     прочитать, поэтому том коннектора сохраняют вместе с копиями CRM.
// Настройки — переменные окружения TELEGRAM_* (settings ниже, docs/admin/telegram.md).
import Database from 'better-sqlite3';
import express from 'express';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridge } from './bridge.mjs';
import { createPortal } from './portal.mjs';

export const PORTAL_PORT = 3087;
export const HOOKS_PORT = 3088;
// одна организация: её запись в базе моста не зависит от адреса CRM, адрес можно поменять без потери подключений
export const SLOT = Object.freeze({ name: 'crm', host: 'crm', port: 3001 });

const origin = (raw, name) => {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw Error(`${name}: нужен адрес вида http://today-crm:3001`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search)
    throw Error(`${name}: нужен адрес вида http://today-crm:3001, без пути и параметров`);
  return url.origin;
};

export function settings(env = process.env) {
  const crm = origin(env.TELEGRAM_CRM_URL || 'http://today-crm:3001', 'TELEGRAM_CRM_URL');
  const hookBase = origin(env.TELEGRAM_HOOK_URL || 'http://telegram:3088', 'TELEGRAM_HOOK_URL');
  if (!/^http:\/\/[a-z0-9.-]+:\d{1,5}$/.test(hookBase))
    throw Error('TELEGRAM_HOOK_URL: адрес коннектора для CRM вида http://telegram:3088 (имя в сети Docker и порт)');
  const id = env.TELEGRAM_API_ID || '',
    hash = env.TELEGRAM_API_HASH || '';
  if (!id !== !hash) throw Error('Задайте оба значения TELEGRAM_API_ID и TELEGRAM_API_HASH или ни одного');
  if (id && !(/^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2147483647 && /^[a-f0-9]{32}$/i.test(hash)))
    throw Error('TELEGRAM_API_ID — число, TELEGRAM_API_HASH — 32 знака 0–9a-f (приложение на my.telegram.org)');
  return {
    crm,
    hookBase,
    dir: env.TELEGRAM_DATA_DIR || '/app/telegram-data',
    // без приложения подключаются только боты: рабочему аккаунту нужны API ID и API Hash
    app: id ? { apiId: Number(id), apiHash: hash } : undefined,
  };
}

// 32 случайных байта при первом запуске; существующий ключ не перезаписывается никогда
export function loadKey(dir) {
  const file = join(dir, 'telegram.key');
  if (!existsSync(file)) {
    writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
    console.log(`Коннектор Telegram: создан ключ ${file}. Храните том коннектора вместе с копиями CRM.`);
  }
  const key = readFileSync(file);
  if (key.length !== 32) throw Error(`Ключ ${file} повреждён: нужно 32 байта`);
  return key;
}

// Мост и страница подключения для одной CRM
export function single({ crm, hookBase, db, key, app, request = fetch }) {
  const bridge = createBridge({
    db,
    key,
    app,
    origin: () => crm,
    hookBase,
    allowed: slot => slot.name === SLOT.name && slot.host === SLOT.host && slot.port === SLOT.port,
    request,
  });
  const portal = createPortal({
    bridge,
    origin: () => crm,
    slotOf: name => (name === SLOT.name ? SLOT : null),
    allowed: () => true,
    // Origin сверяет CRM, через которую пришёл браузер: адреса, по которому открывают CRM, коннектор не знает
    postOrigin: () => null,
    request,
  });
  const web = express();
  web.disable('x-powered-by');
  web.get('/healthz', (_req, res) => res.type('text/plain').send('ok'));
  web.use('/telegram', portal);
  web.use((_req, res) => res.sendStatus(404));
  return { bridge, web };
}

async function main() {
  const config = settings();
  mkdirSync(config.dir, { recursive: true, mode: 0o700 });
  const db = new Database(join(config.dir, 'telegram.db'));
  db.pragma('journal_mode = WAL');
  const { bridge, web } = single({ ...config, db, key: loadKey(config.dir) });
  bridge.hooks.listen(HOOKS_PORT, '0.0.0.0');
  const server = web.listen(PORTAL_PORT, '0.0.0.0');
  console.log(
    `Коннектор Telegram: CRM ${config.crm}, события от CRM на ${config.hookBase}` +
      (config.app ? '' : '; без TELEGRAM_API_ID подключаются только боты'),
  );
  Promise.resolve(bridge.resume()).catch(() => console.error('Ошибка восстановления подключений Telegram'));
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    server.close();
    await bridge.close().catch(() => {});
    db.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch(error => {
    console.error('Коннектор Telegram не запустился: ' + error.message);
    process.exit(1);
  });
