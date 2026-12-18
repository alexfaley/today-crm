// Свой скин сотрудника («загрузить скин» в настройках): проверка скина и картинок на сервере,
// картинки пересохраняются, видит и включает скин только сам сотрудник, удаление возвращает обычную тему.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { startApi } from './api-harness.mjs';

const require = createRequire(import.meta.url);
const { PNG } = require('../vendor/pngjs-7.0.0/lib/png.js');
const jpeg = require('../vendor/jpeg-js-0.4.4/index.js');

const api = await startApi('custom-skin');
const { admin } = api;

const makePng = (width = 4, height = 4, rgba = [200, 30, 30, 255]) => {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) png.data.set(rgba, i * 4);
  return PNG.sync.write(png);
};
const makeJpeg = () => {
  const width = 8,
    height = 8,
    data = Buffer.alloc(width * height * 4, 120);
  return jpeg.encode({ data, width, height }, 80).data;
};

// тело запроса: [4 байта длины описи][опись][файлы подряд] — как собирает браузер
function bundle(skin, files = {}, manifestFiles) {
  const list = Object.entries(files).map(([name, buffer]) => ({ name, size: buffer.length }));
  const manifest = Buffer.from(JSON.stringify({ skin, files: manifestFiles || list }));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(manifest.length);
  return Buffer.concat([head, manifest, ...Object.values(files)]);
}
const upload = (client, body) =>
  client.raw('/me/custom-skin', { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body });
const errorOf = async reply => (await reply.json()).error;

const baseSkin = {
  format: 1,
  name: 'Мой скин',
  tokens: { '--accent': '#7a2bd6', '--text': '#111111', '--surface': '#ffffff' },
};
const skinDir = userId => join(process.env.UPLOAD_DIR, 'skins', String(userId));

test('скин с логотипом и подложкой сохраняется, картинки отдаются только владельцу и без права исполнять', async () => {
  const skin = { ...baseSkin, logo: 'logo.png', icons: { deals: 'deals.png' }, backdrop: 'back.jpg' };
  const tail = Buffer.from('<html><script>alert(1)</script></html>');
  const reply = await upload(
    admin,
    bundle(skin, {
      'logo.png': Buffer.concat([makePng(), tail]),
      'deals.png': makePng(2, 2),
      'back.jpg': makeJpeg(),
    }),
  );
  assert.equal(reply.status, 200, await reply.clone().text());
  const saved = (await reply.json()).skin;
  assert.equal(saved.name, 'Мой скин');
  assert.equal(saved.logo, 'logo.png');
  assert.deepEqual((await admin.get('/me/custom-skin')).skin, saved);

  const logo = await admin.raw('/me/custom-skin/files/logo.png');
  assert.equal(logo.status, 200);
  assert.equal(logo.headers.get('content-type'), 'image/png');
  assert.equal(logo.headers.get('x-content-type-options'), 'nosniff');
  assert.match(logo.headers.get('content-security-policy'), /sandbox/);
  const bytes = Buffer.from(await logo.arrayBuffer());
  assert.equal(bytes.includes('<script>'), false, 'приписанный хвост исчез при пересохранении');
  assert.equal((await admin.raw('/me/custom-skin/files/back.jpg')).headers.get('content-type'), 'image/jpeg');
  assert.equal((await admin.raw('/me/custom-skin/files/other.png')).status, 404);
  assert.equal((await admin.raw('/me/custom-skin/files/..%2Fcrm.db')).status, 404);

  // другой сотрудник не видит чужой скин и чужие картинки
  const staff = await api.addMember('Сотрудник со своим скином');
  assert.equal((await staff.client.get('/me/custom-skin')).skin, null);
  assert.equal((await staff.client.raw('/me/custom-skin/files/logo.png')).status, 404);
  await staff.client.put('/me/skin', { skin: 'custom' }, 400);

  // замена: старые файлы стираются, лежат только картинки нового скина
  const before = readdirSync(skinDir(api.owner.id));
  assert.equal(before.length, 3);
  const second = await upload(admin, bundle({ ...baseSkin, logo: 'new.png' }, { 'new.png': makePng() }));
  assert.equal(second.status, 200);
  const after = readdirSync(skinDir(api.owner.id));
  assert.equal(after.length, 1);
  assert.equal(before.includes(after[0]), false);
});

