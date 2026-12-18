// Движок «обновить сделки».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImport } from './import-helpers.mjs';

const t = await setupImport('import-update-deals');
const { db, run, count, field, pipeline, adminId, newRole, newUser } = t;
const tg = field('contact', 'tg');
const bday = field('contact', 'день рождения', 'date');
const P1 = pipeline('Партнёры', [['найти тг'], ['Пишем']]);
const P2 = pipeline('Мероприятие', [['найти тг']]);
const stage = (pid, name) => db.prepare('SELECT id FROM stages WHERE pipeline_id=? AND name=?').pluck().get(pid, name);
const mkContact = (name, phone = '', owner = adminId) =>
  Number(
    db.prepare('INSERT INTO contacts (name,phone,owner_id) VALUES (?,?,?)').run(name, phone, owner).lastInsertRowid,
  );
const mkDeal = (name, pid, stageName, { contact = null, owner = adminId } = {}) => {
  const id = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,contact_id,owner_id) VALUES (?,?,?,?)')
      .run(name, stage(pid, stageName), contact, owner).lastInsertRowid,
  );
  if (contact) db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(id, contact);
  return id;
};
const IMPORT = [
  'deals.import',
  'contacts.import',
  'deals.edit',
  'contacts.edit',
  'contacts.create',
  'see.contact_details',
];

const anna = mkContact('Анна Петрова');
const d1 = mkDeal('Ромашка — Анна Петрова', P1, 'найти тг', { contact: anna });
const d2 = mkDeal('Мероприятие — Анна Петрова', P2, 'найти тг', { contact: anna });
const d3 = mkDeal('Лютик — Иван', P1, 'найти тг');
const closed = mkDeal('Закрытая — Пётр Старый', P1, 'Успешно реализовано');

const SETTINGS = {
  find: { deal_id: ['Сделка 1', 'Сделка 2'], pipelines: ['Партнёры', 'Мероприятие'] },
  check_name: 'Имя',
  stage: 'нашли тг',
  create_stage_after: 'найти тг',
  add_tags: ['обновлено_3дек'],
  contact: {
    fill: { phone: 'WhatsApp', email: 'Почта', 'field:tg': 'Telegram', 'field:день рождения': 'ДР' },
    create_name: 'Имя',
  },
};
const ROWS = [
  {
    Имя: 'Анна',
    'Сделка 1': String(d1),
    'Сделка 2': String(d2),
    WhatsApp: '89161112233',
    Почта: 'Anna@Example.RU',
    Telegram: '@anna',
    ДР: '12.03.1990',
  },
  { Имя: 'Иван', 'Сделка 1': String(d3), 'Сделка 2': '', WhatsApp: '', Почта: '', Telegram: '', ДР: '' },
];
const noProblems = r => assert.deepEqual(r.problems, [], JSON.stringify(r.problems));

test('пример из README: перевод на этап, тег, телефон в пустое поле контакта', () => {
  const plan = run('update_deals', SETTINGS, ROWS);
  noProblems(plan);
  assert.equal(db.prepare("SELECT COUNT(*) FROM stages WHERE name='нашли тг'").pluck().get(), 0, 'план не пишет');
  const r = run('update_deals', SETTINGS, ROWS, { apply: true });
  noProblems(r);
  assert.equal(r.committed, true);
  assert.deepEqual(r.summary['этапы созданы'], [
    { воронка: 'Партнёры', этап: 'нашли тг' },
    { воронка: 'Мероприятие', этап: 'нашли тг' },
  ]);
  assert.equal(r.summary.переведено, 3);
  assert.equal(r.summary['тег поставлен'], 3);
  assert.equal(r.summary['сделок найдено'], 3);
  assert.equal(r.summary['контактов создано'], 1, 'у Ивана нет контакта: создан по create_name');
  const stages = db
    .prepare('SELECT s.name FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.id IN (?,?,?)')
    .pluck()
    .all(d1, d2, d3);
  assert.deepEqual(stages, ['нашли тг', 'нашли тг', 'нашли тг']);
  const order = db.prepare('SELECT name FROM stages WHERE pipeline_id=? ORDER BY sort_order').pluck().all(P1);
  assert.deepEqual(order.slice(0, 3), ['найти тг', 'нашли тг', 'Пишем'], 'этап встал сразу после найти тг');
  const c = db.prepare('SELECT phone,work_phone,email FROM contacts WHERE id=?').get(anna);
  assert.deepEqual(c, { phone: '+7 (916) 111-22-33', work_phone: '', email: 'anna@example.ru' });
  assert.equal(
    db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').pluck().get(bday, anna),
    '1990-03-12',
  );
  assert.equal(db.prepare('SELECT tags FROM deals WHERE id=?').pluck().get(d1), 'обновлено_3дек');
  const feed = db.prepare('SELECT event,via,user_id FROM activity WHERE deal_id=? ORDER BY id').all(d1);
  assert.ok(feed.some(f => f.event === 'Этап изменён: нашли тг' && f.via === 'mcp' && f.user_id === adminId));
  assert.ok(
    db
      .prepare("SELECT COUNT(*) FROM deal_stage_history WHERE deal_id=? AND to_stage_name='нашли тг'")
      .pluck()
      .get(d1) === 1,
  );
  assert.ok(
    db
      .prepare("SELECT COUNT(*) FROM entity_activity WHERE entity_id=? AND event LIKE 'Дописано из таблицы%'")
      .pluck()
      .get(anna) === 1,
  );
  assert.ok(tg);
});

