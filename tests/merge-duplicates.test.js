// Разовая склейка накопленных дублей (scripts/merge-duplicates.mjs, «склеить все»)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createDb } from '../server/db.js';
import { createDuplicates } from '../server/duplicates.js';
import { legacyDuplicates } from './dup-legacy.mjs';
import { cleanupGroups, mergeAll } from '../scripts/merge-duplicates.mjs';

async function base() {
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-merge-dups-'));
  const path = join(dir, 'crm.db');
  const db = createDb(path);
  const duplicates = createDuplicates(db);
  const user = db
    .prepare("INSERT INTO users (name,email,password_hash) VALUES ('Павел','p@x.test','x')")
    .run().lastInsertRowid;
  const pipeline = db.prepare("INSERT INTO pipelines (name) VALUES ('П')").run().lastInsertRowid;
  const stage = db
    .prepare("INSERT INTO stages (pipeline_id,name,kind) VALUES (?, 'Новый', 'active')")
    .run(pipeline).lastInsertRowid;
  const ids = {};
  await legacyDuplicates(db, () => {
    const company = (name, website) =>
      db.prepare('INSERT INTO companies (name,website) VALUES (?,?)').run(name, website).lastInsertRowid;
    const contact = (name, company_id, phone, email = '', position = '') =>
      db
        .prepare('INSERT INTO contacts (name,company_id,phone,email,position) VALUES (?,?,?,?,?)')
        .run(name, company_id, phone, email, position).lastInsertRowid;
    ids.firmA = company('Фирма', 'https://firm.ru');
    ids.firmB = company('Фирма-Москва', 'http://www.firm.ru/');
    ids.office = company('Офис', '');
    // один человек дважды: у второго почта и должность, у первого две сделки
    ids.ivan1 = contact('Иван Петров', ids.firmA, '+7 (900) 111-22-33');
    ids.ivan2 = contact('Петров Иван', ids.firmB, '89001112233', 'ivan@firm.ru', 'Директор');
    // общий номер офиса: одна компания, разные имена — не дубль
    ids.reception1 = contact('Анна', ids.office, '+7 495 000-00-01');
    ids.reception2 = contact('Мария', ids.office, '+7 495 000-00-01');
    // отмечены «это разные»
    ids.twinA = contact('Олег', null, '+7 900 555-55-55');
    ids.twinB = contact('Олег Б.', null, '+7 900 555-55-55');
    // разные люди с общей почтой, но без компании — по правилам склейки склеиваются
    ids.shared1 = contact('Виктория', null, '', 'manager@x.ru');
    ids.shared2 = contact('Андрей', null, '+7 900 777-77-77', 'manager@x.ru');
  });
  duplicates.dismiss('contact', [ids.twinA, ids.twinB], user);
  const deal = (contact, company) =>
    db
      .prepare('INSERT INTO deals (name,stage_id,contact_id,company_id) VALUES (?,?,?,?)')
      .run('Сделка', stage, contact, company).lastInsertRowid;
  ids.deals = [deal(ids.ivan1, ids.firmA), deal(ids.ivan1, ids.firmA), deal(ids.ivan2, ids.firmB)];
  return { dir, path, db, duplicates, user, ids };
}

