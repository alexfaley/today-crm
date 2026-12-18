// Коннектор Telegram для своей установки CRM (connectors/telegram/serve.mjs, compose.telegram.yaml) и то, как CRM
// передаёт ему страницу подключения (server/telegram-connector.js). Мост и страница те же, что в облаке: их правила
// проверяют tests/cloud-telegram-*.test.js, здесь — только то, чем своя установка отличается.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { once } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLOT, loadKey, settings, single } from '../connectors/telegram/serve.mjs';
import { connectorBase, connectorHooks, registerTelegramConnector } from '../server/telegram-connector.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const cookie = 'c'.repeat(64);

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

test('коннектор: настройки по умолчанию и строгая проверка адресов и приложения Telegram', () => {
  const plain = settings({});
  assert.equal(plain.crm, 'http://today-crm:3001');
  assert.equal(plain.hookBase, 'http://telegram:3088');
  assert.equal(plain.app, undefined, 'без приложения — только боты');
  const app = settings({ TELEGRAM_API_ID: '123456', TELEGRAM_API_HASH: 'ab'.repeat(16) });
  assert.deepEqual(app.app, { apiId: 123456, apiHash: 'ab'.repeat(16) });
  for (const env of [
    { TELEGRAM_CRM_URL: 'ftp://crm' },
    { TELEGRAM_CRM_URL: 'http://user:pass@crm:3001' },
    { TELEGRAM_CRM_URL: 'http://crm:3001/api' },
    { TELEGRAM_HOOK_URL: 'https://telegram:3088' },
    { TELEGRAM_HOOK_URL: 'http://telegram' },
    { TELEGRAM_API_ID: '123456' },
    { TELEGRAM_API_ID: 'abc', TELEGRAM_API_HASH: 'ab'.repeat(16) },
    { TELEGRAM_API_ID: '123456', TELEGRAM_API_HASH: 'short' },
  ])
    assert.throws(() => settings(env), JSON.stringify(env));
});

test('коннектор: ключ создаётся один раз с правами 0600 и не перезаписывается', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-connector-'));
  const first = loadKey(dir);
  assert.equal(first.length, 32);
  assert.equal(statSync(join(dir, 'telegram.key')).mode & 0o777, 0o600);
  assert.deepEqual(loadKey(dir), first);
  writeFileSync(join(dir, 'telegram.key'), 'short');
  assert.throws(() => loadKey(dir), /повреждён/);
});

test('коннектор: страница подключения одной CRM — владелец проверяется у CRM, запись без своего Origin', async t => {
  const asked = [];
  const crm = 'http://today-crm:3001';
  const request = async (url, options) => {
    asked.push([url, options.headers.cookie]);
    if (url === crm + '/api/me') return Response.json({ role_kind: 'owner' });
    if (url === crm + '/api/integrations/links') return Response.json([]);
    // Telegram не узнал токен бота
    if (url.startsWith('https://api.telegram.org/bot'))
      return Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 });
    return new Response(null, { status: 404 });
  };
  const db = new Database(':memory:');
  const { bridge, web } = single({ crm, hookBase: 'http://telegram:3088', db, key: Buffer.alloc(32, 7), request });
  t.after(async () => {
    await bridge.close();
    db.close();
  });
  const { server, url } = await listen(web);
  t.after(() => server.close());
  assert.equal((await fetch(url + '/healthz')).status, 200);
  // организация одна: другое имя — 404
  assert.equal((await fetch(url + '/telegram/sever/', { headers: { 'X-Telegram-View': 'settings' } })).status, 404);
  const status = await fetch(url + '/telegram/crm/', {
    headers: { 'X-Telegram-View': 'settings', cookie: 'today_session=' + cookie },
  });
  assert.equal(status.status, 200);
  assert.ok(await status.json());
  assert.deepEqual(asked.slice(0, 2), [
    [crm + '/api/me', 'today_session=' + cookie],
    [crm + '/api/integrations/links', 'today_session=' + cookie],
  ]);
  // запись принимается без Origin: его сверила CRM, через которую пришёл браузер
  const cancel = await fetch(url + '/telegram/crm/', {
    method: 'POST',
    headers: {
      'X-Telegram-View': 'settings',
      cookie: 'today_session=' + cookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'action=cancel',
  });
  // Origin не спрашивали (не 403): ответил сам мост — отменять нечего
  assert.notEqual(cancel.status, 403);
  assert.match((await cancel.json()).error ?? '', /\S/);
  // неверный токен бота — понятный текст, а не «нет связи»
  const bot = await fetch(url + '/telegram/crm/', {
    method: 'POST',
    headers: {
      'X-Telegram-View': 'settings',
      cookie: 'today_session=' + cookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ action: 'bot', botToken: '1234567:' + 'A'.repeat(35), consent: '1' }),
  });
  assert.equal(bot.status, 400);
  assert.equal((await bot.json()).error, 'Проверьте токен Telegram Bot.');
  // не владелец — отказ
  const denied = single({
    crm,
    hookBase: 'http://telegram:3088',
    db: new Database(':memory:'),
    key: Buffer.alloc(32, 7),
    request: async () => Response.json({ role_kind: 'manager' }),
  });
  t.after(() => denied.bridge.close());
  const other = await listen(denied.web);
  t.after(() => other.server.close());
  const refused = await fetch(other.url + '/telegram/crm/', {
    headers: { 'X-Telegram-View': 'settings', cookie: 'today_session=' + cookie },
  });
  assert.equal(refused.status, 403);
  assert.equal(SLOT.name, 'crm');
});