test('повтор: «уже на этапе», тег не дублируется, поля «уже было»', () => {
  const before = ['deals', 'activity', 'entity_activity', 'stages'].map(count);
  const r = run('update_deals', SETTINGS, ROWS, { apply: true });
  noProblems(r);
  assert.equal(r.summary.переведено, 0);
  assert.equal(r.summary['уже на этапе'], 3);
  assert.equal(r.summary['тег поставлен'], 0);
  assert.equal(r.summary['полей уже было'], 4);
  assert.equal(r.summary['полей контакта дописано'], 0);
  assert.deepEqual(r.summary['этапы созданы'], []);
  assert.deepEqual(['deals', 'activity', 'entity_activity', 'stages'].map(count), before);
});

test('deal_id чужой воронки менеджера: ошибка как у несуществующей', async () => {
  const role = await newRole({ pipeline_scope: 'assigned', rights: IMPORT });
  const m = await newUser(role.id);
  await t.setPipelines(m.id, [P1]);
  const settings = { find: { deal_id: 'Н', pipelines: ['Партнёры'] }, stage: 'Пишем' };
  const foreign = mkDeal('Чужая в Мероприятии', P2, 'найти тг');
  const a = run('update_deals', settings, [{ Н: String(foreign) }], { user: m.id });
  const b = run('update_deals', settings, [{ Н: '999999' }], { user: m.id });
  assert.equal(a.blocked && b.blocked, true);
  assert.equal(a.problems[0].text.replace(String(foreign), '#'), b.problems[0].text.replace('999999', '#'));
  // воронка из настроек, невидимая менеджеру — как несуществующая
  const c = run(
    'update_deals',
    { ...settings, find: { deal_id: 'Н', pipelines: ['Мероприятие'] } },
    [{ Н: String(foreign) }],
    { user: m.id },
  );
  const e = run(
    'update_deals',
    { ...settings, find: { deal_id: 'Н', pipelines: ['Нет такой'] } },
    [{ Н: String(foreign) }],
    { user: m.id },
  );
  assert.equal(c.problems[0].text.replace('Мероприятие', '#'), e.problems[0].text.replace('Нет такой', '#'));
  assert.ok(!c.problems[0].text.split('Есть:')[1].includes('Мероприятие'));
  assert.equal(db.prepare('SELECT stage_id FROM deals WHERE id=?').pluck().get(foreign), stage(P2, 'найти тг'));
  // чужая сделка в видимой воронке, но не своя: тот же ответ
  const others = mkDeal('Чужая в Партнёрах', P1, 'найти тг', { owner: adminId });
  const f = run('update_deals', settings, [{ Н: String(others) }], { user: m.id });
  assert.equal(f.problems[0].text.replace(String(others), '#'), b.problems[0].text.replace('999999', '#'));
});

test('check_name не подошёл — план blocked, база не тронута', () => {
  const x = mkDeal('Совсем Другой Человек', P1, 'найти тг');
  const before = ['activity', 'deal_stage_history'].map(count);
  const r = run(
    'update_deals',
    { find: { deal_id: 'Н', pipelines: ['Партнёры'] }, check_name: 'Имя', stage: 'Пишем' },
    [{ Н: String(x), Имя: 'Анна Петрова' }],
    { apply: true },
  );
  assert.equal(r.blocked, true);
  assert.match(r.problems[0].text, /не похожа на «Анна Петрова»/);
  assert.equal(r.problems[0].row, 1);
  assert.deepEqual(['activity', 'deal_stage_history'].map(count), before);
  assert.equal(db.prepare('SELECT stage_id FROM deals WHERE id=?').pluck().get(x), stage(P1, 'найти тг'));
});

