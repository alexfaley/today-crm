import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDb } from '../server/db.js';
import {
  addLegacyColumns,
  migrateRoles,
  migrateUsers,
  oldToRights,
  roleForOld,
  TEMPLATES,
} from '../server/access/migrate.js';
import { ALL_RIGHTS } from '../server/access/catalog.js';
import { cookieClient, openServer } from './api-harness.mjs';

const mem = () => createDb(':memory:');
// база «до ролей»: отметки переноса нет — перенос сотрудников при следующем запуске ещё впереди
const unmigrated = db => db.prepare("DELETE FROM app_settings WHERE key='roles_migrated'").run();
// прежние столбцы прав: их нет у новой базы, базу «до ролей» тесты собирают сами
const legacyMem = () => {
  const db = mem();
  addLegacyColumns(db);
  return db;
};
const addUser = (db, email, role, deal, task, perms = '{}') =>
  db
    .prepare(
      'INSERT INTO users (name,email,password_hash,role,deal_access,task_access,permissions_json) VALUES (?,?,?,?,?,?,?)',
    )
    .run(email, email, 'x', role, deal, task, perms).lastInsertRowid;

test('перенос: роли повторяют старые права, повторный запуск ничего не меняет', () => {
  const db = legacyMem();
  const admin = addUser(db, 'a@x', 'admin', 'all', 'all');
  const full = addUser(db, 'f@x', 'member', 'all', 'all');
  const own = addUser(db, 'o@x', 'member', 'own', 'own', '{"deal":{"delete":false}}');
  const own2 = addUser(db, 'o2@x', 'member', 'own', 'own', '{"deal":{"delete":false}}');
  unmigrated(db);
  migrateRoles(db);
  migrateRoles(db);
  const role = id => db.prepare('SELECT r.* FROM roles r JOIN users u ON u.role_id=r.id WHERE u.id=?').get(id);
  assert.equal(role(admin).kind, 'owner');
  assert.deepEqual(JSON.parse(role(admin).rights_json), [...ALL_RIGHTS]);
  assert.equal(role(full).deal_scope, 'all');
  assert.ok(JSON.parse(role(full).rights_json).includes('deals.delete'));
  assert.equal(role(own).deal_scope, 'own');
  assert.ok(!JSON.parse(role(own).rights_json).includes('deals.delete'));
  assert.ok(!JSON.parse(role(own).rights_json).includes('reports.compare'));
  assert.equal(role(own).id, role(own2).id);
  assert.deepEqual([role(full).name, role(own).name], ['Сотрудник', 'Сотрудник 2']);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM roles WHERE kind='owner'").get().n, 1);
  assert.deepEqual(
    db
      .prepare('SELECT builtin FROM roles WHERE builtin IS NOT NULL ORDER BY builtin')
      .all()
      .map(r => r.builtin),
    ['guest', 'lead', 'manager', 'owner'],
  );
  assert.equal(db.prepare('SELECT COUNT(*) n FROM users WHERE role_id IS NULL').get().n, 0);
});

test('перенос: различия старых прав попадают в отчёт', () => {
  const base = {
    role: 'member',
    deal_access: 'all',
    task_access: 'own',
    contact_access: 'all',
    company_access: 'all',
    permissions_json: '{}',
  };
  assert.deepEqual(oldToRights(base).diffs.length, 1);
  const split = oldToRights({ ...base, task_access: 'all', permissions_json: '{"contact":{"delete":false}}' });
  assert.equal(split.diffs.length, 1);
  assert.ok(!split.rights.includes('contacts.delete'));
});

