// Прежнее имя файла базы (opencrm.db): сервер с DATABASE_PATH …/today-crm.db принимает старый файл
// вместе с журналом WAL и ничего не теряет (server/db.js, adoptLegacyDb).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { adoptLegacyDb } from '../server/db.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'db-legacy-'));

test('opencrm.db с несброшенным WAL становится today-crm.db, строки из журнала на месте', () => {
  const dir = tmp();
  const old = path.join(dir, 'opencrm.db');
  const writer = new Database(old);
  writer.pragma('journal_mode = WAL');
  writer.pragma('wal_autocheckpoint = 0');
  writer.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('из журнала')");
  // копия файлов, пока писатель держит WAL: как после сбоя, без сброса журнала в базу
  const crashed = path.join(tmp(), 'opencrm.db');
  for (const suffix of ['', '-wal', '-shm']) fs.copyFileSync(old + suffix, crashed + suffix);
  writer.close();

  const target = path.join(path.dirname(crashed), 'today-crm.db');
  assert.equal(adoptLegacyDb(target), true);
  assert.equal(fs.existsSync(crashed), false);
  assert.equal(fs.existsSync(crashed + '-wal'), false);
  const db = new Database(target);
  assert.equal(db.prepare('SELECT v FROM t').pluck().get(), 'из журнала');
  db.close();
  // второй запуск ничего не трогает
  assert.equal(adoptLegacyDb(target), false);
});

test('есть today-crm.db — старый файл не трогается; другое имя базы — тоже', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'opencrm.db'), 'старая');
  fs.writeFileSync(path.join(dir, 'today-crm.db'), 'новая');
  assert.equal(adoptLegacyDb(path.join(dir, 'today-crm.db')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'opencrm.db'), 'utf8'), 'старая');
  assert.equal(adoptLegacyDb(path.join(dir, 'demo.db')), false);
  assert.equal(fs.existsSync(path.join(dir, 'opencrm.db')), true);
});

test('оборванное переименование (журнал уже перенесён, база ещё нет) доводится до конца', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'opencrm.db'), 'база');
  fs.writeFileSync(path.join(dir, 'today-crm.db-wal'), 'журнал');
  assert.equal(adoptLegacyDb(path.join(dir, 'today-crm.db')), true);
  assert.equal(fs.readFileSync(path.join(dir, 'today-crm.db'), 'utf8'), 'база');
  assert.equal(fs.readFileSync(path.join(dir, 'today-crm.db-wal'), 'utf8'), 'журнал');
});
