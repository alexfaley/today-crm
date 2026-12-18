#!/usr/bin/env node
// today CRM: сервер для автотестов интерфейса (Playwright). Каждый запуск — свежая демо-база во временной папке
// и тестовый администратор с известным паролем. Только вымышленные данные.
//   node scripts/e2e-server.mjs <порт>
import { spawnSync } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_THEME_USER, E2E_USER } from './e2e-user.mjs';
import { e2eDbPath, e2eFolder } from './e2e-paths.mjs';

const port = Number(process.argv[2]) || 3201;
const folder = e2eFolder(port);
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
const dbPath = e2eDbPath(port);
const seeded = spawnSync(process.execPath, [new URL('./seed-reports-demo.mjs', import.meta.url).pathname, dbPath], {
  stdio: ['ignore', 'ignore', 'inherit'],
});
if (seeded.status !== 0) {
  console.error('Демо-база для автотестов не создана');
  process.exit(1);
}

Object.assign(process.env, {
  DATABASE_PATH: dbPath,
  UPLOAD_DIR: join(folder, 'uploads'),
  PORT: String(port),
  HOST: '127.0.0.1',
  NODE_ENV: 'production',
  // тесты нарочно шлют сотни запросов подряд одной сессией (110 правок сделки): предел частоты включён, но с запасом
  RATE_LIMIT_RPS: '500',
  RATE_LIMIT_BURST: '2000',
  // мостик в e2e/chat-window.spec.js заливает 1000 сообщений одной переписки: ведро ключа подключения с запасом
  COMMS_RATE_BURST: '2000',
  COMMS_RATE_RPS: '500',
  // e2e/bridge-example.spec.js: CRM доставляет вебхуки мостику-процессу на 127.0.0.1; только в этом тестовом сервере
  TODAY_CRM_WEBHOOK_ALLOWED_HOSTS: '127.0.0.1',
});
const { db } = await import('../server/index.js');
const salt = randomBytes(16).toString('hex');
const addAdmin = (name, user) =>
  db
    .prepare(
      "INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,(SELECT id FROM roles WHERE kind='owner'))",
    )
    .run(name, user.email, `${salt}:${scryptSync(user.password, salt, 64).toString('hex')}`);
addAdmin('Тест Автотестов', E2E_USER);
addAdmin('Тест Тем', E2E_THEME_USER);
