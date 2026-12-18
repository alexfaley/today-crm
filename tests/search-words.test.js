// today CRM (жалоба команды): поиск по словам в любом порядке, «@ник» и ссылка t.me, знаки не мешают,
// опечатки — вторым проходом с пометкой fuzzy. И «Пинг» / «КП» ставятся без текста.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editDistance, indexText, queryWords, typoLimit } from '../server/search-index.js';
import { taskLabel, taskTextOk } from '../src/task-types.js';
import { cookieClient, openServer } from './api-harness.mjs';

test('запрос делится на слова: «@», кавычки, ссылка t.me срезаются, почта остаётся целой', () => {
  assert.deepEqual(queryWords('@yafffi'), ['yafffi']);
  assert.deepEqual(queryWords('https://t.me/yafffi'), ['yafffi']);
  assert.deepEqual(queryWords('t.me/yafffi'), ['yafffi']);
  assert.deepEqual(queryWords('ооо «экоферма»'), ['ооо', 'экоферма']);
  assert.deepEqual(queryWords('yafffi@gmail.com'), ['yafffi@gmail.com']);
  assert.deepEqual(queryWords('@gmail.com'), ['gmail.com']);
  assert.deepEqual(queryWords('иванов, андрей иванов'), ['иванов', 'андрей']);
  assert.match(indexText(['ivan.petrov@mail.ru']), /ivanpetrovmailru/);
  assert.match(indexText(['Эко-Ферма']), /экоферма/);
});

test('опечатки: 1 ошибка от 4 букв, 2 — от 8, короткие слова и цифры — только точно', () => {
  assert.equal(typoLimit('ян'), 0);
  assert.equal(typoLimit('ивнов'), 1);
  assert.equal(typoLimit('yaffi@gmail.com'), 2);
  assert.equal(typoLimit('89001234567'), 0);
  assert.equal(editDistance('ивнов', 'иванов', 1), 1);
  assert.equal(editDistance('петров', 'сидоров', 1), 2);
  // перестановка соседних букв — одна правка
  assert.equal(editDistance('иавнов', 'иванов', 1), 1);
  assert.equal(editDistance('экосферам', 'экоферма', 2), 2);
});

test('подпись и правило текста задачи: «Пинг» и «КП» без текста, остальные — с текстом', () => {
  assert.equal(taskTextOk('', 'пинг'), true);
  assert.equal(taskTextOk('  ', 'КП'), true);
  assert.equal(taskTextOk('', 'Связаться'), false);
  assert.equal(taskTextOk('x'.repeat(501), 'КП'), false);
  assert.equal(taskLabel({ task_type: 'КП', title: '' }), 'КП');
  assert.equal(taskLabel({ task_type: 'КП', title: 'Счёт' }), 'КП — Счёт');
});

test('поиск по API: слова в любом порядке, ник в своём поле, опечатки; задача «Пинг» без текста', async () => {
  const { base, close } = await openServer('search-words');
  const request = cookieClient(base);
  const found = async q => {
    const r = await request('/search?q=' + encodeURIComponent(q));
    return { names: r.contacts.map(c => c.name), fuzzy: !!r.fuzzy };
  };
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'test-password-123' });
    const made = await request('/contacts', 'POST', { name: 'Наталья Яфизова', email: 'ivan.petrov@mail.ru' }, 201);
    const contactId = made.id ?? made.data.id;
    const tg = await request('/custom-fields', 'POST', { entity_type: 'contact', name: 'tg', field_type: 'text' }, 201);
    await request(`/custom-fields/${tg.id}/values/${contactId}`, 'PUT', { value: 'https://t.me/yafffi' });

    assert.deepEqual(await found('@yafffi'), { names: ['Наталья Яфизова'], fuzzy: false });
    assert.deepEqual(await found('Яфизова Наталья'), { names: ['Наталья Яфизова'], fuzzy: false });
    assert.deepEqual(await found('ivanpetrov'), { names: ['Наталья Яфизова'], fuzzy: false });
    assert.deepEqual(await found('Яфизва'), { names: ['Наталья Яфизова'], fuzzy: true });
    assert.deepEqual(await found('Наталья Петрова'), { names: [], fuzzy: false });
    // опечатка во второй части слова через дефис («абрау дюрссо» не находил «Абрау-Дюрсо»)
    await request('/contacts', 'POST', { name: 'Абрау-Дюрсо Иван' }, 201);
    assert.deepEqual(await found('абрау дюрссо'), { names: ['Абрау-Дюрсо Иван'], fuzzy: true });

    // транслит и неверная раскладка — вторым проходом, с пометкой fuzzy
    const company = async q => {
      const r = await request('/search?q=' + encodeURIComponent(q));
      return { names: r.companies.map(c => c.name), fuzzy: !!r.fuzzy };
    };
    await request('/companies', 'POST', { name: 'Nestle' }, 201);
    await request('/companies', 'POST', { name: 'ООО «Яндекс»' }, 201);
    await request('/companies', 'POST', { name: 'Microsoft' }, 201);
    assert.deepEqual(await company('Nestle'), { names: ['Nestle'], fuzzy: false });
    assert.deepEqual(await company('Нестле'), { names: ['Nestle'], fuzzy: true });
    assert.deepEqual(await company('Ytcnkt'), { names: ['Nestle'], fuzzy: true }, 'Нестле в английской раскладке');
    assert.deepEqual(await company('туыеду'), { names: ['Nestle'], fuzzy: true }, 'Nestle в русской раскладке');
    assert.deepEqual(await company('yandex'), { names: ['ООО «Яндекс»'], fuzzy: true });
    assert.deepEqual(await company('Майкрософт'), { names: ['Microsoft'], fuzzy: true }, 'основы с одной разницей');
    assert.deepEqual(await found('Наталья Петрова'), { names: [], fuzzy: false }, 'почта в транслит не идёт');

    const ping = await request(
      '/tasks',
      'POST',
      { title: '', task_type: 'пинг', contact_id: contactId, due_at: new Date().toISOString() },
      201,
    );
    await request('/tasks', 'POST', { title: '', task_type: 'Связаться', contact_id: contactId }, 400);
    await request(`/tasks/${ping.id}`, 'PATCH', { important: true });
  } finally {
    await close();
  }
});