test('CRM: /telegram/ передаётся коннектору — только своя запись, одна кука сессии, предел тела', async t => {
  assert.equal(connectorBase(''), null);
  assert.throws(() => connectorBase('http://telegram:3087/telegram'));
  assert.throws(() => connectorBase('https://telegram:3087'));
  assert.equal(registerTelegramConnector(express(), { base: null }), false, 'без адреса коннектора маршрута нет');

  const seen = [];
  let down = false;
  const request = async (url, options) => {
    if (down) throw Error('connect ECONNREFUSED');
    seen.push({ url, ...options, body: options.body?.toString() });
    if (options.method === 'POST')
      return new Response(null, { status: 303, headers: { location: 'https://evil.example/' } });
    return Response.json({ bot: {} }, { headers: { 'x-secret': 'no' } });
  };
  const app = express();
  registerTelegramConnector(app, { base: 'http://telegram:3087', request });
  const { server, url } = await listen(app);
  t.after(() => server.close());
  const host = new URL(url).host;

  const read = await fetch(url + '/telegram/', {
    headers: {
      'X-Telegram-View': 'settings',
      cookie: `other=1; today_session=${cookie}; theme=dark`,
      authorization: 'Bearer tcrm_secret',
    },
  });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { bot: {} });
  assert.equal(read.headers.get('x-secret'), null);
  assert.equal(seen[0].url, 'http://telegram:3087/telegram/crm/');
  assert.deepEqual(seen[0].headers, { cookie: 'today_session=' + cookie, 'x-telegram-view': 'settings' });

  const form = { 'content-type': 'application/x-www-form-urlencoded', cookie: 'today_session=' + cookie };
  // чужая страница не пишет
  for (const headers of [{ origin: 'https://evil.example' }, {}, { origin: url, 'sec-fetch-site': 'cross-site' }]) {
    const res = await fetch(url + '/telegram/', {
      method: 'POST',
      headers: { ...form, ...headers },
      body: 'action=cancel',
    });
    assert.equal(res.status, 403, JSON.stringify(headers));
  }
  assert.equal(seen.length, 1);
  // своя страница: тело как есть, переход — только внутри CRM
  const own = await fetch(url + '/telegram/', {
    method: 'POST',
    redirect: 'manual',
    headers: { ...form, origin: 'http://' + host },
    body: 'action=cancel',
  });
  assert.equal(own.status, 303);
  assert.equal(own.headers.get('location'), '/');
  assert.equal(seen[1].body, 'action=cancel');
  assert.equal(seen[1].headers['content-type'], 'application/x-www-form-urlencoded');
  // больше 16 КБ — 413, коннектору не уходит
  const big = await fetch(url + '/telegram/', {
    method: 'POST',
    headers: { ...form, origin: 'http://' + host },
    body: 'action=cancel&x=' + 'a'.repeat(20000),
  });
  assert.equal(big.status, 413);
  assert.equal(seen.length, 2);
  assert.equal((await fetch(url + '/telegram/', { method: 'PUT' })).status, 405);
  assert.equal((await fetch(url + '/telegram', { redirect: 'manual' })).headers.get('location'), '/telegram/');
  down = true;
  const gone = await fetch(url + '/telegram/', { headers: { 'X-Telegram-View': 'settings' } });
  assert.equal(gone.status, 502);
});

