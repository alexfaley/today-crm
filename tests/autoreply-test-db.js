// Этот модуль импортируем первым. Даже случайный статический импорт core.js до startApi
// должен открыть только временную базу. Сам startApi затем создаст свой каталог.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'today-auto-'));
after(() => rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, {
  DATABASE_PATH: join(dir, 'copy.db'),
  UPLOAD_DIR: join(dir, 'uploads'),
  NODE_ENV: 'test',
  TODAY_CRM_WEBHOOK_WORKER: '0',
});

export function temporaryDb() {
  const file = process.env.DATABASE_PATH;
  assert.ok(file && dirname(dirname(resolve(file))) === resolve(tmpdir()), 'Нужна временная база автоответов');
  return file;
}
temporaryDb();
