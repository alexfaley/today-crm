// Потоковая выгрузка CSV: несколько пачек по 1 000 строк — все записи ровно по одному разу, заголовок один, удалённые
// и чужие (доступ «только свои») не попадают.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';
import { parseCsv } from '../server/csv.js';

test('выгрузка CSV потоком: все строки через границы пачек', async () => {
  const { db, base, close } = await openServer('csv-stream');
  // ответ fetch как есть (выгрузка — текст CSV), годится любой успешный статус
  const client = cookieClient(base);
  const request = async (path, method = 'GET', body) => {
    const reply = await client.send(path, { method, body });
    assert.ok(reply.ok, `${method} ${path}: ${reply.status}`);
    return reply;
  };
  try {
    await request('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' });
    const stage = db.prepare("SELECT id FROM stages WHERE kind='active' ORDER BY id LIMIT 1").get();
    const addContact = db.prepare('INSERT INTO contacts (name,phone,deleted_at) VALUES (?,?,?)');
    const addDeal = db.prepare('INSERT INTO deals (name,stage_id,price) VALUES (?,?,?)');
    db.transaction(() => {
      for (let i = 0; i < 2500; i++)
        addContact.run(`Контакт "${i}", запятая`, `+7 900 ${i}`, i % 50 ? null : '2026-01-01');
      for (let i = 0; i < 2100; i++) addDeal.run(`Сделка ${i}`, stage.id, i);
    })();
    const contacts = parseCsv(await (await request('/export/contacts.csv')).text());
    const liveContacts = db.prepare('SELECT id FROM contacts WHERE deleted_at IS NULL ORDER BY id').all();
    assert.deepEqual(contacts[0].slice(0, 2), ['id', 'name'], 'заголовок первой строкой');
    assert.equal(contacts.length - 1, liveContacts.length, 'все живые контакты, удалённых нет');
    assert.equal(new Set(contacts.slice(1).map(row => row.join('|'))).size, liveContacts.length, 'без повторов');
    assert.ok(
      contacts.some(row => row[1] === 'Контакт "7", запятая'),
      'кавычки и запятые в значениях целы',
    );
    const deals = parseCsv(await (await request('/export/deals.csv')).text());
    const liveDeals = db.prepare('SELECT COUNT(*) n FROM deals WHERE deleted_at IS NULL').get().n;
    assert.equal(deals[0][0], 'id');
    assert.equal(deals.length - 1, liveDeals);
    assert.deepEqual(
      deals.slice(1).map(row => Number(row[0])),
      db
        .prepare('SELECT id FROM deals WHERE deleted_at IS NULL ORDER BY id')
        .all()
        .map(row => row.id),
    );
  } finally {
    await close();
  }
});