test('первая настройка и создание сотрудника выдают роль', async () => {
  const { db, base, close } = await openServer('roles');
  const client = cookieClient(base);
  const post = (path, body, status) => client(path, 'POST', body, status);
  try {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM users').get().n, 0);
    // почта с пробелами и заглавными: запись и поиск владельца нормализуют её одинаково
    const setup = await post('/setup', { name: 'A', email: ' A@Example.Test ', password: 'passphrase-for-tests' }, 200);
    // ответ первой настройки — без прежнего поля role, с правами владельца, как у входа: экран сразу
    // показывает все настройки, перезагрузка не нужна
    assert.equal('role' in setup, false);
    assert.equal(setup.id, 1);
    assert.equal(setup.email, 'a@example.test');
    assert.equal('password_hash' in setup, false);
    assert.equal(setup.role_kind, 'owner');
    assert.ok(setup.rights.includes('settings.maintenance'));
    const me = await (await fetch(base + '/me', { headers: { Cookie: client.cookie } })).json();
    assert.deepEqual(setup.rights, me.rights);
    assert.equal(setup.role_id, me.role_id);
    const kind = id =>
      db.prepare('SELECT r.kind FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=?').get(id)?.kind;
    assert.equal(kind(1), 'owner');
    // теперь роль задаётся номером, старые поля прав не принимаются
    await post(
      '/users',
      { name: 'M', email: 'm@example.test', password: 'passphrase-for-tests', deal_access: 'own' },
      400,
    );
    const builtinRole = kind => db.prepare('SELECT id FROM roles WHERE builtin=?').get(kind).id;
    const m = await post(
      '/users',
      { name: 'M', email: 'm@example.test', password: 'passphrase-for-tests', role_id: builtinRole('manager') },
      201,
    );
    const m2 = await post(
      '/users',
      { name: 'M2', email: 'm2@example.test', password: 'passphrase-for-tests', role_id: builtinRole('manager') },
      201,
    );
    const adm = await post(
      '/users',
      { name: 'B', email: 'b@example.test', password: 'passphrase-for-tests', role_id: builtinRole('owner') },
      201,
    );
    assert.equal(kind(m.id), 'staff');
    assert.equal(kind(adm.id), 'owner');
    const rid = id => db.prepare('SELECT role_id FROM users WHERE id=?').get(id).role_id;
    assert.equal(rid(m.id), rid(m2.id));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM users WHERE role_id IS NULL').get().n, 0);
  } finally {
    await close();
  }
});

test('сухой прогон не меняет файл базы и не печатает почт', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roles-'));
  const file = join(dir, 'old.db');
  const db = createDb(file);
  addLegacyColumns(db);
  addUser(db, 'secret@mail.test', 'member', 'own', 'all');
  db.prepare('UPDATE users SET role_id=NULL').run();
  unmigrated(db);
  db.close();
  const before = statSync(file);
  const out = execFileSync('node', ['scripts/roles-dry-run.mjs', file], { encoding: 'utf8' });
  const after = statSync(file);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  assert.match(out, /#1 /);
  assert.ok(!out.includes('secret@mail.test'));
});

const member = (over = {}) => ({
  role: 'member',
  deal_access: 'all',
  task_access: 'all',
  contact_access: 'all',
  company_access: 'all',
  permissions_json: '{}',
  ...over,
});

const FULL = [
  'deals.create',
  'deals.edit',
  'deals.delete',
  'deals.export',
  'deals.import',
  'contacts.create',
  'contacts.edit',
  'contacts.delete',
  'contacts.export',
  'contacts.import',
  'tasks.create',
  'tasks.edit',
  'tasks.delete',
  'notes.create',
  'files.upload',
  'see.contact_details',
  'see.files',
  'see.notes',
  'section.base',
  'section.inbox',
  'section.files',
  'reports.day',
  'reports.ceo',
  'reports.rop',
  'reports.compare',
  'reports.control',
  'reports.journal',
];

test('oldToRights: точный список прав для сотрудника без запретов', () => {
  const r = oldToRights(member());
  assert.deepEqual(r.rights, FULL);
  assert.equal(r.dealScope, 'all');
  assert.deepEqual(r.diffs, []);
});