test('нет deals.edit — ошибка плана; нет contacts.edit — перевод идёт, контакт не дописывается и в плане сказано', async () => {
  const noEdit = await newUser((await newRole({ rights: ['deals.import', 'contacts.edit'] })).id);
  const own = mkDeal('Моя сделка без права', P1, 'найти тг', { owner: noEdit.id });
  const settings = { find: { deal_id: 'Н', pipelines: ['Партнёры'] }, stage: 'Пишем' };
  const a = run('update_deals', settings, [{ Н: String(own) }], { user: noEdit.id, apply: true });
  assert.equal(a.blocked, true);
  assert.match(a.problems[0].text, /Нет права редактировать сделки/);
  const m = await newUser((await newRole({ rights: ['deals.import', 'deals.edit', 'see.contact_details'] })).id);
  const ct = mkContact('Пётр Свой', '', m.id);
  const mine = mkDeal('Моя сделка Пётр', P1, 'найти тг', { owner: m.id, contact: ct });
  const b = run(
    'update_deals',
    { ...settings, contact: { fill: { phone: 'Т' } } },
    [{ Н: String(mine), Т: '9031112233' }],
    { user: m.id, apply: true },
  );
  noProblems(b);
  assert.equal(b.summary.переведено, 1);
  assert.equal(db.prepare('SELECT phone FROM contacts WHERE id=?').pluck().get(ct), '');
  assert.ok(b.warnings.some(w => /нет права редактировать контакты/.test(w)));
});

test('закрытые сделки пропущены; skip_closed=false — тронуты', () => {
  const settings = { find: { deal_name: 'Н', pipelines: ['Партнёры'] }, add_tags: ['закр'] };
  const rows = [{ Н: 'Закрытая — Пётр Старый' }];
  const a = run('update_deals', settings, rows, { apply: true });
  noProblems(a);
  assert.equal(a.summary['закрытые пропущены'], 1);
  assert.equal(a.summary['тег поставлен'], 0);
  const b = run('update_deals', { ...settings, skip_closed: false }, rows, { apply: true });
  assert.equal(b.summary['тег поставлен'], 1);
  assert.equal(db.prepare('SELECT tags FROM deals WHERE id=?').pluck().get(closed), 'закр');
});

test('поиск по телефону находит сделки контакта в двух воронках', () => {
  const p = mkContact('Телефонный Контакт', '+7 (905) 000-11-22');
  const x1 = mkDeal('Т1', P1, 'найти тг', { contact: p });
  const x2 = mkDeal('Т2', P2, 'найти тг', { contact: p });
  const r = run(
    'update_deals',
    { find: { contact_phone: 'Тел', pipelines: ['Партнёры', 'Мероприятие'] }, add_tags: ['тел'] },
    [{ Тел: '8 905 000 11 22' }, { Тел: '8 999 000 00 00' }],
    { apply: true },
  );
  noProblems(r);
  assert.equal(r.summary['сделок найдено'], 2);
  assert.deepEqual(r.summary['строки без сделок'], [2]);
  assert.ok([x1, x2].every(id => db.prepare('SELECT tags FROM deals WHERE id=?').pluck().get(id) === 'тел'));
});

test('менеджер «только свои» не находит чужие сделки по телефону, права не выдают чужого', async () => {
  const m = await newUser((await newRole({ rights: IMPORT })).id);
  const foreignContact = mkContact('Чужая Анна', '+7 (905) 777-88-99');
  const foreignDeal = mkDeal('Чужая сделка', P1, 'найти тг', { contact: foreignContact });
  const r = run(
    'update_deals',
    { find: { contact_phone: 'Тел', pipelines: ['Партнёры'] }, add_tags: ['х'] },
    [{ Тел: '9057778899' }],
    { user: m.id, apply: true },
  );
  noProblems(r);
  assert.equal(r.summary['сделок найдено'], 0);
  assert.deepEqual(r.summary['строки без сделок'], [1]);
  assert.equal(db.prepare('SELECT tags FROM deals WHERE id=?').pluck().get(foreignDeal), '');
});

