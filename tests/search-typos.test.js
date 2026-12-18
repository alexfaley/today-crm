// Матрица ошибок и контроль точного ответа. Замер вместе с окном ⌘K — scripts/load/search-typos.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';
import {
  anchored,
  indexText,
  searchAnySql,
  searchHits,
  searchParams,
  searchQuery,
  withSearchTypos,
  wordsMatch,
} from '../server/search-index.js';

const { db, call, owner, newRole, newUser, login } = await startServer('search-typos');
const { searchIndex } = await import('../server/core.js');
const { runSearch, searchTypesOf } = await import('../server/search-run.js');
const { visibilityOf } = await import('../server/access/policy.js');

const contact = 'Мира Журавлёва',
  company = 'Привет Северстрой Холод',
  deal = 'Аэропорт Сочи Hello';
const stage = db.prepare("SELECT id FROM stages WHERE kind='active' ORDER BY id LIMIT 1").pluck().get();
db.prepare('INSERT INTO contacts(name,phone,email,work_phone) VALUES (?,?,?,?)').run(
  contact,
  '+7 (962) 587-43-91',
  'mira.zhuravleva@inbox.test',
  '8 911 587 43 90',
);
db.prepare('INSERT INTO companies(name,phone,email2) VALUES (?,?,?)').run(
  company,
  '+7 495 123 67 89',
  'office4567@example.test',
);
db.prepare('INSERT INTO deals(name,stage_id) VALUES (?,?)').run(deal, stage);
for (const name of ['Миронов', 'Мирослав', 'Журавлёв Пётр', 'Вера Мирная', 'Зоя Мирная', 'Ива Мирная'])
  db.prepare('INSERT INTO contacts(name) VALUES (?)').run(name);
db.prepare("INSERT INTO deals(name,stage_id) VALUES ('Холодильник 4567',?)").run(stage);
searchIndex.refresh();

const search = async (q, params = {}, cookie = owner) => {
  const result = await call(cookie, 'GET', '/search?' + new URLSearchParams({ q, ...params }));
  assert.equal(result.status, 200, q);
  return result.body;
};

test('опечатки, раскладка и двойники дают одну нужную запись без посторонних имён', async () => {
  for (const [kind, name, queries] of [
    [
      'contacts',
      contact,
      ['Мыра', 'Мриа', 'Мирра', 'Журавлва Мира', 'Жыравлёфа', 'Мриа Журавлева', 'Журавлева Мриа', 'Жуpaвлёва'],
    ],
    [
      'companies',
      company,
      [
        'Холад',
        'Холд',
        'Холлод',
        'Хлоод',
        'ghbdtn',
        'ghbdtn,',
        '[jkjl',
        'Ceвepcтpoй',
        'Сиверстрай',
        'Превет Северстрой Холод',
        'Привет Северстрой Холад',
      ],
    ],
    ['deals', deal, ['Сачи', 'Соич', 'Соочи', 'Аропорт', 'Аиропарт', 'руддщ', 'Cочи', 'Аэропотр Сочи']],
  ])
    for (const q of queries) {
      const result = await search(q);
      assert.equal(result.fuzzy, true, q);
      assert.deepEqual(
        result[kind].map(row => row.name),
        [name],
        q,
      );
    }
  assert.deepEqual((await search('Вера Журавлёва')).contacts, []);
  assert.deepEqual((await search('бю')).contacts, []);
});

test('полный телефон и почта с одной ошибкой, короткие цифры и права', async () => {
  const role = await newRole({ deal_scope: 'all', rights: ['section.base'] });
  const hidden = await login((await newUser(role.id)).email);
  for (const [kind, name, q, field] of [
    ['contacts', contact, '+7 (962) 587-40-91', 'phone'],
    ['contacts', contact, '89625873491', 'phone'],
    ['contacts', contact, '89115864390', 'work_phone'],
    ['companies', company, '4951236780', 'phone'],
    ['contacts', contact, 'mira.zhuravlena@inbox.test', 'email'],
    ['contacts', contact, 'mira.zhuravleva@inbax.test', 'email'],
    ['companies', company, 'officx4567@example.test', 'email2'],
  ]) {
    const result = await search(q);
    assert.equal(result.fuzzy, true, q);
    assert.deepEqual(
      result[kind].map(row => [row.name, row.found?.field]),
      [[name, field]],
      q,
    );
    assert.deepEqual(result.deals, [], q);
    const denied = await search(q, {}, hidden);
    assert.deepEqual(denied.totals, { contacts: 0, companies: 0, deals: 0 }, q);
    assert.ok(!denied.fuzzy, q);
  }
  for (const q of ['5874091', '9625814091', '96258740']) assert.ok(!(await search(q)).fuzzy, q);
});