test('oldToRights: запреты и own-доступ дают точные права, settings.* и api.* никогда', () => {
  const r = oldToRights(
    member({
      deal_access: 'own',
      task_access: 'own',
      contact_access: 'own',
      permissions_json: JSON.stringify({
        deal: { create: false, edit: false },
        task: { create: false, edit: false, delete: false },
      }),
    }),
  );
  assert.deepEqual(
    r.rights,
    FULL.filter(
      c =>
        ![
          'deals.create',
          'deals.edit',
          'deals.import',
          'notes.create',
          'files.upload',
          'tasks.create',
          'tasks.edit',
          'tasks.delete',
          'section.base',
          'reports.compare',
        ].includes(c),
    ),
  );
  assert.equal(r.dealScope, 'own');
  for (const u of [member(), member({ deal_access: 'own' }), member({ permissions_json: '{"deal":{"create":false}}' })])
    assert.ok(!oldToRights(u).rights.some(c => c.startsWith('settings.') || c.startsWith('api.')));
});

test('oldToRights: contact_access own или company_access own закрывает «Базу»', () => {
  assert.ok(!oldToRights(member({ contact_access: 'own' })).rights.includes('section.base'));
  assert.ok(!oldToRights(member({ company_access: 'own' })).rights.includes('section.base'));
  assert.ok(oldToRights(member()).rights.includes('section.base'));
});

test('oldToRights: каждое расхождение с прежней видимостью даёт строку в diffs', () => {
  assert.deepEqual(oldToRights(member()).diffs, []);
  assert.deepEqual(oldToRights(member({ task_access: 'own' })).diffs, [
    'задачи станут видны все: задачи коллег, в том числе без сделки и на чужих контактах и компаниях (раньше только свои)',
  ]);
  assert.deepEqual(oldToRights(member({ deal_access: 'own' })).diffs, [
    'задачи станут уже: только свои и по своим сделкам',
    'задачи: видны задачи своих сделок, назначенные другим, и свои задачи на чужих сделках (без сделки)',
  ]);
  const base = 'контакты и компании: без раздела «База», видны свои и связанные с видимыми сделками';
  const mine =
    'задачи: видны все задачи на чужих контактах и компаниях, в том числе без сделки, без номера и имени контакта и компании';
  const mineOwn =
    'задачи: видны задачи на чужих контактах и компаниях (назначенные мне и по видимым сделкам), без номера и имени контакта и компании';
  assert.deepEqual(oldToRights(member({ contact_access: 'own', company_access: 'own' })).diffs, [base, mine]);
  assert.deepEqual(oldToRights(member({ company_access: 'own' })).diffs, [base, mine]);
  assert.ok(oldToRights(member({ deal_access: 'own', contact_access: 'own' })).diffs.includes(mineOwn));
  const split = oldToRights(member({ permissions_json: '{"contact":{"delete":false,"edit":false}}' })).diffs;
  // строка о различии прав и строка о примечаниях контактов (правка контакта закрыта, сделки — нет)
  assert.equal(split.length, 2);
  assert.match(split[0], /\(edit, delete\)/);
  assert.match(split[1], /^примечания контактов/);
});

