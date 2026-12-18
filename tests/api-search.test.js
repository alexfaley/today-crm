// Глобальный поиск и страница поиска: группы, пределы, фильтры, защита от мусора в параметрах.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasId, startApi, uniqueToken } from './api-harness.mjs';

const api = await startApi('search');
const { admin } = api;
const word = uniqueToken();
const company = await admin.post('/companies', { name: `${word} Ltd`, tags: 'Ключевой клиент, Партнёр' }, 201);
await admin.patch(`/companies/${company.id}`, { tags: 'Ключевой клиент, Партнёр' });
const contact = await admin.post('/contacts', { name: `${word} Person`, company_id: company.id }, 201);
const deal = await admin.post(
  '/deals',
  {
    name: `${word} Pilot`,
    stage_id: api.stages[0].id,
    company_id: company.id,
    contact_id: contact.id,
    owner_id: api.owner.id,
  },
  201,
);
const emptyAnswer = { deals: [], contacts: [], companies: [], totals: { deals: 0, contacts: 0, companies: 0 } };
const find = query => admin.get(`/search?${query}`);

test('запрос находит сделку, контакт и компанию, в том числе по названию компании', async () => {
  const found = await find(`q=${word}`);
  assert.ok(hasId(found.deals, deal.id));
  assert.ok(hasId(found.contacts, contact.id));
  assert.ok(hasId(found.companies, company.id));
  assert.ok(hasId((await find(`q=${word}%20Ltd`)).contacts, contact.id));
  assert.ok(hasId((await find(`q=${encodeURIComponent('ключевой')}`)).companies, company.id));
});

test('слишком короткий запрос, пустой запрос и символы подстановки ничего не возвращают', async () => {
  assert.deepEqual(await find('q=x'), emptyAnswer);
  assert.deepEqual(await find(''), emptyAnswer);
  assert.deepEqual(await find('q=%25%25'), emptyAnswer);
});

test('предел и смещение: общее число остаётся полным, неверный предел не ломает ответ', async () => {
  const limited = await find(`limit=1&q=${word}`);
  for (const group of [limited.deals, limited.contacts, limited.companies]) assert.ok(group.length <= 1);
  assert.ok(limited.totals.contacts >= limited.contacts.length);
  const onlyContacts = await find(`limit=1&offset=0&kind=contacts&q=${word}`);
  assert.deepEqual(onlyContacts.deals, []);
  assert.equal(onlyContacts.totals.contacts, limited.totals.contacts);
  for (const bad of ['abc', '-5', '999']) {
    assert.ok(Array.isArray((await find(`limit=${bad}&q=${word}`)).deals), bad);
  }
});

test('фильтры страницы поиска: воронка, статус, менеджер, период', async () => {
  assert.ok((await find('browse=1')).deals.length > 0);
  assert.ok(hasId((await find('browse=1')).deals, deal.id));
  assert.ok(hasId((await find(`q=${word}&pipelines=${api.pipeline.id}`)).deals, deal.id));
  const elsewhere = await find(`q=${word}&pipelines=999999`);
  assert.equal(elsewhere.deals.length, 0);
  assert.equal(hasId(elsewhere.contacts, contact.id), false);
  for (const kind of ['active', 'won', 'lost']) {
    const rows = (await find(`browse=1&states=${kind}`)).deals;
    assert.ok(
      rows.every(row => row.stage_kind === kind),
      kind,
    );
  }
  assert.equal((await find('browse=1&owners=999999')).deals.length, 0);
  assert.ok(hasId((await find('browse=1&days=7')).deals, deal.id));
});

test('свои даты включительно; будущее и прошлое дают пусто; подмена в параметрах безвредна', async () => {
  // дни поиска — московские
  const today = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
  assert.ok(hasId((await find(`from=${today}&to=${today}`)).deals, deal.id));
  assert.equal((await find('from=2099-01-01')).deals.length, 0);
  assert.equal((await find('to=2000-01-01')).deals.length, 0);
  const sneaky = encodeURIComponent("2026-01-01') OR 1=1--");
  assert.ok(Array.isArray((await find(`browse=1&from=${sneaky}`)).deals));
  const pipelines = encodeURIComponent('1);DROP TABLE deals;--');
  const states = encodeURIComponent("won') OR 1=1--");
  assert.ok(Array.isArray((await find(`browse=1&pipelines=${pipelines}&states=${states}`)).deals));
  assert.ok(hasId((await find(`q=${word}`)).deals, deal.id), 'таблицы на месте');
});
