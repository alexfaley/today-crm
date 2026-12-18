// «Публичный адрес CRM»: настройка app_settings.public_url
import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const { call, owner, newRole, newUser, login } = await startServer('public-url');
const memberRole = await newRole({ name: 'Без обслуживания', rights: ['deals.create', 'api.personal'] });
const member = await newUser(memberRole.id);
const memberCookie = await login(member.email);

test('GET /api/settings — public_url всем вошедшим, по умолчанию пусто', async () => {
  for (const cookie of [owner, memberCookie]) {
    const r = await call(cookie, 'GET', '/settings');
    assert.equal(r.status, 200);
    assert.equal(r.body.public_url, '');
  }
});

test('PATCH: хвостовая / убирается; путь, запрос, логин, пробел, ftp: — 400; пусто — очищает', async () => {
  let r = await call(owner, 'PATCH', '/settings', { public_url: 'https://crm.example.ru/' });
  assert.equal(r.status, 200);
  assert.equal(r.body.public_url, 'https://crm.example.ru');
  assert.equal((await call(memberCookie, 'GET', '/settings')).body.public_url, 'https://crm.example.ru');
  r = await call(owner, 'PATCH', '/settings', { public_url: 'http://10.0.0.5:3001' });
  assert.equal(r.body.public_url, 'http://10.0.0.5:3001');
  for (const bad of [
    'https://crm.example.ru/app',
    'https://crm.example.ru/?a=1',
    'https://user@crm.example.ru',
    'https://crm example.ru',
    ' https://crm.example.ru',
    'ftp://crm.example.ru',
    'crm.example.ru',
    'https://',
    42,
  ]) {
    r = await call(owner, 'PATCH', '/settings', { public_url: bad });
    assert.equal(r.status, 400, String(bad));
    assert.equal(r.body.error, 'Проверьте адрес CRM: https://crm.example.ru');
  }
  assert.equal((await call(owner, 'GET', '/settings')).body.public_url, 'http://10.0.0.5:3001');
  r = await call(owner, 'PATCH', '/settings', { public_url: '' });
  assert.equal(r.status, 200);
  assert.equal(r.body.public_url, '');
});

test('по ключу администратора — 403 «Это действие — только из браузера»', async () => {
  const issued = await call(owner, 'POST', '/me/keys', { kind: 'personal', name: 'Админ' });
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  const r = await call(
    '',
    'PATCH',
    '/settings',
    { public_url: 'https://crm.example.ru' },
    {
      Authorization: `Bearer ${issued.body.token}`,
    },
  );
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'Это действие — только из браузера');
});

test('без settings.maintenance — 403', async () => {
  const r = await call(memberCookie, 'PATCH', '/settings', { public_url: 'https://crm.example.ru' });
  assert.equal(r.status, 403);
});

// финальная проверка: адрес разбирается new URL, хранится его начало (url.origin). Обратная косая, кавычка, пустой порт,
// «?», «#», «..» и адрес длиннее 200 знаков — 400: такой адрес попал бы в строку подключения агента
test('PATCH: хранится начало адреса (origin); косая \\, кавычка, пустой порт, ? # .., длиннее 200 — 400', async () => {
  const ok = [
    ['HTTPS://CRM.Example.RU/', 'https://crm.example.ru'],
    ['https://crm.example.ru:443', 'https://crm.example.ru'],
    ['http://crm.example.ru:8080/', 'http://crm.example.ru:8080'],
    ['https://пример.рф', 'https://xn--e1afmkfd.xn--p1ai'],
    ['http://[::1]:3000', 'http://[::1]:3000'],
    [`https://${'a'.repeat(180)}.ru`, `https://${'a'.repeat(180)}.ru`],
  ];
  for (const [input, stored] of ok) {
    const r = await call(owner, 'PATCH', '/settings', { public_url: input });
    assert.equal(r.status, 200, `${input}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.public_url, stored, input);
  }
  for (const bad of [
    'https://a.ru\\api',
    'https://a\\evil.com',
    'https://a"b.ru',
    'https://a.ru:',
    'https://a.ru/?',
    'https://a.ru/#',
    'https://a.ru/..',
    'https://a.ru/.',
    'https://:pass@a.ru',
    'https://a<b.ru',
    'javascript://a.ru',
    `https://${'a'.repeat(200)}.ru`,
    // введено 194 знака, а после punycode адрес длиннее 200
    `https://${Array(4).fill('я'.repeat(45)).join('.')}.ru`,
  ]) {
    const r = await call(owner, 'PATCH', '/settings', { public_url: bad });
    assert.equal(r.status, 400, bad);
    assert.equal(r.body.error, 'Проверьте адрес CRM: https://crm.example.ru', bad);
  }
  assert.equal((await call(owner, 'GET', '/settings')).body.public_url, `https://${'a'.repeat(180)}.ru`);
  await call(owner, 'PATCH', '/settings', { public_url: '' });
});
