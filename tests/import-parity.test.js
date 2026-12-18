// Сверка с Python: на одинаковых копиях одной базы скрипты tools/import/sheet_new_deals.py и
// sheet_update_deals.py и серверные движки JS дают одну и ту же базу (без времён и источника via). Известные расхождения
// (регистр юникода) — отдельным тестом. Тест пропускается, если нет python3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDb } from '../server/db.js';
import { usePolicyDb, importGrant } from '../server/access/policy.js';
import { parseSettings } from '../server/import/settings.js';
import { registerImportFunctions } from '../server/import/db-functions.js';
import { computePlan } from '../server/import/run.js';

const hasPython = spawnSync('python3', ['--version']).status === 0;
const opts = { skip: hasPython ? false : 'нет python3' };
process.env.NODE_ENV = 'test';
const dir = mkdtempSync(join(tmpdir(), 'today-import-parity-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const ACTOR = 'import@example.test';

// базовая база: сотрудник-актёр, свои поля, воронка «Образец» с этапами, пара существующих контактов и сделок
function baseDb(name) {
  const path = join(dir, name);
  const db = createDb(path);
  const role = db.prepare("SELECT id FROM roles WHERE kind='owner'").pluck().get();
  db.prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Импорт',?,'h',?)").run(ACTOR, role);
  for (const [e, n, t] of [
    ['contact', 'tg', 'text'],
    ['contact', 'день рождения', 'date'],
    ['company', 'ИНН', 'text'],
    ['deal', 'Группа', 'select'],
  ])
    db.prepare("INSERT INTO custom_fields (entity_type,name,field_type,options_json) VALUES (?,?,?,'[]')").run(e, n, t);
  const mk = (pname, stages) => {
    const pid = Number(
      db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,?)').run(pname, 5).lastInsertRowid,
    );
    stages.forEach(([n, kind], i) =>
      db
        .prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)')
        .run(pid, n, '#abcdef', i, kind),
    );
    return pid;
  };
  const p1 = mk('Образец', [
    ['База', 'active'],
    ['найти тг', 'active'],
    ['Пишем', 'active'],
    ['Успешно реализовано', 'won'],
    ['Закрыто и не реализовано', 'lost'],
  ]);
  const p2 = mk('Мероприятие', [
    ['найти тг', 'active'],
    ['Пишем', 'active'],
  ]);
  const actor = db.prepare('SELECT id FROM users WHERE email=?').pluck().get(ACTOR);
  const contact = Number(
    db.prepare("INSERT INTO contacts (name,phone,owner_id) VALUES ('Анна Старая','+7 (916) 111-22-33',?)").run(actor)
      .lastInsertRowid,
  );
  const st = (pid, n) => db.prepare('SELECT id FROM stages WHERE pipeline_id=? AND name=?').pluck().get(pid, n);
  const deal = (n, pid, s, c = null) => {
    const id = Number(
      db.prepare('INSERT INTO deals (name,stage_id,contact_id,owner_id) VALUES (?,?,?,?)').run(n, st(pid, s), c, actor)
        .lastInsertRowid,
    );
    if (c) db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(id, c);
    return id;
  };
  const ids = [
    deal('Ромашка — Анна Старая', p1, 'найти тг', contact),
    deal('Мероприятие — Анна Старая', p2, 'найти тг', contact),
    deal('Лютик — Иван', p1, 'найти тг'),
    deal('Закрытая — Пётр', p1, 'Успешно реализовано'),
  ];
  db.close();
  return { path, ids };
}

