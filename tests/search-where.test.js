// «Где нашлось» и порядок выдачи поиска: совпавшие в названии контакты и компании идут первыми, под строкой
// подсказки — поле и кусок текста, если совпало не название. Скрытое от роли поле «где нашлось» не показывает.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'today-search-details-'));
const path = join(dir, 'crm.db');
execFileSync(
  process.execPath,
  ['scripts/seed-scale.mjs', path, '--deals', '300', '--pipelines', '3', '--users', '12'],
  {
    env: { ...process.env, NODE_ENV: 'test' },
    stdio: 'pipe',
  },
);
process.env.DATABASE_PATH = path;
process.env.UPLOAD_DIR = join(dir, 'uploads');
process.env.NODE_ENV = 'test';
const { app } = await import('../server/index.js');
const core = await import('../server/core.js');
const { db } = core;

const RIGHTS = [
  'deals.create',
  'deals.edit',
  'contacts.create',
  'contacts.edit',
  'tasks.create',
  'notes.create',
  'see.contact_details',
  'see.files',
  'see.notes',
  'section.base',
];
let server, base, admin, noDetails, F;
const call = async (cookie, method, url, body) => {
  const response = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  assert.ok(response.status < 300, `${method} ${url}: ${response.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
};
const login = async email => {
  const r = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: email.endsWith('@load.test') ? 'load-test-only' : 'person-password' }),
  });
  assert.equal(r.status, 200, `вход ${email}`);
  return r.headers.get('set-cookie').split(';')[0];
};

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  admin = await login('load01@load.test');
  const tg = await call(admin, 'POST', '/custom-fields', {
    entity_type: 'contact',
    field_type: 'text',
    name: 'Telegram',
  });
  const note = await call(admin, 'POST', '/custom-fields', {
    entity_type: 'company',
    field_type: 'text',
    name: 'Вид деятельности',
  });
  F = { tg, note };
  F.cName = await call(admin, 'POST', '/companies', { name: 'Тестовая лаборатория', address: 'Казань' });
  F.cEstest = await call(admin, 'POST', '/companies', {
    name: 'Ромашка Эксперт',
    address: 'Деятельность в области естественных наук',
  });
  F.cWord = await call(admin, 'POST', '/companies', { name: 'Ярославские тесты' });
  F.cLate = await call(admin, 'POST', '/companies', {
    name: 'Яблоко',
    website: 'https://apple-testing.example.test',
    tags: 'тестовая группа',
  });
  await call(admin, 'PUT', `/custom-fields/${note.id}/values/${F.cLate.id}`, {
    value: 'Нагрузочное тестирование сайтов и приложений',
  });
  F.person = await call(admin, 'POST', '/contacts', {
    name: 'Яснов Пётр',
    position: 'Руководитель отдела тестирования',
    email: 'yasnov@example.test',
  });
  await call(admin, 'PUT', `/custom-fields/${tg.id}/values/${F.person.id}`, { value: '@yasnov_tg' });
  F.byName = await call(admin, 'POST', '/contacts', { name: 'Тестов Алексей' });
  F.byCompany = await call(admin, 'POST', '/contacts', { name: 'Аврамов Иван', company_id: F.cName.id });
  const stage = db.prepare("SELECT id FROM stages WHERE kind='active' ORDER BY id LIMIT 1").get();
  F.deal = await call(admin, 'POST', '/deals', {
    name: 'Поставка',
    stage_id: stage.id,
    source: 'Выставка ТестЭкспо',
    tags: 'тендер',
  });
  const rights = RIGHTS.filter(code => code !== 'see.contact_details');
  const role = await call(admin, 'POST', '/roles', {
    name: 'Без контактов',
    kind: 'staff',
    deal_scope: 'all',
    pipeline_scope: 'all',
    rights,
  });
  await call(admin, 'POST', '/users', {
    name: 'Без контактов',
    email: 'nodet@example.test',
    password: 'person-password',
    role_id: role.id,
  });
  noDetails = await login('nodet@example.test');
});
after(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});
const search = (cookie, q, extra = '') => call(cookie, 'GET', `/search?q=${encodeURIComponent(q)}&limit=50${extra}`);
const startsTest = name => /(^|\s)тест/i.test(name);

test('«тест» находит слова с этого начала, не «естественных»', async () => {
  const ids = (await search(admin, 'тест')).companies.map(c => c.id);
  assert.ok(ids.includes(F.cName.id) && ids.includes(F.cWord.id), JSON.stringify(ids));
  assert.ok(!ids.includes(F.cEstest.id), 'выписка «естественных наук» не находит «тест»');
});

test('совпавшие в названии — первыми, остальные по алфавиту, страницы не ломаются', async () => {
  const names = (await search(admin, 'тест')).companies.map(c => c.name);
  const own = names.filter(startsTest);
  assert.ok(own.length >= 2);
  assert.deepEqual(names.slice(0, own.length), own, names.join('|'));
  assert.deepEqual(
    own,
    [...own].sort((a, b) => a.localeCompare(b, 'ru')),
  );
  assert.ok(names.slice(own.length).every(n => !startsTest(n)));
  assert.equal(names[names.length - 1], 'Яблоко');
  const contacts = (await search(admin, 'тест')).contacts.map(c => c.name);
  assert.equal(contacts[0], 'Тестов Алексей', contacts.join('|'));
  assert.ok(contacts.indexOf('Яснов Пётр') > 0);
  const paged = [];
  for (let i = 0; i < names.length; i++)
    paged.push(
      (await call(admin, 'GET', `/search?q=${encodeURIComponent('тест')}&limit=1&offset=${i}&kind=companies`))
        .companies[0].name,
    );
  assert.deepEqual(paged, names);
});

test('«где нашлось»: поле и кусок текста, если совпало не название', async () => {
  const r = await search(admin, 'тест');
  const by = (list, id) => list.find(x => x.id === id);
  assert.equal(by(r.companies, F.cName.id).found, undefined, 'совпало в названии: пояснения нет');
  assert.equal(by(r.contacts, F.byName.id).found, undefined);
  const late = by(r.companies, F.cLate.id).found;
  assert.ok(late && ['website', 'tags', 'custom'].includes(late.field), JSON.stringify(late));
  assert.match(late.text, /тест/i);
  const person = by(r.contacts, F.person.id).found;
  assert.equal(person.field, 'position');
  assert.match(person.text, /тестирования/);
  assert.equal(by(r.contacts, F.byCompany.id).found?.field, 'company');
  const custom = (await search(admin, 'нагрузочное')).companies[0].found;
  assert.deepEqual([custom.field, custom.label], ['custom', 'Вид деятельности']);
  assert.match(custom.text, /Нагрузочное тестирование/);
  const dealFound = (await search(admin, 'тестэкспо')).deals.find(d => d.id === F.deal.id);
  assert.equal(dealFound.found.field, 'source');
  assert.match(dealFound.found.text, /ТестЭкспо/);
});

test('скрытое поле роли «где нашлось» не показывает и не находит', async () => {
  const mail = (await search(admin, 'yasnov@example.test')).contacts.find(c => c.id === F.person.id);
  assert.equal(mail.found.field, 'email');
  const nick = (await search(admin, 'yasnov_tg')).contacts.find(c => c.id === F.person.id);
  assert.deepEqual([nick.found.field, nick.found.label], ['custom', 'Telegram']);
  for (const q of ['yasnov@example.test', 'yasnov_tg', 'example.test']) {
    const r = await search(noDetails, q);
    assert.ok(!r.contacts.some(c => c.id === F.person.id), `${q}: ${JSON.stringify(r.contacts)}`);
  }
  const hit = (await search(noDetails, 'тестирования')).contacts.find(c => c.id === F.person.id);
  assert.equal(hit.found.field, 'position');
  assert.ok(!JSON.stringify(hit).includes('yasnov'), JSON.stringify(hit));
  const raw = await call(admin, 'POST', '/contacts', { name: 'secret.person@example.test', position: 'Тестировщик' });
  const row = (await search(noDetails, 'тестировщик')).contacts.find(c => c.id === raw.id);
  assert.ok(row && !JSON.stringify(row).includes('secret.person'), JSON.stringify(row));
});
