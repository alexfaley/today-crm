// Ключ разговора мессенджера: секрет comms_thread_secret создаёт подготовка базы
// (createDb в основном процессе), threadKey только читает — ключ есть и у потока отчёта на базе только для чтения
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDb } from '../server/db.js';
import { threadKey, useThreadSecret } from '../server/comms/thread-key.js';

const dir = mkdtempSync(join(tmpdir(), 'today-thread-key-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const SECRET_SQL = "SELECT value FROM app_settings WHERE key='comms_thread_secret'";

test('свежая база после подготовки уже держит секрет ключа разговора, повторная подготовка его не меняет', () => {
  const path = join(dir, 'fresh.db');
  const db = createDb(path);
  const secret = db.prepare(SECRET_SQL).pluck().get();
  db.close();
  assert.match(secret, /^[0-9a-f]{64}$/);
  const again = createDb(path);
  assert.equal(again.prepare(SECRET_SQL).pluck().get(), secret);
  again.close();
});

test('база только для чтения, открытая после подготовки, даёт тот же ключ разговора и ничего не пишет', () => {
  const path = join(dir, 'readonly.db');
  const db = createDb(path);
  useThreadSecret(db);
  const key = threadKey(1, 'whatsapp', '+7 916 123-45-67');
  assert.match(key, /^[\w-]{22}$/);
  // написание номера не важно, ник и другой канал — другой разговор
  assert.equal(threadKey(1, 'whatsapp', '+79161234567'), key);
  assert.notEqual(threadKey(1, 'telegram', '@oleg'), key);
  db.close();

  const readonly = new Database(path, { readonly: true });
  useThreadSecret(readonly);
  assert.equal(threadKey(1, 'whatsapp', '+7 916 123-45-67'), key);
  readonly.close();
});