// выгрузка таблиц без времён и источника
const TABLES = [
  'pipelines',
  'stages',
  'custom_fields',
  'custom_field_values',
  'companies',
  'contacts',
  'deals',
  'deal_contacts',
  'notes',
  'activity',
  'entity_activity',
  'deal_stage_history',
  'deal_field_history',
];
// first_name и last_name: сервер раскладывает имя, как браузерная загрузка CSV (nameParts), Python кладёт всё в имя (правка 19)
const SKIP = new Set(['created_at', 'updated_at', 'via', 'first_name', 'last_name']);
function dump(path) {
  const db = new Database(path, { readonly: true });
  const out = {};
  for (const table of TABLES) {
    const cols = db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map(c => c.name)
      .filter(c => !SKIP.has(c));
    const rows = db.prepare(`SELECT ${cols.join(',')} FROM ${table} ORDER BY ${cols.join(',')}`).all();
    // варианты списка: Python пишет JSON с пробелами после запятых, сервер — компактно (разница только в записи)
    if (table === 'custom_fields') for (const r of rows) r.options_json = JSON.stringify(JSON.parse(r.options_json));
    // текст ленты: у Python «(<файл>)», у сервера «через агента (план N)»
    out[table] =
      table === 'activity'
        ? rows.map(r => ({ ...r, event: r.event.replace(/^(Сделка создана: загрузка из таблицы).*$/, '$1') }))
        : rows;
  }
  db.close();
  return out;
}
const csv = rows => {
  const cols = Object.keys(rows[0]);
  const q = v => (/[",\n]/.test(v) ? `"${String(v).replaceAll('"', '""')}"` : v);
  return [cols.join(','), ...rows.map(r => cols.map(c => q(r[c] ?? '')).join(','))].join('\n') + '\n';
};
function python(script, conf, rows, db) {
  const c = join(dir, 'conf.json'),
    r = join(dir, 'rows.csv');
  writeFileSync(c, JSON.stringify(conf));
  writeFileSync(r, csv(rows));
  const run = spawnSync('python3', ['-I', join(process.cwd(), 'tools/import', script), c, r, db, '--apply'], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}
function js(kind, conf, rows, path, { role = null } = {}) {
  const db = createDb(path);
  usePolicyDb(db);
  const userId = db.prepare('SELECT id FROM users WHERE email=?').pluck().get(ACTOR);
  // роль сотрудника: «own» — «Менеджер» (только свои сделки) с правами загрузки; данные базы его собственные, поэтому
  // результат тот же, что у Python, который ролей не знает
  if (role) {
    const scope = db
      .prepare(`SELECT id FROM roles WHERE name='${role === 'own' ? 'Менеджер' : 'Руководитель отдела'}'`)
      .pluck()
      .get();
    db.prepare('UPDATE roles SET rights_json=? WHERE id=?').run(
      JSON.stringify([
        'deals.import',
        'contacts.import',
        'deals.edit',
        'contacts.edit',
        'contacts.create',
        'see.contact_details',
        'settings.pipelines',
        'api.mcp',
      ]),
      scope,
    );
    db.prepare('UPDATE users SET role_id=? WHERE id=?').run(scope, userId);
  }
  const { settings, errors } = parseSettings(kind, conf);
  assert.deepEqual(errors, []);
  registerImportFunctions(db, { actor: userId, quiet: kind === 'new_deals' });
  const columns = [...new Set(rows.flatMap(r => Object.keys(r)))];
  const result = computePlan({
    db,
    kind,
    planId: 1,
    settings,
    grant: importGrant({ user: { id: userId }, via: 'mcp' }),
    rows,
    columns,
    apply: true,
  });
  db.close();
  return result;
}
// две одинаковые копии
function twins(name) {
  const a = baseDb(`${name}-py.db`);
  const b = join(dir, `${name}-js.db`);
  copyFileSync(a.path, b);
  return { py: a.path, js: b, ids: a.ids };
}

const newDeals = role => () => {
  const { py, js: jsPath } = twins('new' + role);
  const rows = [
    {
      Компания: 'Ромашка',
      ИНН: '7701234567',
      Имя: 'Анна Петрова',
      ТГ: '@anna_p',
      Телефон: '89161234567',
      Статус: '',
      Группа: 'Север',
      Заметка: 'просила перезвонить',
      Бюджет: '1 500',
    },
    {
      Компания: 'Ромашка',
      ИНН: '7701234567',
      Имя: 'Иван Сидоров',
      ТГ: 'не нашла',
      Телефон: '',
      Статус: 'отказ',
      Группа: 'Север',
      Заметка: '',
      Бюджет: '',
    },
    {
      Компания: 'Лютик',
      ИНН: '-',
      Имя: 'Анна Петрова',
      ТГ: 'https://t.me/ anna_p',
      Телефон: '',
      Статус: 'теплые',
      Группа: 'Юг',
      Заметка: '',
      Бюджет: '70000',
    },
    {
      Компания: 'Одуванчик',
      ИНН: '',
      Имя: 'Старая Анна',
      ТГ: '',
      Телефон: '+7 916 111-22-33',
      Статус: 'теплые',
      Группа: '',
      Заметка: 'Город',
      Бюджет: '',
    },
    { Компания: '', ИНН: '', Имя: '', ТГ: '', Телефон: '', Статус: '', Группа: '', Заметка: '', Бюджет: '' },
    {
      Компания: 'Ромашка',
      ИНН: '7701234567',
      Имя: 'Анна Петрова',
      ТГ: '@anna_p',
      Телефон: '8 495 123-45-67 доб. 12',
      Статус: 'теплые',
      Группа: 'Север',
      Заметка: '',
      Бюджет: '',
    },
  ];
  const conf = {
    pipeline: 'Новая воронка',
    stages_from: 'Образец',
    deal_name: '{Компания} — {Имя}',
    stage: { column: 'Статус', map: { отказ: 'Закрыто и не реализовано', теплые: 'Пишем' }, default: 'База' },
    tags: ['таблица', 'Тест'],
    price: 'Бюджет',
    company: { name: 'Компания', inn: 'ИНН', inn_field: 'ИНН' },
    contact: { name: 'Имя', phone: 'Телефон', 'field:tg': 'ТГ', match_field: 'tg' },
    deal_fields: { Группа: 'Группа' },
    note: ['Заметка'],
    skip_values: ['не нашла'],
  };
  const dry = python('sheet_new_deals.py', { ...conf, actor: ACTOR }, rows, py);
  const r = js('new_deals', conf, rows, jsPath, { role: role === 'admin' ? null : role });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(dump(jsPath), dump(py));
  for (const key of [
    'строк',
    'воронка создана',
    'компаний новых',
    'компаний найдено',
    'контактов новых',
    'контактов найдено',
    'сделок',
    'пропущено (уже есть)',
  ])
    assert.deepEqual(r.summary[key], dry[key], key);
  assert.deepEqual(r.summary['по этапам'], dry['по этапам']);
  // повтор: обе стороны ничего не меняют
  const before = dump(jsPath);
  python('sheet_new_deals.py', { ...conf, actor: ACTOR }, rows, py);
  js('new_deals', conf, rows, jsPath, { role: role === 'admin' ? null : role });
  assert.deepEqual(dump(jsPath), before);
  assert.deepEqual(dump(jsPath), dump(py));
};

const updateDeals = role => () => {
  const { py, js: jsPath, ids } = twins('upd' + role);
  const rows = [
    {
      Имя: 'Анна',
      'Сделка 1': String(ids[0]),
      'Сделка 2': String(ids[1]),
      WhatsApp: '89161112233',
      Почта: 'Anna@Example.RU',
      Telegram: '@anna',
      ДР: '12.03.1990',
    },
    {
      Имя: 'Иван',
      'Сделка 1': String(ids[2]),
      'Сделка 2': '',
      WhatsApp: '8 495 123-45-67',
      Почта: '',
      Telegram: '',
      ДР: '',
    },
    { Имя: 'Пётр', 'Сделка 1': String(ids[3]), 'Сделка 2': '', WhatsApp: '', Почта: '', Telegram: '', ДР: '' },
  ];
  const conf = {
    find: { deal_id: ['Сделка 1', 'Сделка 2'], pipelines: ['Образец', 'Мероприятие'] },
    check_name: 'Имя',
    stage: 'нашли тг',
    create_stage_after: 'найти тг',
    add_tags: ['обновлено_3дек'],
    contact: {
      fill: { phone: 'WhatsApp', email: 'Почта', 'field:tg': 'Telegram', 'field:день рождения': 'ДР' },
      create_name: 'Имя',
    },
  };
  const dry = python('sheet_update_deals.py', { ...conf, actor: ACTOR }, rows, py);
  const r = js('update_deals', conf, rows, jsPath, { role: role === 'admin' ? null : role });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(dump(jsPath), dump(py));
  for (const key of [
    'строк',
    'сделок найдено',
    'переведено',
    'уже на этапе',
    'закрытые пропущены',
    'тег поставлен',
    'контактов создано',
    'полей контакта дописано',
    'полей уже было',
  ])
    assert.equal(r.summary[key], dry[key], key);
  assert.equal(r.summary['этапы созданы'].length, dry['этапы созданы'].length);
  const before = dump(jsPath);
  python('sheet_update_deals.py', { ...conf, actor: ACTOR }, rows, py);
  js('update_deals', conf, rows, jsPath, { role: role === 'admin' ? null : role });
  assert.deepEqual(dump(jsPath), before);
  assert.deepEqual(dump(jsPath), dump(py));
};
for (const role of ['admin', 'own', 'group']) {
  test(`новые сделки: Python и JS дают одну и ту же базу (роль ${role})`, opts, newDeals(role));
  test(`обновление: Python и JS дают одну и ту же базу (роль ${role})`, opts, updateDeals(role));
}

test('расхождение: компания с другим регистром кириллицы — у Python две, у сервера одна', opts, () => {
  const { py, js: jsPath } = twins('case');
  const rows = [
    { Н: 'р1', К: 'ЗАО Ромашка' },
    { Н: 'р2', К: 'зао ромашка' },
  ];
  const conf = { pipeline: 'Образец', deal_name: '{Н}', company: { name: 'К' } };
  const dry = python('sheet_new_deals.py', { ...conf, actor: ACTOR }, rows, py);
  const r = js('new_deals', conf, rows, jsPath);
  assert.equal(dry['компаний новых'], 2, 'Python: SQL lower() только латиница');
  assert.equal(r.summary['компаний новых'], 1, 'сервер: регистр как в браузере');
});

test('расхождения пп. 14–18 правок: сервер строже Python, ожидаемое задано явно', opts, () => {
  const { py, js: jsPath, ids } = twins('strict');
  // 14 бюджет: «1 500,50» — Python склеивает цифры (150050), сервер округляет как браузерная загрузка CSV (1501)
  const price = [{ Н: 'Бюджет', Б: '1 500,50' }];
  const pc = { pipeline: 'Образец', deal_name: '{Н}', price: 'Б' };
  python('sheet_new_deals.py', { ...pc, actor: ACTOR }, price, py);
  js('new_deals', pc, price, jsPath);
  assert.equal(
    new Database(py, { readonly: true }).prepare("SELECT price FROM deals WHERE name='Бюджет'").pluck().get(),
    150050,
  );
  assert.equal(
    new Database(jsPath, { readonly: true }).prepare("SELECT price FROM deals WHERE name='Бюджет'").pluck().get(),
    1501,
  );
  // 16 дата «30.02.2026»: Python пишет значение как есть мимо правил поля, сервер отвечает проблемой строки с названием поля
  const bday = [{ Н: 'Дата', Т: '@x', ДР: '30.02.2026' }];
  const dc = { pipeline: 'Образец', deal_name: '{Н}', contact: { name: 'Н', 'field:день рождения': 'ДР' } };
  python('sheet_new_deals.py', { ...dc, actor: ACTOR }, bday, py);
  const r = js('new_deals', dc, bday, jsPath);
  assert.equal(r.blocked, true);
  assert.match(r.problems[0].text, /Поле «день рождения»/);
  // 17 этап отказа как цель: Python переводит без причины, сервер требует lost_reason
  const lost = [{ Н: 'Имя', Д: String(ids[2]) }];
  const lc = { find: { deal_id: 'Д', pipelines: ['Образец'] }, stage: 'Закрыто и не реализовано' };
  python('sheet_update_deals.py', { ...lc, actor: ACTOR }, lost, py);
  const l = js('update_deals', lc, lost, jsPath);
  assert.equal(l.blocked, true);
  assert.match(l.problems[0].text, /lost_reason/);
  // 18 create_name «-»: Python создаёт контакт с именем «-», сервер контакт не создаёт
  const dash = [{ Н: 'Имя', Д: String(ids[3]) }];
  const cc = { find: { deal_id: 'Д', pipelines: ['Образец'] }, skip_closed: false, contact: { create_name: 'Н' } };
  const pyBefore = new Database(py, { readonly: true })
    .prepare("SELECT COUNT(*) FROM contacts WHERE name='-'")
    .pluck()
    .get();
  python('sheet_update_deals.py', { ...cc, actor: ACTOR }, [{ Н: '-', Д: dash[0].Д }], py);
  const dashRun = js('update_deals', cc, [{ Н: '-', Д: dash[0].Д }], jsPath);
  assert.equal(
    new Database(py, { readonly: true }).prepare("SELECT COUNT(*) FROM contacts WHERE name='-'").pluck().get(),
    pyBefore + 1,
  );
  assert.equal(
    new Database(jsPath, { readonly: true }).prepare("SELECT COUNT(*) FROM contacts WHERE name='-'").pluck().get(),
    0,
  );
  assert.ok(dashRun.warnings.some(w => /имя пустое/.test(w)));
});