test('точный поиск по-прежнему возвращает те же записи в том же порядке и те же счётчики', async () => {
  // Копия точной ветки withTypos и вызова runSearch до переноса разбора в поток.
  // Старый SQL выдачи целиком сверяет oldSearch в search-speed.speed.js.
  const vis = visibilityOf({
    user: { id: db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get() },
  });
  const oldExact = (q, query) => {
    const sq = searchQuery(q),
      types = searchTypesOf(vis, query);
    const anyHit = (sq, types) => !!db.prepare(searchAnySql(sq, types)).get(searchParams(sq));
    if (sq.digits || !sq.words.length || anyHit(sq, types)) return runSearch(db, { q, query, vis, sqParsed: sq });
    assert.fail('в контроль попал неточный запрос ' + q);
  };
  for (const q of [
    'Мир',
    'Мира',
    'Мирная',
    'Журавлева',
    'Журавлёва Мира',
    'Привет',
    'Холод',
    'Сочи',
    '9625874391',
    'mira.zhuravleva@inbox.test',
    'office4567@example.test',
  ]) {
    for (const params of [{}, { limit: '2', offset: '1' }]) {
      const old = oldExact(q, { q, ...params });
      assert.deepEqual(await search(q, params), old, q);
    }
  }
});

test('отбор для опечаток идёт по триграммам и первичным ключам без чтения всего словаря', () => {
  const plans = [];
  const observed = {
    exec: sql => db.exec(sql),
    prepare(sql) {
      if (/FROM search_fts f (CROSS|LEFT) JOIN/.test(sql))
        plans.push(
          db
            .prepare('EXPLAIN QUERY PLAN ' + sql)
            .all('"мир"')
            .map(r => r.detail)
            .join(' | '),
        );
      assert.doesNotMatch(sql, /FROM search_index\s*$/);
      return db.prepare(sql);
    },
  };
  for (const q of ['Мриа', '9625874091'])
    withSearchTypos(observed, searchQuery(q), ['deal', 'contact_details', 'company_details']);
  assert.ok(
    plans.some(p => p.includes('SEARCH si USING PRIMARY KEY')),
    plans.join('\n'),
  );
  assert.ok(
    plans.some(
      p =>
        p.includes('SEARCH contacts USING INTEGER PRIMARY KEY') &&
        p.includes('SEARCH companies USING INTEGER PRIMARY KEY'),
    ),
    plans.join('\n'),
  );
  for (const p of plans) {
    assert.match(p, /SCAN f VIRTUAL TABLE INDEX.*M/, p);
    assert.doesNotMatch(p, /SCAN (si|companies|contacts)\b|TEMP B-TREE/, p);
  }
});

test('замена, удаление, вставка и перестановка на границах частей слова', () => {
  const id = db.prepare("INSERT INTO companies(name) VALUES ('Горизонт')").run().lastInsertRowid;
  for (const word of ['мост', 'гладиус', 'горизонт', 'гидростанция']) {
    db.prepare('UPDATE companies SET name=? WHERE id=?').run(word, id);
    searchIndex.refresh();
    const check = text => {
      const sq = searchIndex.withTypos(searchQuery(text), ['company']);
      assert.ok(sq.words[0].includes(word), text + ' → ' + word);
    };
    for (let i = 0; i < word.length; i++) {
      const left = word.slice(0, i),
        right = word.slice(i + 1);
      check(left + 'щ' + right);
      if (i < word.length - 1) {
        check(left + 'щ' + word.slice(i));
        check(left + right[0] + word[i] + right.slice(1));
      }
      if (word.length > 4 && i < word.length - 1) check(left + right);
      if (word.length >= 8)
        for (let j = i + 1; j < word.length; j++) check(left + 'щ' + word.slice(i + 1, j) + 'щ' + word.slice(j + 1));
    }
  }
});