test('заготовки ролей: точные права, охваты и тип', () => {
  const db = mem();
  const t = Object.fromEntries(
    db
      .prepare('SELECT * FROM roles WHERE builtin IS NOT NULL')
      .all()
      .map(r => [r.builtin, r]),
  );
  const rights = r => JSON.parse(r.rights_json).sort();
  assert.deepEqual(rights(t.owner), [...ALL_RIGHTS].sort());
  assert.deepEqual(rights(t.guest), []);
  const lead = [
    'deals.create',
    'deals.edit',
    'deals.delete',
    'contacts.create',
    'contacts.edit',
    'tasks.create',
    'tasks.edit',
    'tasks.delete',
    'notes.create',
    'files.upload',
    'see.contact_details',
    'see.files',
    'see.notes',
    'section.base',
    'section.inbox',
    'section.files',
    'reports.day',
    'reports.ceo',
    'reports.rop',
    'reports.compare',
    'reports.control',
    'reports.journal',
    'settings.pipelines',
    'api.mcp',
  ];
  const manager = [
    'deals.create',
    'deals.edit',
    'contacts.create',
    'contacts.edit',
    'tasks.create',
    'tasks.edit',
    'tasks.delete',
    'notes.create',
    'files.upload',
    'see.contact_details',
    'see.files',
    'see.notes',
    'section.base',
    'section.inbox',
    'section.files',
    'reports.day',
    'reports.journal',
    'api.mcp',
  ];
  assert.deepEqual(rights(t.lead), lead.sort());
  assert.deepEqual(rights(t.manager), manager.sort());
  const meta = r => [r.name, r.kind, r.deal_scope, r.pipeline_scope];
  assert.deepEqual(meta(t.owner), ['Администратор', 'owner', 'all', 'all']);
  assert.deepEqual(meta(t.lead), ['Руководитель отдела', 'staff', 'group', 'all']);
  assert.deepEqual(meta(t.manager), ['Менеджер', 'staff', 'own', 'all']);
  assert.deepEqual(meta(t.guest), ['Гость', 'guest', 'all', 'assigned']);
  assert.equal(TEMPLATES.length, 4);
});

// «Журнал действий» менеджеру по умолчанию — заведённой базе один раз, снятое не возвращается
test('«Журнал действий» готовой роли «Менеджер» добавляется один раз', () => {
  const db = mem();
  const manager = () =>
    JSON.parse(db.prepare("SELECT rights_json FROM roles WHERE builtin='manager'").get().rights_json);
  const set = rights =>
    db.prepare("UPDATE roles SET rights_json=? WHERE builtin='manager'").run(JSON.stringify(rights));
  // база до правки: у менеджера нет журнала, отметки нет
  set(manager().filter(code => code !== 'reports.journal'));
  db.prepare("DELETE FROM app_settings WHERE key='manager_journal_granted'").run();
  migrateRoles(db);
  assert.ok(manager().includes('reports.journal'), 'право добавлено');
  // администратор снял — следующий запуск не возвращает
  set(manager().filter(code => code !== 'reports.journal'));
  migrateRoles(db);
  assert.ok(!manager().includes('reports.journal'));
});

test('oldToRights: deals.import идёт от deal.create, notes и files от deal.edit', () => {
  const noCreate = oldToRights(member({ permissions_json: '{"deal":{"create":false}}' })).rights;
  assert.deepEqual(
    FULL.filter(c => !noCreate.includes(c)),
    ['deals.create', 'deals.import'],
  );
  const noEdit = oldToRights(member({ permissions_json: '{"deal":{"edit":false}}' })).rights;
  assert.deepEqual(
    FULL.filter(c => !noEdit.includes(c)),
    ['deals.edit', 'notes.create', 'files.upload'],
  );
});

test('oldToRights: примечания и файлы контактов и компаний от правки сделок — строка в diffs', () => {
  // раньше примечание и файл контакта требовали правки контакта, компании — правки компании;
  // теперь примечание — notes.create, файл — files.upload, оба от правки сделок
  assert.deepEqual(
    oldToRights(member({ permissions_json: '{"contact":{"edit":false}}' })).diffs.filter(d =>
      d.startsWith('примечания'),
    ),
    ['примечания контактов: станут доступны без права править контакт (право примечаний теперь от правки сделок)'],
  );
  assert.deepEqual(
    oldToRights(member({ permissions_json: '{"company":{"edit":false}}' })).diffs.filter(d =>
      d.startsWith('примечания'),
    ),
    ['примечания компаний: станут доступны без права править компанию (право примечаний теперь от правки сделок)'],
  );
  assert.deepEqual(oldToRights(member({ permissions_json: '{"deal":{"edit":false}}' })).diffs, [
    'примечания и файлы контактов: станут недоступны без права править сделки',
    'примечания и файлы компаний: станут недоступны без права править сделки',
  ]);
  // все три одинаковы — различий нет
  assert.deepEqual(oldToRights(member()).diffs, []);
  assert.deepEqual(
    oldToRights(
      member({ permissions_json: '{"deal":{"edit":false},"contact":{"edit":false},"company":{"edit":false}}' }),
    ).diffs,
    [],
  );
});