test('видимость сделок пачки: запрос по номерам идёт по первичному ключу при ролях «свои», «отдел», «назначенные воронки»', async () => {
  const { dealSqlFor } = await import('../server/access/policy.js');
  const mk = (deals, pipes) => ({
    me: 1,
    deals,
    team: '[1,2]',
    pipes,
    base: false,
    see: {},
    hiddenFields: [],
    guest: false,
  });
  for (const vis of [mk('own', null), mk('group', null), mk('own', '[1,2]'), mk('all', '[1]')]) {
    const { sql, params } = dealSqlFor(vis, 'd');
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT d.id FROM json_each(@ids) j CROSS JOIN deals d ON d.id=j.value WHERE ${sql}`)
      .all({ ...params, ids: '[]' })
      .map(r => r.detail)
      .join(' | ');
    assert.match(plan, /SEARCH d USING (INTEGER )?PRIMARY KEY/, plan);
    assert.doesNotMatch(plan, /SCAN d\b/, plan);
  }
});

test('контакт из корзины не дописывается; без deals.edit контакт второй сделки строки не переносится (правка 13)', async () => {
  const trashed = mkContact('Удалённый Контакт');
  db.prepare('UPDATE contacts SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(trashed);
  const dd = mkDeal('Сделка с контактом из корзины', P1, 'найти тг', { contact: trashed });
  const r = run(
    'update_deals',
    { find: { deal_id: 'Н', pipelines: ['Партнёры'] }, contact: { fill: { phone: 'Т' } } },
    [{ Н: String(dd), Т: '9071112233' }],
    { apply: true },
  );
  noProblems(r);
  assert.equal(
    db.prepare('SELECT phone FROM contacts WHERE id=?').pluck().get(trashed),
    '',
    'контакт из корзины не тронут',
  );
  // роль без deals.edit: контакт первой сделки строки второй не привязывается
  const m = await newUser((await newRole({ rights: ['deals.import', 'contacts.edit', 'see.contact_details'] })).id);
  const c = mkContact('Контакт Первой', '', m.id);
  const d1 = mkDeal('Первая со своим', P1, 'найти тг', { contact: c, owner: m.id });
  const d2 = mkDeal('Вторая без контакта', P1, 'найти тг', { owner: m.id });
  const x = run(
    'update_deals',
    { find: { deal_id: ['А', 'Б'], pipelines: ['Партнёры'] }, contact: { fill: { phone: 'Т' } } },
    [{ А: String(d1), Б: String(d2), Т: '9081112233' }],
    { user: m.id, apply: true },
  );
  noProblems(x);
  assert.equal(
    db.prepare('SELECT contact_id FROM deals WHERE id=?').pluck().get(d2),
    null,
    'вторая сделка контакт не получила',
  );
  assert.equal(db.prepare('SELECT COUNT(*) FROM deal_contacts WHERE deal_id=?').pluck().get(d2), 0);
  assert.equal(
    db.prepare('SELECT phone FROM contacts WHERE id=?').pluck().get(c),
    '+7 (908) 111-22-33',
    'контакт первой дописан',
  );
});

test('этап «отказ» как цель: нужна lost_reason, без неё — план остановлен (правка 17)', () => {
  const d = mkDeal('Кандидат на отказ', P1, 'найти тг');
  const rows = [{ Н: String(d) }];
  const base = { find: { deal_id: 'Н', pipelines: ['Партнёры'] }, stage: 'Закрыто и не реализовано' };
  const stopped = run('update_deals', base, rows);
  assert.equal(stopped.blocked, true);
  assert.match(stopped.problems[0].text, /lost_reason/);
  const ok = run('update_deals', { ...base, lost_reason: 'Дорого' }, rows, { apply: true });
  noProblems(ok);
  assert.equal(db.prepare('SELECT loss_reason FROM deals WHERE id=?').pluck().get(d), 'Дорого');
  assert.equal(
    db.prepare('SELECT s.kind FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.id=?').pluck().get(d),
    'lost',
  );
});

test('create_name пустой или «-»: контакт не создаётся, предупреждение со строками (правка 18)', () => {
  const d = mkDeal('Без контакта 18', P1, 'найти тг');
  const before = count('contacts');
  const r = run(
    'update_deals',
    { find: { deal_id: 'Н', pipelines: ['Партнёры'] }, contact: { create_name: 'Имя' } },
    [{ Н: String(d), Имя: '-' }],
    { apply: true },
  );
  noProblems(r);
  assert.equal(count('contacts'), before);
  assert.ok(r.warnings.some(w => /имя пустое \(строки 1\)/.test(w)));
});

test('теги: переполнение 1000 знаков — проблема строки; календарная дата контакта (правки 16 и 19)', () => {
  const d = mkDeal('Теги 19', P1, 'найти тг');
  const big = Array.from({ length: 50 }, (_, i) => 'тег' + 'я'.repeat(30) + i);
  const r = run('update_deals', { find: { deal_id: 'Н', pipelines: ['Партнёры'] }, add_tags: big }, [{ Н: String(d) }]);
  assert.equal(r.blocked, true);
  assert.equal(r.problems[0].row, 1);
  assert.match(r.problems[0].text, /1000 знаков/);
  const bad = run(
    'update_deals',
    { find: { deal_id: 'Н', pipelines: ['Партнёры'] }, contact: { fill: { 'field:день рождения': 'ДР' } } },
    [{ Н: String(d1), ДР: '31.04.2026' }],
  );
  assert.equal(bad.blocked, true);
  assert.match(bad.problems[0].text, /Поле «день рождения»/);
});
