// Порядок списков по имени контакта и компании. Роль без see.contact_details видит
// имя-почту и имя-телефон как «скрыто»; место такой записи в алфавите не должно выдавать первые буквы скрытого имени.
// Администратор по-прежнему видит порядок по настоящим именам.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const { db, call, login, owner, newRole, newUser, newPipeline } = await startServer('search-name-sort');
const pipe = await newPipeline('Воронка имён');
const role = await newRole({
  name: 'Без контактных данных',
  deal_scope: 'all',
  rights: ['deals.create', 'contacts.create', 'section.base', 'section.files', 'see.files'],
});
const person = await newUser(role.id);
const mine = await login(person.email);

const make = async (path, body) => {
  const r = await call(owner, 'POST', path, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
// три скрытых имени: настоящий порядок (c, a, b) не совпадает ни с порядком номеров вверх (поиск), ни вниз (выбор,
// сделки), поэтому по месту в списке видно, сортировали по скрытому имени или нет
const NAMES = ['mmm@example.test', 'zzz@example.test', 'aaa@example.test'];
const PHONES = ['+7 999 000-11-22', '+7 999 000-33-44', '+7 111 000-11-22'];
const contacts = [],
  companies = [];
for (const name of NAMES) contacts.push(await make('/contacts', { name, position: 'Вектор' }));
// у каждой компании свой сайт: одинаковый — дубль (server/duplicate-guard.js)
for (const [i, name] of PHONES.entries())
  companies.push(await make('/companies', { name, website: `vektor${i}.example.test` }));
const stage = db.prepare('SELECT id FROM stages WHERE pipeline_id=? ORDER BY sort_order,id').get(pipe.id).id;
const deals = [];
for (const i of [0, 1, 2])
  deals.push(
    (
      await make('/deals', {
        name: `Сделка ${i}`,
        stage_id: stage,
        contact_id: contacts[i].id,
        company_id: companies[i].id,
      })
    ).id,
  );
const idsOf = list => list.map(x => x.id);
const real = rows => [rows[2], rows[0], rows[1]]; // по настоящим именам: aaa, mmm, zzz / «+7 111», «+7 999 000-11», «+7 999 000-33»
const asc = rows => [...rows];
const desc = rows => [...rows].reverse();
const only = (list, rows) => list.filter(id => rows.includes(id));
const Q = '%D0%B2%D0%B5%D0%BA%D1%82%D0%BE%D1%80';

test('выбор контактов и компаний: скрытое имя не выдаёт алфавитное место', async () => {
  for (const [label, url, rows] of [
    ['contacts', `/contacts?q=${Q}`, idsOf(contacts)],
    ['companies', '/companies?q=vektor', idsOf(companies)],
  ]) {
    const seen = only(idsOf((await call(mine, 'GET', url)).body), rows);
    const admin = only(idsOf((await call(owner, 'GET', url)).body), rows);
    assert.deepEqual(seen, desc(rows), `${label}: у роли без данных скрытые идут по номеру, не по буквам`);
    assert.deepEqual(admin, real(rows), `${label}: у администратора по настоящему имени`);
  }
});

test('поиск: хвост выдачи по скрытому имени тоже без алфавита', async () => {
  const mineBody = (await call(mine, 'GET', `/search?q=${Q}`)).body,
    adminBody = (await call(owner, 'GET', `/search?q=${Q}`)).body;
  const rows = idsOf(contacts);
  assert.deepEqual(only(idsOf(mineBody.contacts), rows), asc(rows));
  assert.deepEqual(only(idsOf(adminBody.contacts), rows), real(rows));
  const co = idsOf(companies);
  assert.deepEqual(only(idsOf((await call(mine, 'GET', '/search?q=vektor')).body.companies), co), asc(co));
  assert.deepEqual(only(idsOf((await call(owner, 'GET', '/search?q=vektor')).body.companies), co), real(co));
});

test('сделки: сортировка по контакту и компании идёт по тому, что видит роль', async () => {
  for (const key of ['contact', 'company']) {
    const url = `/deals?pipeline_id=${pipe.id}&sort=${key}&dir=asc`;
    const seen = only(idsOf((await call(mine, 'GET', url)).body), deals);
    const admin = only(idsOf((await call(owner, 'GET', url)).body), deals);
    assert.deepEqual(seen, desc(deals), `${key}: роли без данных — по хвосту «обновлено, номер»`);
    assert.deepEqual(admin, real(deals), `${key}: администратору по настоящему имени`);
  }
});

// выбор записи для файла: по скрытому имени (имя-почта) роль без контактных данных ничего не находит
test('file-targets: часть скрытого имени не находит запись', async () => {
  const secret = await make('/contacts', { name: 'secretname@example.test', position: 'Тайна' });
  const co = await make('/companies', { name: 'secretco@example.test' });
  const hit = async (cookie, url, id) => {
    const r = await call(cookie, 'GET', url);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return (Array.isArray(r.body) ? r.body : r.body.items).some(x => x.id === id);
  };
  // «secret» — слово без цифр и «@», из запроса не выбрасывается: найти по нему можно только по сырому имени
  assert.equal(await hit(mine, '/file-targets?kind=contact&q=secret', secret.id), false);
  assert.equal(await hit(mine, '/file-targets?kind=company&q=secret', co.id), false);
  assert.equal(await hit(owner, '/file-targets?kind=contact&q=secret', secret.id), true);
  assert.equal(await hit(owner, '/file-targets?kind=company&q=secret', co.id), true);
});