// следующий выпуск удалит прежние столбцы прав; откат на этот выпуск должен запускаться на такой базе.
// Сервер поднимается в отдельном процессе: в этом файле server/index.js уже открыт на другой базе
const serverRun = (file, body) =>
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { app } = await import(${JSON.stringify(new URL('../server/index.js', import.meta.url).href)});
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = 'http://127.0.0.1:' + server.address().port + '/api';
const post = async (path, body, cookie = '') => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
  return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '', body: await r.json() };
};
const get = async (path, cookie) => { const r = await fetch(base + path, { headers: { Cookie: cookie } }); return { status: r.status, body: await r.json() }; };
const out = {};
${body}
console.log(JSON.stringify(out));
process.exit(0);`,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_PATH: file, UPLOAD_DIR: join(file, '..', 'uploads'), NODE_ENV: 'test' },
    },
  );
const lastLine = text => text.trim().split('\n').at(-1);
const LEGACY_COLUMNS = ['role', 'deal_access', 'task_access', 'contact_access', 'company_access', 'permissions_json'];
const userColumns = db =>
  db
    .prepare('PRAGMA table_info(users)')
    .all()
    .map(c => c.name);

test('запуск без прежних столбцов', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roles-no-legacy-'));
  const file = join(dir, 'crm.db');
  try {
    // база текущего выпуска: администратор и менеджер
    serverRun(
      file,
      `out.setup = (await post('/setup', { name: 'A', email: 'a@example.test', password: 'passphrase-for-tests' })).status;
const manager = (await import('better-sqlite3')).default;
const db = new manager(process.env.DATABASE_PATH);
const roleId = db.prepare("SELECT id FROM roles WHERE builtin='manager'").get().id;
db.close();
const admin = await post('/login', { email: 'a@example.test', password: 'passphrase-for-tests' });
out.user = (await post('/users', { name: 'M', email: 'm@example.test', password: 'member-password', role_id: roleId }, admin.cookie)).status;`,
    );
    // прежних столбцов у users нет с первого запуска
    const { default: Database } = await import('better-sqlite3');
    const raw = new Database(file);
    assert.deepEqual(
      userColumns(raw).filter(c => LEGACY_COLUMNS.includes(c)),
      [],
    );
    raw.close();
    // откат на этот выпуск: база открывается, столбцы не возвращаются, вход и /api/me работают
    const reopened = createDb(file);
    assert.deepEqual(
      userColumns(reopened).filter(c => LEGACY_COLUMNS.includes(c)),
      [],
      'запуск не возвращает прежние столбцы',
    );
    reopened.close();
    const out = JSON.parse(
      lastLine(
        serverRun(
          file,
          `for (const [key, email, password] of [['admin', 'a@example.test', 'passphrase-for-tests'], ['manager', 'm@example.test', 'member-password']]) {
  const login = await post('/login', { email, password });
  const me = await get('/me', login.cookie);
  out[key] = { login: login.status, me: me.status, kind: me.body.role_kind };
}
const created = await post('/users', { name: 'N', email: 'n@example.test', password: 'member-password', role_id: 1 }, (await post('/login', { email: 'a@example.test', password: 'passphrase-for-tests' })).cookie);
out.created = created.status;`,
        ),
      ),
    );
    assert.deepEqual(out, {
      admin: { login: 200, me: 200, kind: 'owner' },
      manager: { login: 200, me: 200, kind: 'staff' },
      created: 201,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// прежние столбцы прав удаляются после переноса
const legacyLeft = db => userColumns(db).filter(c => LEGACY_COLUMNS.includes(c));
const tmpFile = () => {
  const dir = mkdtempSync(join(tmpdir(), 'roles-drop-'));
  return { dir, file: join(dir, 'crm.db') };
};

test('старые столбцы удалены после переноса, повторный запуск ничего не меняет', () => {
  const { dir, file } = tmpFile();
  try {
    // база до удаления прежних столбцов: сотрудники заведены через API (с ролями), отметка переноса стоит, прежние столбцы на месте
    const seeded = serverRun(
      file,
      `await post('/setup', { name: 'A', email: 'a@example.test', password: 'passphrase-for-tests' });
