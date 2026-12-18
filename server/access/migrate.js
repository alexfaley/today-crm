// Роли в базе и перенос старых прав (users.role, *_access, permissions_json) в роли.
// Единственное место, где сервер читает старые столбцы: перенос ещё не перенесённых сотрудников при запуске.
// После переноса запуск их удаляет (dropLegacyColumns). roleForOld считает роль по старым полям,
// переданным явно, — для сценариев и тестов, которые заводят сотрудника «как раньше»
import { ALL_RIGHTS, isRight } from './catalog.js';
import { parseJsonObject } from '../../src/json.js';

const OWNER_NAME = 'Администратор';
const STAFF_NAME = 'Сотрудник';

// Заготовки ролей
export const TEMPLATES = [
  { builtin: 'owner', name: OWNER_NAME, kind: 'owner', dealScope: 'all', pipelineScope: 'all', rights: ALL_RIGHTS },
  {
    builtin: 'lead',
    name: 'Руководитель отдела',
    kind: 'staff',
    dealScope: 'group',
    pipelineScope: 'all',
    rights: [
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
    ],
  },
  {
    builtin: 'manager',
    name: 'Менеджер',
    kind: 'staff',
    dealScope: 'own',
    pipelineScope: 'all',
    rights: [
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
    ],
  },
  { builtin: 'guest', name: 'Гость', kind: 'guest', dealScope: 'all', pipelineScope: 'assigned', rights: [] },
];

// Коды в каталоге обязательны: ошибка в таблице переноса останавливает запуск
function checked(codes) {
  for (const code of codes) if (!isRight(code)) throw new Error(`Перенос прав: кода «${code}» нет в каталоге`);
  return ALL_RIGHTS.filter(code => codes.includes(code)); // порядок каталога
}

// Старые права сотрудника → новые права роли. Чистая функция, базы не читает.
export function oldToRights(user) {
  if (user.role === 'admin') return { rights: [...ALL_RIGHTS], dealScope: 'all', diffs: [] };
  const permissions = parseJsonObject(user.permissions_json);
  const allowed = (entity, action) => permissions?.[entity]?.[action] !== false;
  const diffs = [];
  const differing = [];
  const codes = [];
  const put = (code, on) => on && codes.push(code);
  for (const action of ['create', 'edit', 'delete', 'export']) {
    put(`deals.${action}`, allowed('deal', action));
    if (action !== 'export') put(`tasks.${action}`, allowed('task', action));
    const contact = allowed('contact', action);
    const company = allowed('company', action);
    put(`contacts.${action}`, contact && company);
    if (contact !== company) differing.push(action);
  }
  put('deals.import', allowed('deal', 'create'));
  put('contacts.import', allowed('contact', 'create') && allowed('company', 'create'));
  put('notes.create', allowed('deal', 'edit'));
  put('files.upload', allowed('deal', 'edit'));
  codes.push('see.contact_details', 'see.files', 'see.notes', 'section.inbox', 'section.files');
  codes.push('reports.day', 'reports.ceo', 'reports.rop', 'reports.control', 'reports.journal');
  put('section.base', user.contact_access === 'all' && user.company_access === 'all');
  put('reports.compare', user.deal_access !== 'own');
  if (differing.length)
    diffs.push(`контакты и компании: права различались (${differing.join(', ')}), станут по меньшему из двух`);
  // раньше примечание и файл контакта требовали правки контакта (компании — правки компании); теперь notes.create
  // и files.upload идут от правки сделок (файлу контакта по-прежнему нужна и правка контакта)
  const dealEdit = allowed('deal', 'edit');
  for (const [entity, many, one] of [
    ['contact', 'контактов', 'контакт'],
    ['company', 'компаний', 'компанию'],
  ]) {
    const edit = allowed(entity, 'edit');
    if (dealEdit && !edit)
      diffs.push(
        `примечания ${many}: станут доступны без права править ${one} (право примечаний теперь от правки сделок)`,
      );
    if (!dealEdit && edit) diffs.push(`примечания и файлы ${many}: станут недоступны без права править сделки`);
  }
  if (user.task_access === 'own' && user.deal_access === 'all')
    diffs.push(
      'задачи станут видны все: задачи коллег, в том числе без сделки и на чужих контактах и компаниях (раньше только свои)',
    );
  if (user.deal_access === 'own' && user.task_access === 'all')
    diffs.push('задачи станут уже: только свои и по своим сделкам');
  if (user.deal_access === 'own')
    diffs.push('задачи: видны задачи своих сделок, назначенные другим, и свои задачи на чужих сделках (без сделки)');
  if (user.contact_access === 'own' || user.company_access === 'own')
    diffs.push('контакты и компании: без раздела «База», видны свои и связанные с видимыми сделками');
  if (user.contact_access === 'own' || user.company_access === 'own')
    diffs.push(
      user.deal_access === 'own'
        ? 'задачи: видны задачи на чужих контактах и компаниях (назначенные мне и по видимым сделкам), без номера и имени контакта и компании'
        : 'задачи: видны все задачи на чужих контактах и компаниях, в том числе без сделки, без номера и имени контакта и компании',
    );
  return { rights: checked(codes), dealScope: user.deal_access === 'own' ? 'own' : 'all', diffs };
}

