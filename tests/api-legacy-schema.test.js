// Миграция старой базы: контакты и компании получают ответственного и адрес, заметки — закрепление.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { expectFields, peek } from './api-harness.mjs';

// схема базы до появления ответственного, адреса и закрепления заметок
const OLD_SCHEMA = [
  `CREATE TABLE companies (id INTEGER PRIMARY KEY, name TEXT NOT NULL, website TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT)`,
  `CREATE TABLE contacts (id INTEGER PRIMARY KEY, name TEXT NOT NULL, company_id INTEGER,
    phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', position TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT)`,
  'CREATE TABLE deal_card_layouts (pipeline_id INTEGER PRIMARY KEY, fields_json TEXT NOT NULL)',
  `CREATE TABLE notes (id INTEGER PRIMARY KEY, deal_id INTEGER NOT NULL, user_id INTEGER, body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  "INSERT INTO companies (name,tags) VALUES ('Legacy company','Партнёр')",
  "INSERT INTO contacts (name,company_id,tags) VALUES ('Legacy person',1,'ЛПР')",
  `INSERT INTO deal_card_layouts (pipeline_id,fields_json) VALUES (1,'["client","amount"]')`,
];

test('старая база получает ответственного у контактов и компаний, данные не теряются', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'today-crm-migrate-'));
  const oldFile = join(workDir, 'legacy.db');
  try {
    const before = new Database(oldFile);
    for (const statement of OLD_SCHEMA) before.exec(statement);
    before.close();

    const dbModule = await import('../server/db.js');
    const { createDb } = dbModule;
    const after = createDb(oldFile);
    try {
      const company = peek(after, 'SELECT name,tags,owner_id FROM companies WHERE id=1');
      const contact = peek(after, 'SELECT name,tags,owner_id FROM contacts WHERE id=1');
      expectFields(company, { name: 'Legacy company' });
      expectFields(contact, { tags: 'ЛПР', owner_id: null });
      assert.equal(peek(after, 'SELECT address FROM companies WHERE id=1').address, '');
      const noteColumns = after.prepare('PRAGMA table_info(notes)').all();
      assert.ok(noteColumns.map(column => column.name).includes('pinned'));
      assert.deepEqual(peek(after, 'SELECT fields_json,show_avatar FROM deal_card_layouts WHERE pipeline_id=1'), {
        fields_json: '["client","price"]',
        show_avatar: 1,
      });
    } finally {
      after.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
