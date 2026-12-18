// Скины: скин — только данные; всё, через что можно вытащить данные или сломать интерфейс,
// проверка отклоняет. Наши четыре скина проходят ту же проверку.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { checkSkin } from '../src/skins/skin-check.js';

const base = { format: 1, name: 'Проба' };

test('наши скины проходят общую проверку', () => {
  const dir = new URL('../src/skins/', import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith('.json'));
  assert.equal(files.length, 4);
  for (const file of files) {
    const result = checkSkin(JSON.parse(readFileSync(new URL(file, dir), 'utf8')));
    assert.deepEqual(result.errors, [], file);
  }
});

test('выход за пределы значения и чужие адреса отклоняются', () => {
  for (const value of [
    'red;} body { display: none',
    '#fff; background: url(https://evil.example/x)',
    'url(https://evil.example/x)',
    'expression(alert(1))',
    '@import "x"',
    'var(--text)',
    'red',
  ]) {
    const { ok } = checkSkin({ ...base, tokens: { '--accent': value } });
    assert.equal(ok, false, value);
  }
  assert.equal(checkSkin({ ...base, tokens: { '--bevel-out': '0 0 0 1px #000; } * { color: red' } }).ok, false);
});

test('токены вне списка (размеры, отступы) и шрифты не из списка отклоняются', () => {
  assert.equal(checkSkin({ ...base, tokens: { '--space-16': '40px' } }).ok, false);
  assert.equal(checkSkin({ ...base, tokens: { '--fs-body': '30px' } }).ok, false);
  assert.equal(checkSkin({ ...base, font: "x'; src: url(https://evil.example/f)" }).ok, false);
  assert.equal(checkSkin({ ...base, font: 'tahoma' }).ok, true);
});

test('нечитаемый текст и чрезмерные эффекты отклоняются', () => {
  assert.equal(checkSkin({ ...base, tokens: { '--text': '#ffffff', '--surface': '#fefefe' } }).ok, false);
  const fall = { type: 'fall', shape: 'snow', count: 40, speed: 1, size: 10, colors: ['#ffffff'] };
  assert.equal(checkSkin({ ...base, effects: [fall] }).ok, true);
  assert.equal(checkSkin({ ...base, effects: [{ ...fall, count: 5000 }] }).ok, false);
  assert.equal(checkSkin({ ...base, effects: [{ ...fall, shape: 'script' }] }).ok, false);
});

test('логотип — только картинка из папки скина', () => {
  assert.equal(checkSkin({ ...base, logo: 'logo.png' }).ok, true);
  for (const logo of [
    'https://evil.example/logo.png',
    '../../index.html',
    'logo.svg',
    'logo.webp',
    'javascript:alert(1)',
  ])
    assert.equal(checkSkin({ ...base, logo }).ok, false, logo);
});

test('подложка — только фото JPEG из папки скина', () => {
  assert.equal(checkSkin({ ...base, backdrop: 'city.jpg' }).ok, true);
  for (const backdrop of ['city.png', 'https://evil.example/a.jpg', '../a.jpg', 'a.jpg") , url("x'])
    assert.equal(checkSkin({ ...base, backdrop }).ok, false, backdrop);
});

test('значки меню — только разделы меню и PNG из папки скина', () => {
  assert.equal(checkSkin({ ...base, icons: { deals: 'icon-deals.png' } }).ok, true);
  assert.equal(checkSkin({ ...base, icons: { deals: 'https://evil.example/i.png' } }).ok, false);
  assert.equal(checkSkin({ ...base, icons: { admin: 'icon.png' } }).ok, false);
  assert.equal(checkSkin({ ...base, icons: 'icon.png' }).ok, false);
});

test('пасхалка — число наведений и короткий текст', () => {
  assert.deepEqual(checkSkin({ ...base, secret: { hovers: 16, text: 'Ключ' } }).skin.secret, {
    hovers: 16,
    text: 'Ключ',
  });
  for (const secret of [
    { hovers: 1, text: 'a' },
    { hovers: 16, text: '' },
    { hovers: 16, text: 'x'.repeat(81) },
    'текст',
  ])
    assert.equal(checkSkin({ ...base, secret }).ok, false, JSON.stringify(secret));
});

test('логотипы наших скинов — PNG до 200 КБ', () => {
  for (const id of ['winxp', 'gta6', 'barbie', 'newyear']) {
    const file = readFileSync(new URL(`../public/skins/${id}/logo.png`, import.meta.url));
    assert.equal(file.subarray(1, 4).toString(), 'PNG', id);
    assert.ok(file.length < 200 * 1024, id);
  }
});

test('градиент выбранного собирает наш код из угла и цветов; строку CSS не принимаем', () => {
  const ok = checkSkin({ ...base, tokens: { '--select-fill': { angle: 90, stops: ['#ff2e88cc', '#ff2e8800'] } } });
  assert.equal(ok.skin.tokens['--select-fill'], 'linear-gradient(90deg, #ff2e88cc, #ff2e8800)');
  for (const value of [
    'linear-gradient(90deg, red, blue)',
    { angle: 90, stops: ['#fff'] },
    { angle: 90, stops: ['#fff', 'url(x)'] },
    { angle: '90deg); background: url(x', stops: ['#fff', '#000'] },
  ])
    assert.equal(checkSkin({ ...base, tokens: { '--select-fill': value } }).ok, false, JSON.stringify(value));
});

test('выпуклые кнопки Win-98: тени по формату', () => {
  const bevel =
    'inset -1px -1px 0 #0a0a0a, inset 1px 1px 0 #ffffff, inset -2px -2px 0 #808080, inset 2px 2px 0 #dfdfdf';
  assert.equal(checkSkin({ ...base, tokens: { '--bevel-out': bevel } }).ok, true);
});

// ссылка автора
test('ссылка автора: только https без логина, до 200 знаков', () => {
  const base = { format: 1, name: 'Ссылка' };
  assert.equal(checkSkin({ ...base, authorUrl: 'https://t.me/author' }).skin.authorUrl, 'https://t.me/author');
  assert.equal(checkSkin({ ...base, authorUrl: '' }).skin.authorUrl, '');
  for (const bad of [
    'javascript:alert(1)',
    'http://example.com',
    'data:text/html,x',
    'https://user:pass@example.com',
    'https://localhost',
    `https://example.com/${'a'.repeat(200)}`,
    'не адрес',
    42,
  ])
    assert.equal(checkSkin({ ...base, authorUrl: bad }).ok, false, String(bad));
});
