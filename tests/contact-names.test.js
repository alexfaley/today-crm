// Имя и фамилия контакта отдельно: словарь раскладывает строку целиком, форма шлёт два поля,
// строка name остаётся в том порядке, как записали; запись name в обход — целиком в «Имя».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitName } from '../server/person-name.js';
import { cookieClient, openServer } from './api-harness.mjs';

test('словарь имён: имя и фамилия в любом порядке, отчество к имени, спорное — целиком в имя', () => {
  assert.deepEqual(splitName('Наталья Яфизова'), { first: 'Наталья', last: 'Яфизова', sure: true });
  assert.deepEqual(splitName('Енютина Анна'), { first: 'Анна', last: 'Енютина', sure: true });
  assert.deepEqual(splitName('Иванов Пётр Сергеевич'), { first: 'Пётр Сергеевич', last: 'Иванов', sure: true });
  assert.deepEqual(splitName('Дмитрий Прохоревич'), { first: 'Дмитрий', last: 'Прохоревич', sure: true });
  assert.deepEqual(splitName('Ирина Ким'), { first: 'Ирина', last: 'Ким', sure: true });
  assert.equal(splitName('Грищенко (Стрелкова) Анна Андреевна').sure, false);
  assert.equal(splitName('Т-Мобайл — Енютина Анна').sure, false);
  assert.equal(splitName('ООО Ромашка').sure, false);
  assert.deepEqual(splitName('Мир Танков'), { first: 'Мир Танков', last: '', sure: false });
});

test('контакт: имя и фамилия через API и формы', async () => {
  const { db, base, close } = await openServer('names');
  const call = cookieClient(base);
  const row = id => db.prepare('SELECT name,first_name,last_name FROM contacts WHERE id=?').get(id);
  try {
    await call('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'admin-password-1' });
    // форма: два поля
    const a = (await call('/contacts', 'POST', { first_name: 'Анна', last_name: 'Енютина' }, 201)).id;
    assert.deepEqual(row(a), { name: 'Анна Енютина', first_name: 'Анна', last_name: 'Енютина' });
    // строка целиком: порядок как записали, раскладка — словарь
    const b = (await call('/contacts', 'POST', { name: 'Захаренкова  Ольга' }, 201)).id;
    assert.deepEqual(row(b), { name: 'Захаренкова Ольга', first_name: 'Ольга', last_name: 'Захаренкова' });
    // правка фамилии сохраняет порядок «Фамилия Имя»
    await call(`/contacts/${b}`, 'PATCH', { first_name: 'Ольга', last_name: 'Петрова' });
    assert.deepEqual(row(b), { name: 'Петрова Ольга', first_name: 'Ольга', last_name: 'Петрова' });
    // пусто всё — нельзя
    await call(`/contacts/${a}`, 'PATCH', { first_name: '', last_name: '' }, 400);
    // запись name в обход (перенос, старые скрипты) — целиком в «Имя»
    db.prepare("UPDATE contacts SET name='Мир Танков' WHERE id=?").run(a);
    assert.deepEqual(row(a), { name: 'Мир Танков', first_name: 'Мир Танков', last_name: '' });
    // API v4 отдаёт first_name и last_name
    const key = (await call('/integrations/keys', 'POST', { name: 'Чтение', scopes: ['crm:read'] }, 201)).token;
    const v4 = await (await fetch(`${base}/v4/contacts/${b}`, { headers: { Authorization: `Bearer ${key}` } })).json();
    assert.equal(v4.first_name, 'Ольга');
    assert.equal(v4.last_name, 'Петрова');
    // контакт сделки — с именем и фамилией
    const stage = db.prepare("SELECT id FROM stages WHERE kind='active' LIMIT 1").get();
    const deal = (await call('/deals', 'POST', { name: 'Сделка', stage_id: stage.id }, 201)).id;
    await call(`/deals/${deal}/contacts/new`, 'POST', { first_name: 'Иван', last_name: 'Петров' }, 201);
    const linked = (await call(`/deals/${deal}`)).contacts[0];
    assert.equal(linked.first_name, 'Иван');
    assert.equal(linked.last_name, 'Петров');
  } finally {
    await close();
  }
});