const has = (db, table, column) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some(c => c.name === column);

// старые столбцы прав со значениями по умолчанию прежних версий: сотрудник без запретов, доступ «все»
const LEGACY_COLUMNS = {
  role: "TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('admin','member'))",
  deal_access: "TEXT NOT NULL DEFAULT 'all' CHECK(deal_access IN ('all','own'))",
  task_access: "TEXT NOT NULL DEFAULT 'all' CHECK(task_access IN ('all','own'))",
  contact_access: "TEXT NOT NULL DEFAULT 'all' CHECK(contact_access IN ('all','own'))",
  company_access: "TEXT NOT NULL DEFAULT 'all' CHECK(company_access IN ('all','own'))",
  permissions_json: "TEXT NOT NULL DEFAULT '{}'",
};
// недостающие старые столбцы. Запуск добавляет их только базе до ролей (у неё всегда есть users.role, остальные
// появлялись позже) перед переносом; тесты и сухой прогон собирают такую базу сами
export function addLegacyColumns(db) {
  for (const [column, type] of Object.entries(LEGACY_COLUMNS))
    if (!has(db, 'users', column)) db.exec(`ALTER TABLE users ADD COLUMN ${column} ${type}`);
}

function ensureSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS roles (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK(kind IN ('owner','staff','guest')),
    builtin TEXT,
    rights_json TEXT NOT NULL DEFAULT '[]',
    deal_scope TEXT NOT NULL DEFAULT 'own' CHECK(deal_scope IN ('all','group','own')),
    pipeline_scope TEXT NOT NULL DEFAULT 'all' CHECK(pipeline_scope IN ('all','assigned')),
    updated_at INTEGER NOT NULL
  )`);
  if (!has(db, 'users', 'role_id'))
    db.exec('ALTER TABLE users ADD COLUMN role_id INTEGER REFERENCES roles(id) ON DELETE RESTRICT');
  if (!has(db, 'users', 'disabled_at')) db.exec('ALTER TABLE users ADD COLUMN disabled_at INTEGER');
  if (!has(db, 'users', 'access_until')) db.exec('ALTER TABLE users ADD COLUMN access_until INTEGER');
  // NULL — общий ключ интеграции
  if (!has(db, 'api_keys', 'user_id'))
    db.exec('ALTER TABLE api_keys ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE');
  // вид ключа: все прежние и общие — 'integration'; личные — 'mcp' и 'personal'
  if (!has(db, 'api_keys', 'kind'))
    db.exec(
      "ALTER TABLE api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'integration' CHECK(kind IN ('integration','mcp','personal'))",
    );
  // свои ключи сотрудника и вход по ключу владельца
  db.exec('CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id, revoked_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_deals_owner_live ON deals(owner_id, deleted_at)');
  // свои задачи в списках и счётчиках (taskListSql)
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_owner_live ON tasks(owner_id, deleted_at, completed_at)');
  // свои контакты и компании без «Базы» (entityIdsSql)
  db.exec('CREATE INDEX IF NOT EXISTS idx_contacts_owner_live ON contacts(owner_id, deleted_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_companies_owner_live ON companies(owner_id, deleted_at)');
  // назначенные воронки сотрудника (видимость «только назначенные»): хранятся у человека, роль одна на всех
  db.exec(`CREATE TABLE IF NOT EXISTS user_pipelines (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    pipeline_id INTEGER NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, pipeline_id)
  ) WITHOUT ROWID`);
  // журнал изменений ролей, сотрудников и приглашений гостей («Журнал действий», server/journal.js). Название записи
  // хранится на момент действия: удалённая роль остаётся в журнале под своим именем
  db.exec(accessActivitySql('access_activity'));
  // база до приглашений: проверка вида записи без 'invite' — таблица пересобирается со строками и номерами.
  // На неё ничто не ссылается, сама она ссылается на users — удаление старой таблицы ключи не нарушает
  const activity = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='access_activity'")
    .pluck()
    .get();
  if (!activity.includes("'invite'")) {
    db.exec(accessActivitySql('access_activity_new'));
    db.exec(
      'INSERT INTO access_activity_new SELECT id,target_type,target_id,target_name,user_id,event,created_at FROM access_activity',
    );
    db.exec('DROP TABLE access_activity');
    db.exec('ALTER TABLE access_activity_new RENAME TO access_activity');
  }
  // история роли или сотрудника (GET /api/access-history): строки одной записи, новые сверху
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_access_activity_target ON access_activity(target_type, target_id, created_at)',
  );
  // приглашения гостей: в базе только sha256 токена; время — unix-секунды; access_json — срок
  // как прислали ({ days }, { until }, { forever: true }), считается при принятии
  db.exec(`CREATE TABLE IF NOT EXISTS invites (
    id INTEGER PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    role_id INTEGER NOT NULL REFERENCES roles(id),
    pipeline_ids_json TEXT NOT NULL,
    access_json TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    accepted_at INTEGER,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    revoked_at INTEGER
  )`);
  // удаление роли проверяет её приглашения (server/routes/roles.js)
  db.exec('CREATE INDEX IF NOT EXISTS idx_invites_role ON invites(role_id)');
  // источник действия: NULL — интерфейс, 'mcp' или 'api' — личный ключ. После пересборки access_activity
  for (const table of ['activity', 'entity_activity', 'access_activity'])
    if (!has(db, table, 'via')) db.exec(`ALTER TABLE ${table} ADD COLUMN via TEXT`);
}

const accessActivitySql = table => `CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY,
    target_type TEXT NOT NULL CHECK(target_type IN ('role','user','invite')),
    target_id INTEGER NOT NULL,
    target_name TEXT NOT NULL DEFAULT '',
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    event TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`;

// время правки роли — миллисекунды, как пишет API ролей (server/routes/roles.js)
const now = () => Date.now();

// номер новой роли: больше всех нынешних и всех, что упомянуты в журнале прав. roles.id — INTEGER PRIMARY KEY без
// AUTOINCREMENT, и после удаления последней роли SQLite отдал бы её номер новой: та унаследовала бы историю удалённой
// (GET /api/access-history ищет строки по номеру). Звать в транзакции записи роли
export function nextRoleId(db) {
  return (
    db
      .prepare(
        "SELECT max(coalesce((SELECT max(id) FROM roles),0),coalesce((SELECT max(target_id) FROM access_activity WHERE target_type='role'),0))",
      )
      .pluck()
      .get() + 1
  );
}

function insertRole(db, { name, kind, builtin = null, rights, dealScope, pipelineScope = 'all' }) {
  return db
    .prepare(
      'INSERT INTO roles (id,name,kind,builtin,rights_json,deal_scope,pipeline_scope,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    )
    .run(nextRoleId(db), name, kind, builtin, JSON.stringify(checked(rights)), dealScope, pipelineScope, now())
    .lastInsertRowid;
}

// Роль сотрудника с такими правами и охватом сделок: берём существующую «Сотрудник…» или заводим следующую
export function roleForRights(db, rights, dealScope) {
  const sorted = [...rights].sort();
  const rows = db
    .prepare("SELECT id,name,rights_json,deal_scope,pipeline_scope FROM roles WHERE kind='staff' AND builtin IS NULL")
    .all();
  const found = rows.find(
    r =>
      r.deal_scope === dealScope &&
      r.pipeline_scope === 'all' &&
      JSON.stringify([...JSON.parse(r.rights_json)].sort()) === JSON.stringify(sorted),
  );
  if (found) return found.id;
  const names = new Set(
    db
      .prepare('SELECT name FROM roles')
      .all()
      .map(r => r.name),
  );
  let name = STAFF_NAME;
  for (let n = 2; names.has(name); n++) name = `${STAFF_NAME} ${n}`;
  return insertRole(db, { name, kind: 'staff', rights, dealScope });
}

const OLD_DEFAULTS = {
  deal_access: 'all',
  task_access: 'all',
  contact_access: 'all',
  company_access: 'all',
  permissions_json: '{}',
};
// Роль по старым полям сотрудника (role, *_access, permissions_json): тот же перенос, что при запуске.
// Сервер такие поля больше не принимает; нужна сценариям и тестам, которые заводят сотрудника «как раньше»
// (не заданные *_access и permissions_json — как прежние значения по умолчанию: доступ «все», без запретов).
// Без role — ошибка: строка из базы без прежних столбцов не должна стать «сотрудником с доступом ко всему»
export function roleForOld(db, user) {
  if (user.role !== 'admin' && user.role !== 'member')
    throw new Error('Перенос прав: у сотрудника нет прежнего поля role (admin или member)');
  if (user.role === 'admin') return ownerRoleId(db);
  const { rights, dealScope } = oldToRights({ ...OLD_DEFAULTS, ...user });
  return roleForRights(db, rights, dealScope);
}

export function ownerRoleId(db) {
  return db.prepare("SELECT id FROM roles WHERE kind='owner'").get().id;
}

// отметка в app_settings: сотрудники перенесены. Ставится в той же транзакции, что и перенос
export const ROLES_MIGRATED = 'roles_migrated';
// «Журнал действий» менеджеру по умолчанию: готовой роли «Менеджер» уже заведённой базы право
// добавляется один раз, по отметке. Снял администратор потом — запуск его не возвращает
export const MANAGER_JOURNAL = 'manager_journal_granted';

// роль по старым полям — только перечисленным сотрудникам без роли (сценарии, которые заводят людей «как раньше»).
// Базе без прежних столбцов роль задаётся role_id при заведении
export function migrateUsers(db, ids) {
  if (!has(db, 'users', 'role')) throw new Error('Прежних столбцов прав нет: роль сотруднику задаётся role_id');
  const get = db.prepare('SELECT * FROM users WHERE id=? AND role_id IS NULL');
  const set = db.prepare('UPDATE users SET role_id=? WHERE id=?');
  db.transaction(() => {
    for (const id of ids) {
      const user = get.get(id);
      if (user) set.run(roleForOld(db, user), user.id);
    }
  })();
}

// При каждом запуске: таблицы и заготовки (если их нет). Сотрудники переносятся один раз — пока нет отметки;
// после отметки старые столбцы не читаются, запуск их удаляет (dropLegacyColumns).
// После переноса сотрудник без роли так и остаётся без роли (и без входа): загрузчик или сценарий, забывший
// role_id, не получит широкий доступ по старым столбцам при следующем перезапуске. Базе без users.role (новой
// или после удаления столбцов) столбцы не добавляются: сотрудник без роли и тут остаётся без роли
export function migrateRoles(db) {
  db.transaction(() => {
    ensureSchema(db);
    for (const t of TEMPLATES) {
      if (!db.prepare('SELECT 1 FROM roles WHERE builtin=?').get(t.builtin)) insertRole(db, t);
    }
    if (!db.prepare('SELECT 1 FROM app_settings WHERE key=?').get(MANAGER_JOURNAL)) {
      const manager = db.prepare("SELECT id,rights_json FROM roles WHERE builtin='manager'").get();
      const rights = manager ? JSON.parse(manager.rights_json) : [];
      if (manager && !rights.includes('reports.journal'))
        db.prepare('UPDATE roles SET rights_json=?,updated_at=? WHERE id=?').run(
          JSON.stringify(checked([...rights, 'reports.journal'])),
          now(),
          manager.id,
        );
      db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run(MANAGER_JOURNAL, new Date().toISOString());
    }
    if (db.prepare('SELECT 1 FROM app_settings WHERE key=?').get(ROLES_MIGRATED)) return;
    if (has(db, 'users', 'role')) {
      addLegacyColumns(db);
      const set = db.prepare('UPDATE users SET role_id=? WHERE id=?');
      for (const user of db.prepare('SELECT * FROM users WHERE role_id IS NULL ORDER BY id').all())
        set.run(roleForOld(db, user), user.id);
    }
    db.prepare('INSERT INTO app_settings (key,value) VALUES (?,?)').run(ROLES_MIGRATED, new Date().toISOString());
  })();
}

// Этап 4: прежние столбцы прав удаляются после переноса — только при отметке и когда роль есть у всех
// сотрудников: сотрудник без роли — недоделанный перенос или загрузка, его прежние права ещё могут понадобиться.
// Возвращает имена удалённых столбцов; повторный вызов — []. Уборка необязательная: если удаление не прошло (чужой
// индекс, триггер или представление на прежнем столбце, занятая база), транзакция откатывается, запуск пишет причину
// и идёт дальше — CRM не должна не стартовать из-за неё
export function dropLegacyColumns(db) {
  const present = Object.keys(LEGACY_COLUMNS).filter(column => has(db, 'users', column));
  if (!present.length) return [];
  if (!db.prepare('SELECT 1 FROM app_settings WHERE key=?').get(ROLES_MIGRATED)) return [];
  const bare = db.prepare('SELECT COUNT(*) FROM users WHERE role_id IS NULL').pluck().get();
  if (bare) {
    console.warn(`Прежние столбцы прав не удалены: у сотрудников нет роли (${bare})`);
    return [];
  }
  try {
    db.transaction(() => {
      for (const column of present) db.exec(`ALTER TABLE users DROP COLUMN ${column}`);
    })();
  } catch (error) {
    console.warn(`Прежние столбцы прав не удалены: ${error.message}`);
    return [];
  }
  return present;
}