test('неверный скин и неверные картинки отклоняются с понятной причиной и без файлов на диске', async () => {
  const staff = await api.addMember('Сотрудник с плохим скином');
  const cases = [
    [bundle({ ...baseSkin, tokens: { '--text': '#ffffff', '--surface': '#fefefe' } }), /Не читается/],
    [bundle({ ...baseSkin, tokens: { 'background-image': 'url(x)' } }), /нельзя/],
    [bundle({ ...baseSkin, logo: 'logo.png' }), /Нет картинки logo\.png/],
    [bundle({ ...baseSkin, logo: 'logo.png' }, { 'logo.png': makeJpeg() }), /нужна картинка PNG/],
    [bundle({ ...baseSkin, backdrop: 'b.jpg' }, { 'b.jpg': makePng() }), /JPEG/],
    [bundle({ ...baseSkin, logo: '../x.png' }), /Логотип/],
    [bundle(baseSkin, { 'a.png': makePng() }, [{ name: 'a.png', size: 9999 }]), /повреждён/],
    [bundle(baseSkin, { 'x.svg': Buffer.from('<svg/>') }), /повреждён/],
    [Buffer.from([0, 0, 0, 9, 1, 2]), /повреждён/],
    [Buffer.alloc(0), /пустой/],
  ];
  for (const [body, message] of cases) {
    const reply = await upload(staff.client, body);
    assert.equal(reply.status, 400, String(message));
    assert.match(await errorOf(reply), message);
  }
  // повреждённая картинка с верной подписью: сервер не падает и не оставляет файлов
  const broken = Buffer.concat([makePng().subarray(0, 40), Buffer.alloc(40)]);
  const reply = await upload(staff.client, bundle({ ...baseSkin, logo: 'l.png' }, { 'l.png': broken }));
  assert.equal(reply.status, 400);
  assert.equal((await staff.client.get('/me/custom-skin')).skin, null);
  const dir = skinDir(staff.user.id);
  assert.equal(existsSync(dir) ? readdirSync(dir).length : 0, 0);
});

test('включить можно только загруженный скин; удаление возвращает обычную тему', async () => {
  const staff = await api.addMember('Сотрудник, который включает скин');
  await staff.client.put('/me/skin', { skin: 'custom' }, 400);
  const reply = await upload(staff.client, bundle({ ...baseSkin, logo: 'l.png' }, { 'l.png': makePng() }));
  assert.equal(reply.status, 200);
  await staff.client.put('/me/skin', { skin: 'custom' });
  assert.equal((await staff.client.get('/me')).skin, 'custom');

  await staff.client.del('/me/custom-skin');
  assert.equal((await staff.client.get('/me')).skin, '');
  assert.equal((await staff.client.get('/me/custom-skin')).skin, null);
  assert.equal(readdirSync(skinDir(staff.user.id)).length, 0);
  assert.equal((await staff.client.raw('/me/custom-skin/files/l.png')).status, 404);
});

test('без входа маршруты своего скина закрыты', async () => {
  const visitor = api.newClient();
  await visitor.get('/me/custom-skin', 401);
  assert.equal((await upload(visitor, bundle(baseSkin))).status, 401);
  await visitor.del('/me/custom-skin', undefined, 401);
  assert.equal((await visitor.raw('/me/custom-skin/files/l.png')).status, 401);
});

