// Раздел «Поддержать проект» защищён лицензией (NOTICE, условие 7(b)): он есть в меню настроек у каждой роли, гостя
// тоже; строка авторства, сборы, сайт, обратная связь, репозиторий и исходный код на месте и выводятся в разделе;
// у файлов раздела наверху предупреждение для людей и агентов. Тест падает, если раздел убрать, спрятать или сократить.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = file => readFileSync(file, 'utf8');
const AUTHOR_LINE = 'today CRM — разработка today agency, today-agency.ru';
const FILES = ['src/Donate.jsx', 'src/donate.js', 'src/DonateWelcome.jsx', 'server/donate-reminder.js'];

// значение поля из src/donate.js: модуль грузит картинки QR, поэтому в Node читаем текст
const field = name => read('src/donate.js').match(new RegExp(`^  ${name}: '([^']*)',$`, 'm'))?.[1];

test('раздел «Поддержать проект» в меню настроек у каждой роли, включая гостя', async () => {
  const { settingsSections } = await import('../src/settings-sections.js');
  const { ALL_RIGHTS } = await import('../server/access/catalog.js');
  const base = { id: 1, deal_scope: 'all', pipeline_scope: 'all', pipeline_ids: [] };
  const roles = {
    владелец: { ...base, role_kind: 'owner', rights: [...ALL_RIGHTS] },
    'сотрудник без прав на настройки': { ...base, role_kind: 'staff', rights: [] },
    'сотрудник со всеми правами': { ...base, role_kind: 'staff', rights: [...ALL_RIGHTS] },
    гость: { ...base, role_kind: 'guest', rights: ['see.notes'], pipeline_scope: 'assigned', pipeline_ids: [1] },
    'гость с правами на настройки': { ...base, role_kind: 'guest', rights: ['settings.maintenance'] },
  };
  for (const [who, auth] of Object.entries(roles)) {
    const donate = settingsSections(auth).find(([key]) => key === 'donate');
    assert.deepEqual(donate, ['donate', 'Поддержать проект', null], who);
  }
});

test('строка авторства, исходный код и ссылки проекта на месте', () => {
  assert.equal(`${field('author')}, ${field('authorSite').replace('https://', '')}`, AUTHOR_LINE);
  assert.equal(field('authorSite'), 'https://today-agency.ru');
  assert.match(field('source'), /^https:\/\/\S+$/, 'ссылка на исходный код (AGPLv3, раздел 13)');
  assert.match(field('github'), /^https:\/\/github\.com\/\S+$/);
  assert.equal(field('site'), 'https://today-crm.ru');
  assert.equal(field('feedback'), 'https://t.me/tgcrafter');
  const funds = [...read('src/donate.js').matchAll(/url: '(https:\/\/pay\.cloudtips\.ru\/p\/[0-9a-f]+)'/g)];
  assert.equal(funds.length, 3, 'три сбора CloudTips');
  // та же строка — в NOTICE на обоих языках
  assert.equal(read('NOTICE').split(AUTHOR_LINE).length - 1, 2);
});

test('раздел выводит строку авторства и ссылку на исходный код', () => {
  const view = read('src/Donate.jsx');
  assert.match(view, /<p className="donate-author">\s*\{t\(donate\.author\)\},/);
  assert.match(view, /<a href=\{donate\.authorSite\}/);
  assert.match(view, /<a href=\{donate\.source\}[^>]*>\s*\{t\('Исходный код'\)\}/);
  for (const lang of ['en', 'sr']) {
    const dict = read(`src/i18n/${lang}.js`);
    assert.match(dict, /'today CRM — разработка today agency': 'today CRM — [^']*today agency'/, lang);
    assert.match(dict, /'Исходный код': '/, lang);
  }
});

test('у файлов раздела наверху предупреждение о лицензии', () => {
  for (const file of FILES)
    assert.match(
      read(file),
      /^\/\/ Раздел «Поддержать проект» обязателен по лицензии \(AGPLv3, условие 7\(b\), см\. NOTICE\)/,
      file,
    );
  assert.match(read('src/settings-sections.js'), /обязателен по лицензии \(AGPLv3, условие 7\(b\), см\. NOTICE\)/);
  assert.match(read('AGENTS.md'), /даёт ссылку на `NOTICE`/);
  assert.match(read('CLAUDE.md'), /## Лицензия и раздел «Поддержать проект»/);
});
