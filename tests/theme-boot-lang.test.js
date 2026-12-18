// ?lang=en|sr|ru в адресе (public/theme-boot.js): язык до первого кадра, запись в хранилище, параметр уходит из адреса.
// Промо-сайт ведёт в демо по ссылке с ?lang
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../public/theme-boot.js', import.meta.url), 'utf8');

function boot(href, stored = {}) {
  const url = new URL(href);
  const store = new Map(Object.entries(stored));
  const tab = new Map();
  const html = { lang: '', dataset: {}, style: { setProperty() {} } };
  const replaced = [];
  vm.runInNewContext(code, {
    document: { documentElement: html },
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
    sessionStorage: { getItem: k => tab.get(k) ?? null, setItem: (k, v) => tab.set(k, String(v)) },
    window: { matchMedia: () => ({ matches: false }) },
    location: { search: url.search, pathname: url.pathname, hash: url.hash },
    history: { state: null, replaceState: (_s, _t, next) => replaced.push(next) },
    URLSearchParams,
  });
  return { lang: html.lang, stored: store.get('today-crm-lang'), tab: tab.get('today-crm-lang-url'), replaced };
}

test('?lang=en ставит язык, пишет его в браузер и убирает параметр', () => {
  const r = boot('https://crm-demo.example/deals?lang=en&x=1#a');
  assert.equal(r.lang, 'en');
  assert.equal(r.stored, 'en');
  assert.deepEqual(r.replaced, ['/deals?x=1#a']);
  // вкладка помнит язык ссылки: вход не заменит его языком демо-директора (src/use-signed-in.js)
  assert.equal(r.tab, 'en');
});

test('?lang важнее сохранённого выбора', () => {
  assert.equal(boot('https://h/?lang=ru', { 'today-crm-lang': 'sr' }).stored, 'ru');
});

test('незнакомый ?lang не трогает ни адрес, ни выбор', () => {
  const r = boot('https://h/?lang=de', { 'today-crm-lang': 'sr' });
  assert.equal(r.lang, 'sr');
  assert.equal(r.stored, 'sr');
  assert.deepEqual(r.replaced, []);
  assert.equal(r.tab, undefined);
});

test('после входа язык с сервера не меняет язык из ссылки', () => {
  const src = readFileSync(new URL('../src/use-signed-in.js', import.meta.url), 'utf8');
  assert.match(src, /if \(!urlLang\(\)\) setLang\(auth\.lang \|\| settings\.lang\)/);
  const i18n = readFileSync(new URL('../src/i18n.js', import.meta.url), 'utf8');
  assert.match(i18n, /URL_LANG_KEY = 'today-crm-lang-url'/);
});

test('демо: все посетители — один сеанс, пределы «на человека» широкие', () => {
  const src = readFileSync(new URL('../scripts/public-demo.mjs', import.meta.url), 'utf8');
  const at = src.indexOf("await import('../server/index.js')");
  for (const name of ['RATE_LIMIT_BURST', 'RATE_LIMIT_RPS', 'HEAVY_PER_CLIENT', 'SEARCH_PER_CLIENT'])
    assert.ok(src.indexOf(`process.env.${name} ||=`) > -1 && src.indexOf(`process.env.${name} ||=`) < at, name);
});