// код под видом картинки: HTML и SVG
// с именем .png не проходят по подписи файла; «двойник» — настоящая картинка с кодом внутри — пересобирается из пикселей
test('код под видом картинки: подмена отклоняется, двойник теряет код', async () => {
  const staff = await api.addMember('Сотрудник с подделкой');
  const fakes = [
    Buffer.from('<html><script>alert(1)</script></html>'),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
    Buffer.from('#!/bin/sh\nrm -rf /\n'),
    // подпись PNG, а внутри — не PNG
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('<script>x</script>')]),
  ];
  for (const fake of fakes) {
    const reply = await upload(staff.client, bundle({ ...baseSkin, logo: 'l.png' }, { 'l.png': fake }));
    assert.equal(reply.status, 400, fake.toString('latin1', 0, 20));
  }
  // JPEG с кодом в комментарии (сегмент COM) и в хвосте: после пересборки кода нет
  const photo = makeJpeg();
  const com = Buffer.from('<script>alert(document.cookie)</script>');
  const segment = Buffer.concat([Buffer.from([0xff, 0xfe, 0, com.length + 2]), com]);
  const polyglot = Buffer.concat([
    photo.subarray(0, 2),
    segment,
    photo.subarray(2),
    Buffer.from('<?php system($_GET[1]); ?>'),
  ]);
  const reply = await upload(staff.client, bundle({ ...baseSkin, backdrop: 'b.jpg' }, { 'b.jpg': polyglot }));
  assert.equal(reply.status, 200, await reply.clone().text());
  const served = Buffer.from(await (await staff.client.raw('/me/custom-skin/files/b.jpg')).arrayBuffer());
  assert.equal(served.subarray(0, 2).toString('hex'), 'ffd8');
  for (const needle of ['<script', '<?php', 'document.cookie']) assert.equal(served.includes(needle), false, needle);
});

test('менять свой скин можно только из браузера; по ключу — только чтение', async () => {
  // ключ MCP — у администратора (сотруднику без права api.mcp ключ не выпускается)
  const { token } = await admin.post('/me/keys', { kind: 'mcp', name: 'Агент скина' }, 201);
  const byKey = (path, init = {}) =>
    fetch(api.base + path, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
  const body = bundle({ ...baseSkin, logo: 'l.png' }, { 'l.png': makePng() });
  const put = await byKey('/me/custom-skin', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body,
  });
  assert.equal(put.status, 403);
  assert.equal((await byKey('/me/custom-skin', { method: 'DELETE' })).status, 403);
  assert.equal((await byKey('/me/custom-skin')).status, 200);
});

test('тело больше предела — понятный отказ 413, а не ошибка сервера', async () => {
  const staff = await api.addMember('Сотрудник с большим скином');
  const reply = await upload(staff.client, Buffer.alloc(11 * 1024 * 1024));
  assert.equal(reply.status, 413);
  assert.match(await errorOf(reply), /10 МБ/);
});

test('ночная уборка: стирает чужие скину файлы старше суток и папки без скина', async () => {
  const { sweepSkinFiles } = await import('../server/maintenance.js');
  const { mkdirSync, writeFileSync, utimesSync } = await import('node:fs');
  const staff = await api.addMember('Сотрудник для уборки');
  const reply = await upload(staff.client, bundle({ ...baseSkin, logo: 'l.png' }, { 'l.png': makePng() }));
  assert.equal(reply.status, 200);
  const dir = skinDir(staff.user.id);
  const [kept] = readdirSync(dir);
  const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  writeFileSync(join(dir, 'leftover'), 'x');
  utimesSync(join(dir, kept), old, old);
  utimesSync(join(dir, 'leftover'), old, old);
  writeFileSync(join(dir, 'fresh'), 'x');
  const orphan = skinDir(999999);
  mkdirSync(orphan, { recursive: true });
  writeFileSync(join(orphan, 'x'), 'x');
  utimesSync(join(orphan, 'x'), old, old);
  sweepSkinFiles(api.db, process.env.UPLOAD_DIR);
  assert.deepEqual(readdirSync(dir).sort(), [kept, 'fresh'].sort());
  assert.equal(existsSync(orphan), false);
  assert.equal((await staff.client.raw('/me/custom-skin/files/l.png')).status, 200);
});