test('широкие триграммы: читаем до 128 строк и сохраняем лучшие варианты с обоих концов', () => {
  let count = 0;
  const observed = {
    exec: sql => db.exec(sql),
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (!sql.includes('ORDER BY f.rowid')) return stmt;
      return {
        *iterate(...params) {
          for (const row of stmt.iterate(...params)) {
            count++;
            yield row;
          }
        },
      };
    },
  };
  db.exec('BEGIN');
  try {
    const insert = db.prepare('INSERT INTO companies(name,phone) VALUES (?,?)');
    for (let i = 1; i <= 240; i++)
      insert.run((i === 240 ? 'Моряк' : 'Мороз') + ' ' + i, '1230000' + String(i).padStart(3, '0'));
    searchIndex.refresh();
    const types = ['contact_details', 'company_details'];
    const testQuery = q => {
      count = 0;
      const result = withSearchTypos(observed, searchQuery(q), types);
      assert.equal(count, 128, q);
      assert.equal(result.fuzzy, true, q);
      return result;
    };
    const sq = testQuery('Морок');
    assert.ok(sq.words[0].includes('мороз') && sq.words[0].includes('моряк'));
    const matches = db.prepare(searchHits(types, sq)).all(searchParams(sq));
    assert.equal(matches.length, 240, 'предел подбора не обрезает выдачу');
    const phone = testQuery('1230000000');
    assert.ok(phone.words[0].includes('1230000001'));
  } finally {
    db.exec('ROLLBACK');
  }
});

test('примечание в несколько тысяч слов не исчерпывает память и не отменяет лимит слов', () => {
  db.exec('BEGIN');
  try {
    const text = ' абрикос ' + 'сосна '.repeat(5000) + 'абрикот';
    db.prepare("INSERT INTO search_index(entity_type,entity_id,text) VALUES ('note',800001,?)").run(text);
    const sq = withSearchTypos(db, searchQuery('абрикор'), ['note']);
    assert.ok(sq.words[0].includes('абрикос'));
    assert.ok(!sq.words[0].includes('абрикот'));
  } finally {
    db.exec('ROLLBACK');
  }
});

test('проверка имени в задачах и «Базе» совпадает с прежним кодом', () => {
  const oldWordsMatch = (raw, words) => {
    const line = indexText([raw]);
    return words.every(variants => variants.some(v => line.includes(anchored(v))));
  };
  for (const raw of [
    'ООО «Кедр-15345»',
    'КонтрКедр',
    'Кед-р',
    'ООО «Эко-Ферма»',
    'Кед р',
    '𐐀кедр',
    'Ёжик',
    'Петр Ёжиков',
    '+7 (900) 000-00-00',
    'м. Кедр',
    'ÕÜ',
    '',
    null,
  ])
    for (const variants of [
      ['кедп', 'кедр'],
      ['экоферма'],
      ['ежик'],
      ['9000'],
      ['õü'],
      ['кед-р'],
      ['кедр', '\u0001kedr'],
    ])
      assert.equal(wordsMatch(raw, [variants]), oldWordsMatch(raw, [variants]), raw + ' ' + variants);
});

test('подбор для списка сделок: повторное использование номеров не меняет состав, переполнение не обрезает ответ', () => {
  const types = ['deal', 'deal_text', 'contact', 'contact_details', 'company', 'company_details', 'note'];
  const ids = (list, sq) =>
    db
      .prepare(searchHits(list, sq))
      .pluck()
      .all(searchParams(sq))
      .sort((a, b) => a - b);
  db.exec('BEGIN');
  try {
    const put = db.prepare("INSERT INTO search_index(entity_type,entity_id,text) VALUES ('note',?,' аэропорт')");
    put.run(300001);
    const check = (n, cached) => {
      const sq = searchIndex.withTypos(searchQuery('Аэропарт'), types);
      const old = withSearchTypos(db, searchQuery('Аэропарт'), types);
      assert.equal(!!sq.hitParams, cached);
      assert.equal(ids(['note'], sq).length, n);
      for (const list of [
        ['deal', 'deal_text'],
        ['note'],
        ['contact', 'contact_details'],
        ['company', 'company_details'],
      ])
        assert.deepEqual(ids(list, sq), ids(list, old), list.join(','));
    };
    check(1, true);
    for (let i = 2; i <= 32769; i++) put.run(300000 + i);
    check(32769, false);
  } finally {
    db.exec('ROLLBACK');
  }
});