const Database = (await import('better-sqlite3')).default;
const raw = new Database(process.env.DATABASE_PATH);
const roleId = raw.prepare("SELECT id FROM roles WHERE builtin='manager'").get().id;
raw.close();
const admin = await post('/login', { email: 'a@example.test', password: 'passphrase-for-tests' });
out.user = (await post('/users', { name: 'M', email: 'm@example.test', password: 'member-password', role_id: roleId }, admin.cookie)).status;`,
    );
    assert.equal(JSON.parse(lastLine(seeded)).user, 201);
    const raw = createDb(file);
    addLegacyColumns(raw);
    raw.prepare("UPDATE users SET role='admin' WHERE email='a@example.test'").run();
    assert.deepEqual(legacyLeft(raw), LEGACY_COLUMNS);
    assert.ok(raw.prepare("SELECT 1 FROM app_settings WHERE key='roles_migrated'").get());
    assert.equal(raw.prepare('SELECT COUNT(*) FROM users WHERE role_id IS NULL').pluck().get(), 0);
    assert.equal(raw.prepare('SELECT COUNT(*) FROM users').pluck().get(), 2);
    raw.close();
    // запуск: столбцы удалены
    const db = createDb(file);
    assert.deepEqual(legacyLeft(db), []);
    const state = d => ({
      columns: userColumns(d),
      users: d.prepare('SELECT id,email,role_id FROM users ORDER BY id').all(),
    });
    const before = state(db);
    db.close();
    // повторный запуск — то же состояние
    const again = createDb(file);
    assert.deepEqual(state(again), before);
    again.close();
    const out = JSON.parse(
      lastLine(
        serverRun(
          file,
          `for (const [key, email, password] of [['admin', 'a@example.test', 'passphrase-for-tests'], ['manager', 'm@example.test', 'member-password']]) {
  const login = await post('/login', { email, password });
  out[key] = { login: login.status, kind: (await get('/me', login.cookie)).body.role_kind };
}`,
        ),
      ),
    );
    assert.deepEqual(out, { admin: { login: 200, kind: 'owner' }, manager: { login: 200, kind: 'staff' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('удаление столбцов не прошло — запуск идёт дальше, столбцы на месте, причина в журнале', t => {
  const { dir, file } = tmpFile();
  try {
    const old = createDb(file);
    addLegacyColumns(old);
    // чужой индекс на прежнем столбце: SQLite не удаляет столбец с индексом
    old.exec('CREATE INDEX idx_users_deal_access ON users(deal_access)');
    old.close();
    const warn = t.mock.method(console, 'warn', () => {});
    const db = createDb(file);
    assert.deepEqual(legacyLeft(db), LEGACY_COLUMNS, 'транзакция откатилась целиком');
    assert.ok(db.prepare("SELECT 1 FROM roles WHERE builtin='owner'").get(), 'запуск дошёл до конца');
    const messages = warn.mock.calls.map(c => c.arguments.join(' '));
    assert.ok(
      messages.some(m => m.startsWith('Прежние столбцы прав не удалены: ') && m.includes('deal_access')),
      JSON.stringify(messages),
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('база до ролей: перенос, затем удаление; роли как у переноса этапа 1', () => {
  const { dir, file } = tmpFile();
  try {
    const old = createDb(file);
    addLegacyColumns(old);
    const admin = addUser(old, 'a@x', 'admin', 'all', 'all');
    const full = addUser(old, 'f@x', 'member', 'all', 'all');
    const own = addUser(old, 'o@x', 'member', 'own', 'own', '{"deal":{"delete":false}}');
    old.prepare('UPDATE users SET role_id=NULL').run();
    unmigrated(old);
    old.close();
    const db = createDb(file);
    const role = id => db.prepare('SELECT r.* FROM roles r JOIN users u ON u.role_id=r.id WHERE u.id=?').get(id);
    assert.equal(role(admin).kind, 'owner');
    assert.deepEqual(JSON.parse(role(admin).rights_json), [...ALL_RIGHTS]);
    assert.equal(role(full).kind, 'staff');
    assert.equal(role(full).deal_scope, 'all');
    assert.deepEqual(JSON.parse(role(full).rights_json), FULL);
    assert.equal(role(own).deal_scope, 'own');
    assert.deepEqual(
      JSON.parse(role(own).rights_json),
      oldToRights({
        ...member({ deal_access: 'own', task_access: 'own' }),
        permissions_json: '{"deal":{"delete":false}}',
      }).rights,
    );
    assert.ok(db.prepare("SELECT 1 FROM app_settings WHERE key='roles_migrated'").get());
    assert.deepEqual(legacyLeft(db), []);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('сотрудник без роли — столбцы не удаляются, запуск пишет причину', t => {
  const { dir, file } = tmpFile();
  try {
    const old = createDb(file);
    addLegacyColumns(old);
    addUser(old, 'bare@x', 'admin', 'all', 'all');
    // отметка переноса стоит: сотрудник без роли так и остаётся без роли
    old.prepare('UPDATE users SET role_id=NULL').run();
    old.close();
    const warn = t.mock.method(console, 'warn', () => {});
    const db = createDb(file);
    assert.deepEqual(legacyLeft(db), LEGACY_COLUMNS);
    assert.equal(db.prepare('SELECT role_id FROM users').get().role_id, null);
    assert.ok(
      warn.mock.calls.some(
        c => c.arguments.join(' ') === 'Прежние столбцы прав не удалены: у сотрудников нет роли (1)',
      ),
      JSON.stringify(warn.mock.calls.map(c => c.arguments)),
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('без прежних столбцов сотрудник не получает роль по пустым полям', () => {
  const db = mem();
  assert.deepEqual(legacyLeft(db), []);
  const id = db.prepare("INSERT INTO users (name,email,password_hash) VALUES ('Н','n@x','x')").run().lastInsertRowid;
  assert.throws(() => migrateUsers(db, [id]), /Прежних столбцов прав нет/);
  assert.equal(db.prepare('SELECT role_id FROM users WHERE id=?').get(id).role_id, null);
  // строка без прежнего role — ошибка, а не «сотрудник с доступом ко всему»
  assert.throws(() => roleForOld(db, { deal_access: 'own' }), /прежнего поля role/);
  assert.throws(() => roleForOld(db, {}), /прежнего поля role/);
  // запуск без отметки на базе без прежних столбцов: сотрудник без роли так и остаётся без роли
  unmigrated(db);
  migrateRoles(db);
  assert.equal(db.prepare('SELECT role_id FROM users WHERE id=?').get(id).role_id, null);
  assert.deepEqual(legacyLeft(db), []);
});

test('сухой прогон на базе после удаления столбцов', () => {
  const { dir, file } = tmpFile();
  try {
    const db = createDb(file);
    db.prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('A','secret@mail.test','x',?)").run(
      db.prepare("SELECT id FROM roles WHERE builtin='owner'").get().id,
    );
    db.close();
    const out = execFileSync('node', ['scripts/roles-dry-run.mjs', file], { encoding: 'utf8' });
    assert.match(out, /#1 .*Администратор/);
    assert.match(out, /прежних столбцов прав нет/);
    assert.ok(!out.includes('undefined'));
    assert.ok(!out.includes('secret@mail.test'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