test('склейка: группы по правилу защиты, главная — с большим числом сделок, пустое дописывается, откат работает', async () => {
  const { dir, db, duplicates, user, ids } = await base();
  try {
    const before = cleanupGroups(db, 'contact').map(group => group.ids);
    assert.deepEqual(before, [
      [ids.ivan1, ids.ivan2],
      [ids.shared1, ids.shared2],
    ]);
    assert.deepEqual(
      cleanupGroups(db, 'company').map(group => [group.ids, group.reasons]),
      [[[ids.firmA, ids.firmB], ['site']]],
    );

    const companies = mergeAll(db, 'company', user);
    const contacts = mergeAll(db, 'contact', user);
    assert.equal(companies.groups, 1);
    assert.equal(contacts.groups, 2);
    assert.deepEqual([companies.clash, contacts.clash], [[], []]);

    const ivan = db.prepare('SELECT * FROM contacts WHERE id=?').get(ids.ivan1);
    assert.equal(ivan.name, 'Иван Петров', 'имя главной остаётся');
    assert.equal(ivan.email, 'ivan@firm.ru', 'пустая почта дописана из второй записи');
    assert.equal(ivan.position, 'Директор');
    assert.equal(ivan.company_id, ids.firmA);
    assert.ok(db.prepare('SELECT deleted_at FROM contacts WHERE id=?').pluck().get(ids.ivan2));
    assert.equal(
      db.prepare('SELECT COUNT(*) FROM deals WHERE contact_id=? AND deleted_at IS NULL').pluck().get(ids.ivan1),
      3,
      'сделки второй записи у главной',
    );
    assert.equal(
      db.prepare('SELECT COUNT(*) FROM deals WHERE company_id=? AND deleted_at IS NULL').pluck().get(ids.firmA),
      3,
    );
    // у Андрея телефон, у Виктории нет — телефон дописан; главная — старшая (сделок поровну)
    const victoria = db.prepare('SELECT * FROM contacts WHERE id=?').get(ids.shared1);
    assert.equal(victoria.phone, '+7 900 777-77-77');
    assert.equal(
      db
        .prepare("SELECT COUNT(*) FROM entity_activity WHERE event LIKE 'Объединено с%' AND user_id=?")
        .pluck()
        .get(user),
      3,
    );
    // офис и «это разные» не тронуты
    for (const id of [ids.reception1, ids.reception2, ids.twinA, ids.twinB])
      assert.equal(db.prepare('SELECT deleted_at FROM contacts WHERE id=?').pluck().get(id), null);
    assert.deepEqual(cleanupGroups(db, 'contact'), []);

    // откат склейки Ивана из истории возвращает вторую запись и её сделку
    const merge = db
      .prepare("SELECT id FROM entity_merges WHERE kind='contact' AND target_id=?")
      .pluck()
      .get(ids.ivan1);
    db.transaction(() => duplicates.undoMerge(merge, user, () => {}))();
    assert.equal(db.prepare('SELECT deleted_at FROM contacts WHERE id=?').pluck().get(ids.ivan2), null);
    assert.equal(db.prepare('SELECT contact_id FROM deals WHERE id=?').pluck().get(ids.deals[2]), ids.ivan2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('склейка: без --apply база не меняется, с --apply нужен сотрудник', async () => {
  const { dir, path, db, user } = await base();
  db.close();
  try {
    const run = (...args) =>
      spawnSync(process.execPath, ['scripts/merge-duplicates.mjs', ...args], {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_PATH: path },
      });
    const dry = run();
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /база не изменена/);
    const check = createDb(path);
    assert.equal(check.prepare('SELECT COUNT(*) FROM contacts WHERE deleted_at IS NULL').pluck().get(), 8);
    check.close();
    assert.equal(run('--apply').status, 1, 'без --user не склеивает');
    const done = run('--apply', '--user', String(user));
    assert.equal(done.status, 0, done.stderr);
    const after = createDb(path);
    assert.equal(after.prepare('SELECT COUNT(*) FROM contacts WHERE deleted_at IS NULL').pluck().get(), 6);
    assert.equal(after.prepare('SELECT COUNT(*) FROM entity_merges').pluck().get(), 3);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('склейка: вторая почта главной записи уходит в «Почту 2», а не в примечание', async () => {
  const { dir, db, user } = await base();
  try {
    let a, b, c;
    await legacyDuplicates(db, () => {
      const put = (name, phone, email, email2 = '') =>
        db.prepare('INSERT INTO contacts (name,phone,email,email2) VALUES (?,?,?,?)').run(name, phone, email, email2)
          .lastInsertRowid;
      a = put('Сергей Мейлов', '+7 900 333-44-55', 'one@m.ru');
      b = put('Мейлов Сергей', '+7 900 333-44-55', 'two@m.ru', 'ONE@m.ru');
      c = put('Мейлов С.', '+7 900 333-44-55', 'three@m.ru, four@m.ru');
    });
    mergeAll(db, 'contact', user);
    const rows = [a, b, c].map(id => db.prepare('SELECT * FROM contacts WHERE id=?').get(id));
    const target = rows.find(row => row.deleted_at == null);
    assert.equal(target.email, 'one@m.ru');
    assert.equal(target.email2, 'two@m.ru');
    assert.equal(target.email3, 'three@m.ru, four@m.ru');
    assert.ok(!/Другая почта/.test(target.notes), 'примечание не создаётся');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