test('CRM: события коннектору — облако edge, своя установка — адрес из TODAY_CRM_TELEGRAM_HOOKS', t => {
  const before = process.env.TODAY_CRM_TELEGRAM_HOOKS;
  t.after(() => {
    if (before === undefined) delete process.env.TODAY_CRM_TELEGRAM_HOOKS;
    else process.env.TODAY_CRM_TELEGRAM_HOOKS = before;
  });
  delete process.env.TODAY_CRM_TELEGRAM_HOOKS;
  assert.equal(connectorHooks(), 'http://edge:3088');
  process.env.TODAY_CRM_TELEGRAM_HOOKS = 'http://telegram:3088';
  assert.equal(connectorHooks(), 'http://telegram:3088');
});

test('своя установка: коннектор в образе CRM, включается compose.telegram.yaml, VPN держит его сеть', t => {
  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /npm ci --prefix connectors\/telegram --omit=dev --ignore-scripts/);
  assert.match(dockerfile, /COPY --chown=node:node connectors\/telegram\/\*\.mjs/);
  assert.match(dockerfile, /\/app\/telegram-data/);
  if (spawnSync('docker', ['compose', 'version']).status !== 0) return t.skip('Нужен Docker Compose');
  const config = (...files) =>
    JSON.parse(
      execFileSync('docker', ['compose', ...files.flatMap(f => ['-f', f]), 'config', '--format', 'json'], {
        cwd: root,
        env: { ...process.env, TODAY_CRM_WEBHOOK_ALLOWED_HOSTS: 'n8n' },
      }),
    ).services;
  const plain = config('compose.yaml');
  assert.ok(!plain.telegram, 'без файла коннектора его нет');
  const on = config('compose.yaml', 'compose.telegram.yaml');
  const crm = on['today-crm'].environment;
  assert.equal(crm.TODAY_CRM_TELEGRAM_PORTAL, '1');
  assert.equal(crm.TODAY_CRM_TELEGRAM_URL, 'http://telegram:3087');
  assert.equal(crm.TODAY_CRM_TELEGRAM_HOOKS, 'http://telegram:3088');
  assert.equal(crm.TODAY_CRM_WEBHOOK_ALLOWED_HOSTS, 'telegram,n8n', 'свой список хостов сохраняется');
  const connector = on.telegram;
  assert.equal(connector.image, on['today-crm'].image, 'тот же образ: обновлятор перезапускает их вместе');
  assert.deepEqual(connector.command, ['node', 'connectors/telegram/serve.mjs']);
  assert.ok(connector.read_only);
  assert.deepEqual(connector.cap_drop, ['ALL']);
  assert.equal(connector.ports?.length ?? 0, 0, 'наружу коннектор не открыт');
  assert.ok(connector.volumes.some(v => v.target === '/app/telegram-data' && v.type === 'volume'));
  assert.ok(!on['today-crm'].volumes.some(v => v.target === '/app/telegram-data'), 'ключ Telegram не в CRM');
  const vpn = config('compose.yaml', 'compose.telegram.yaml', 'compose.telegram-vpn.yaml');
  assert.equal(vpn.telegram.network_mode, 'service:telegram-vpn');
  assert.equal(vpn.telegram.depends_on['telegram-vpn'].condition, 'service_healthy');
  assert.deepEqual(vpn['telegram-vpn'].networks.default.aliases, ['telegram']);
  assert.deepEqual(vpn['telegram-vpn'].cap_add, ['NET_ADMIN']);
  const sb = config(
    'compose.yaml',
    'compose.telegram.yaml',
    'compose.telegram-vpn.yaml',
    'compose.telegram-vpn-sing-box.yaml',
  );
  assert.equal(sb['telegram-vpn'].environment.TELEGRAM_VPN_TYPE, 'device');
  assert.equal(sb['telegram-vpn-client'].network_mode, 'service:telegram-vpn');
});
