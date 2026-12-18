// Права в браузере: can() и список назначаемых сотрудников.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { can, assignable } from '../src/access.js';

test('can: код есть в rights — да, нет или нет rights — нет', () => {
  assert.equal(can({ rights: ['deals.view'] }, 'deals.view'), true);
  assert.equal(can({ rights: ['deals.view'] }, 'deals.edit'), false);
  assert.equal(can({}, 'deals.view'), false);
  assert.equal(can(null, 'deals.view'), false);
});

test('assignable: отключённые не предлагаются, текущий ответственный остаётся', () => {
  const users = [{ id: 1 }, { id: 2, disabled_at: 5 }, { id: 3, disabled_at: 6 }];
  assert.deepEqual(
    assignable(users).map(u => u.id),
    [1],
  );
  assert.deepEqual(
    assignable(users, 2).map(u => u.id),
    [1, 2],
  );
  assert.deepEqual(assignable(undefined), []);
});

test('assignableRole: браузер предлагает те же роли, что сервер разрешает назначить (роли без несовместимых прав)', async () => {
  const { assignableRole } = await import('../src/access.js');
  const { roleAssignable } = await import('../server/access/policy.js');
  const roles = [];
  for (const kind of ['owner', 'staff', 'guest'])
    for (const deal_scope of ['all', 'group', 'own'])
      for (const pipeline_scope of ['all', 'assigned'])
        for (const rights of [[], ['deals.create', 'settings.users']])
          roles.push({ kind, deal_scope, pipeline_scope, rights_json: JSON.stringify(rights), rights });
  for (const role of roles) assert.equal(assignableRole(role), roleAssignable(role), JSON.stringify(role));
  assert.equal(assignableRole({ kind: 'staff', deal_scope: 'group', pipeline_scope: 'assigned' }), true);
  assert.equal(assignableRole({ kind: 'guest', deal_scope: 'all', pipeline_scope: 'assigned' }), false);
  assert.equal(assignableRole(null), false);
  // несовместимое сочетание сервер не назначает; сохранить такую роль через API нельзя
  assert.equal(
    roleAssignable({
      kind: 'staff',
      deal_scope: 'all',
      pipeline_scope: 'assigned',
      rights_json: '["settings.pipelines"]',
    }),
    false,
  );
});

test('roleMoveAllowed: браузер переводит сотрудников удаляемой роли туда же, куда сервер (roleChangeError)', async () => {
  const { roleMoveAllowed } = await import('../src/access.js');
  const { roleChangeError } = await import('../server/access/policy.js');
  const roles = [];
  for (const kind of ['owner', 'staff', 'guest'])
    for (const deal_scope of ['all', 'own'])
      for (const pipeline_scope of ['all', 'assigned'])
        for (const rights of [[], ['deals.create']])
          roles.push({ kind, deal_scope, pipeline_scope, rights_json: JSON.stringify(rights), rights });
  for (const from of roles)
    for (const to of [...roles, null])
      assert.equal(
        roleMoveAllowed(from, to),
        roleChangeError(from, to) === null,
        `${JSON.stringify(from)} → ${JSON.stringify(to)}`,
      );
  const staff = { kind: 'staff', deal_scope: 'all', pipeline_scope: 'all', rights: [] };
  const guest = { kind: 'guest', deal_scope: 'all', pipeline_scope: 'assigned', rights: [] };
  assert.equal(roleMoveAllowed(guest, guest), true);
  assert.equal(roleMoveAllowed(guest, staff), false);
  assert.equal(roleMoveAllowed(staff, guest), false);
  assert.equal(roleMoveAllowed(staff, staff), true);
});

test('scopeConflict: настройка воронок — только при всех воронках, ключи и обслуживание — при всей видимости', async () => {
  const { scopeConflict } = await import('../server/access/policy.js');
  const TEXT = 'Это право требует видимости всех сделок и воронок';
  assert.equal(scopeConflict(['settings.pipelines'], 'all', 'assigned'), TEXT);
  assert.equal(scopeConflict(['settings.pipelines'], 'group', 'all'), null);
  for (const code of ['settings.integrations', 'settings.maintenance']) {
    assert.equal(scopeConflict([code], 'group', 'all'), TEXT, code);
    assert.equal(scopeConflict([code], 'own', 'all'), TEXT, code);
    assert.equal(scopeConflict([code], 'all', 'assigned'), TEXT, code);
    assert.equal(scopeConflict([code], 'all', 'all'), null, code);
  }
  assert.equal(scopeConflict(['deals.create'], 'own', 'assigned'), null);
});

test('ownerChoices: свои — только я; отдел — включённые сотрудники отдела; все — включённые и нынешний', async () => {
  const { ownerChoices, ownerPool } = await import('../src/access.js');
  const users = [
    { id: 1, group_id: 7 },
    { id: 2, group_id: 7 },
    { id: 3, group_id: 7, disabled_at: 5 },
    { id: 4, group_id: 8 },
    { id: 5, group_id: null },
  ];
  const ids = list => list.map(u => u.id);
  const me = (deal_scope, group_id = 7) => ({ id: 1, group_id, deal_scope });
  assert.deepEqual(ids(ownerChoices(me('own'), users)), [1]);
  assert.deepEqual(ids(ownerChoices(me('own'), users, 4)), [1]);
  assert.deepEqual(ids(ownerChoices(me('group'), users)), [1, 2]);
  assert.deepEqual(
    ids(ownerChoices(me('group'), users, 3)),
    [1, 2, 3],
    'нынешний отключённый сотрудник отдела остаётся',
  );
  assert.deepEqual(
    ids(ownerChoices({ id: 5, group_id: null, deal_scope: 'group' }, users)),
    [5],
    'без отдела — только я',
  );
  assert.deepEqual(ids(ownerChoices(me('all'), users)), [1, 2, 4, 5]);
  assert.deepEqual(ids(ownerChoices(me('all'), users, 3)), [1, 2, 3, 4, 5]);
  assert.deepEqual(ownerChoices(null, users), []);
  // список для окон, которые сами отбирают включённых (assignable): отключённые сотрудники отдела в нём есть
  assert.deepEqual(ids(ownerPool(me('group'), users)), [1, 2, 3]);
  assert.deepEqual(ids(ownerPool(me('own'), users)), [1]);
  assert.deepEqual(ids(ownerPool(me('all'), users)), [1, 2, 3, 4, 5]);
});

// гость ответственным не бывает нигде: браузер не предлагает его ни в каком выборе
// ответственного, сервер его не принимает — те же люди с обеих сторон
test('ownerChoices и assignable: гость не предлагается никогда — как mayAssignOwner сервера', async () => {
  const { createDb } = await import('../server/db.js');
  const { ALL_RIGHTS } = await import('../server/access/catalog.js');
  const { accessFor, mayAssignOwner, mayOwnEntity, usePolicyDb } = await import('../server/access/policy.js');
  const { ownerChoices, assignable } = await import('../src/access.js');
  const db = createDb(':memory:');
  usePolicyDb(db);
  try {
    const addRole = (kind, rights, deal_scope, pipeline_scope = 'all') =>
      Number(
        db
          .prepare(
            'INSERT INTO roles (name,kind,rights_json,deal_scope,pipeline_scope,updated_at) VALUES (?,?,?,?,?,1)',
          )
          .run(`Роль ${kind} ${deal_scope}`, kind, JSON.stringify(rights), deal_scope, pipeline_scope).lastInsertRowid,
      );
    const group = Number(db.prepare("INSERT INTO user_groups (name) VALUES ('Отдел')").run().lastInsertRowid);
    let mail = 0;
    const addUser = (roleId, groupId = null) =>
      Number(
        db
          .prepare('INSERT INTO users (name,email,password_hash,group_id,role_id) VALUES (?,?,?,?,?)')
          .run(`Человек ${mail}`, `owner-mirror-${mail++}@example.test`, 'x', groupId, roleId).lastInsertRowid,
      );
    const all = addRole('staff', ALL_RIGHTS, 'all'),
      team = addRole('staff', ['deals.create', 'deals.edit'], 'group'),
      guestRole = addRole('guest', ['see.notes'], 'all', 'assigned');
    const boss = addUser(all, group),
      lead = addUser(team, group),
      mate = addUser(team, group),
      guest = addUser(guestRole, group),
      outsider = addUser(team, null);
    // строки /api/users для сотрудника: role_kind у каждой
    const rows = db
      .prepare(
        'SELECT u.id,u.name,u.group_id,r.kind role_kind,u.disabled_at FROM users u LEFT JOIN roles r ON r.id=u.role_id ORDER BY u.id',
      )
      .all();
    const sides = userId => {
      const row = db
        .prepare(
          'SELECT u.id,u.group_id,u.role_id,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=?',
        )
        .get(userId);
      const access = accessFor(row);
      return {
        req: { access },
        auth: { id: userId, group_id: row.group_id, role_kind: access.kind, deal_scope: access.dealScope },
      };
    };
    const ids = list => list.map(u => u.id).sort((a, b) => a - b);
    for (const who of [boss, lead]) {
      const { req, auth } = sides(who);
      const server = rows.filter(u => mayAssignOwner(req, u.id)).map(u => u.id);
      assert.deepEqual(ids(ownerChoices(auth, rows)), server, `ответственный сделки, сотрудник ${who}`);
      // нынешний ответственный-гость (правка базы) в выборе не остаётся — сервер его не примет и как прежнего
      assert.ok(!ids(ownerChoices(auth, rows, guest)).includes(guest), `гость как нынешний, сотрудник ${who}`);
    }
    const { req } = sides(boss);
    assert.deepEqual(
      ids(assignable(rows)),
      rows.filter(u => mayOwnEntity(req, u.id)).map(u => u.id),
      'ответственный контакта с «Базой»',
    );
    assert.deepEqual(ids(assignable(rows)), [boss, lead, mate, outsider]);
    assert.equal(mayAssignOwner(req, guest), false);
    assert.equal(mayOwnEntity(req, guest), false);
  } finally {
    usePolicyDb(null);
    db.close();
  }
});

// Сотрудники в браузере: данные /api/me. OWNER — роль администратора; MEMBER — роль «Сотрудник» из переноса
// (прежний сотрудник с доступом «все»: права на данные, see.*, section.*, все reports.*, без settings.* и api.*)
const auth = (rights, extra = {}) => ({ id: 1, rights, role_kind: 'staff', deal_scope: 'all', ...extra });
const migrated = async old => {
  const { oldToRights } = await import('../server/access/migrate.js');
  const { rights, dealScope } = oldToRights({
    role: 'member',
    deal_access: 'all',
    task_access: 'all',
    contact_access: 'all',
    company_access: 'all',
    permissions_json: '{}',
    ...old,
  });
  return auth(rights, { deal_scope: dealScope });
};
const ownerAuth = async () => {
  const { ALL_RIGHTS } = await import('../server/access/catalog.js');
  return auth([...ALL_RIGHTS], { role_kind: 'owner' });
};
const CONTROL_ONLY = auth(['reports.control']);
const keys = list => list.map(([key]) => key);

// прежние условия (прежние права): с ними сверяются новые помощники на данных переноса
const OLD_SECTIONS = admin => [
  'general',
  'users',
  'pipelines',
  'fields',
  ...(admin ? ['loss-reasons', 'integrations'] : []),
  'trash',
  ...(admin ? ['notifications', 'maintenance', 'updates'] : []),
  'donate',
];
const OLD_TABS = dealAccess => [
  'day',
  'ceo',
  'rop',
  ...(dealAccess !== 'own' ? ['compare'] : []),
  'control',
  'journal',
];

test('разделы настроек: администратору — прежний список и «Роли»; сотруднику — прежний список', async () => {
  const { settingsSections } = await import('../src/settings-sections.js');
  const OWNER = await ownerAuth();
  const MEMBER = await migrated({});
  const withRoles = OLD_SECTIONS(true);
  withRoles.splice(withRoles.indexOf('users') + 1, 0, 'roles');
  withRoles.splice(withRoles.indexOf('general') + 1, 0, 'keys'); // администратору — с правами api.*
  withRoles.splice(withRoles.indexOf('integrations'), 0, 'message-templates', 'auto-replies');
  withRoles.splice(withRoles.indexOf('integrations') + 1, 0, 'migration'); // «Переезд из ОМА» — только владельцу
  assert.deepEqual(keys(settingsSections(OWNER)), withRoles);
  assert.deepEqual(keys(settingsSections(MEMBER)), OLD_SECTIONS(false));
  // любой прежний сотрудник — тот же список, что раньше
  for (const deal_access of ['all', 'own'])
    for (const permissions_json of ['{}', '{"deal":{"create":false,"edit":false,"delete":false}}'])
      assert.deepEqual(keys(settingsSections(await migrated({ deal_access, permissions_json }))), OLD_SECTIONS(false));
  // разделы по своим правам
  assert.deepEqual(keys(settingsSections(auth(['settings.maintenance']))), [
    'general',
    'users',
    'pipelines',
    'fields',
    'trash',
    'notifications',
    'maintenance',
    'updates',
    'donate',
  ]);
  assert.deepEqual(keys(settingsSections(auth(['settings.pipelines']))), [
    'general',
    'users',
    'pipelines',
    'fields',
    'loss-reasons',
    'trash',
    'donate',
  ]);
  assert.deepEqual(keys(settingsSections(auth(['settings.integrations', 'settings.roles']))), [
    'general',
    'users',
    'roles',
    'pipelines',
    'fields',
    'message-templates',
    'auto-replies',
    'integrations',
    'trash',
    'donate',
  ]);
  assert.deepEqual(keys(settingsSections(null)), OLD_SECTIONS(false));
});

test('раздел ключей — при api.mcp или api.personal', async () => {
  const { settingsSections } = await import('../src/settings-sections.js');
  const has = list => keys(settingsSections(auth(list))).includes('keys');
  assert.equal(has([]), false);
  assert.equal(has(['api.mcp']), true);
  assert.equal(has(['api.personal']), true);
  const sections = keys(settingsSections(auth(['api.mcp'])));
  assert.equal(sections[sections.indexOf('general') + 1], 'keys');
  assert.equal(keys(settingsSections(null)).includes('keys'), false);
});

test('вкладки отчётов по правам', async () => {
  const { reportTabs, reportsInMenu } = await import('../src/report-tabs.js');
  const OWNER = await ownerAuth();
  assert.deepEqual(keys(reportTabs(CONTROL_ONLY)), ['control']);
  assert.deepEqual(keys(reportTabs(await migrated({}))), OLD_TABS('all'));
  assert.deepEqual(keys(reportTabs(OWNER)), OLD_TABS('all'));
  // прежний сотрудник со «своими» сделками — без «Сравнения», как раньше
  assert.deepEqual(keys(reportTabs(await migrated({ deal_access: 'own' }))), OLD_TABS('own'));
  // журнал — только с правом видеть примечания и историю (маршрут: reports.journal и see.notes)
  assert.deepEqual(keys(reportTabs(auth(['reports.journal']))), []);
  assert.deepEqual(keys(reportTabs(auth(['reports.journal', 'see.notes']))), ['journal']);
  assert.deepEqual(keys(reportTabs(null)), []);
  // пункт «Отчёты» в меню — только по правам: есть хоть одна вкладка
  assert.equal(reportsInMenu(OWNER), true);
  assert.equal(reportsInMenu(await migrated({})), true);
  assert.equal(reportsInMenu(CONTROL_ONLY), true);
  assert.equal(reportsInMenu({ ...CONTROL_ONLY, deal_scope: 'own' }), true);
  assert.equal(reportsInMenu(auth(['see.notes'])), false);
  assert.equal(reportsInMenu(null), false);
});

test('пункт «Отчёты»: роль со «своими» сделками видит его по правам', async () => {
  const { reportTabs, reportsInMenu } = await import('../src/report-tabs.js');
  const { TEMPLATES } = await import('../server/access/migrate.js');
  // заготовка «Менеджер»: свои сделки, из отчётов «Мой день» и «Журнал действий» — пункт есть, две вкладки
  const preset = TEMPLATES.find(r => r.builtin === 'manager');
  const MANAGER = auth([...preset.rights], { deal_scope: preset.dealScope });
  assert.equal(MANAGER.deal_scope, 'own');
  assert.equal(reportsInMenu(MANAGER), true);
  assert.deepEqual(keys(reportTabs(MANAGER)), ['day', 'journal']);
  // ИСКЛЮЧЕНИЕ из паритета: прежний сотрудник с доступом «свои» до ролей пункта
  // «Отчёты» не видел; теперь видит — у него после переноса есть права отчётов, цифры сервер сужает до своих данных
  const OWN_MEMBER = await migrated({ deal_access: 'own' });
  assert.equal(OWN_MEMBER.deal_scope, 'own');
  assert.equal(reportsInMenu(OWN_MEMBER), true);
});

test('effectiveReportTab: открытая вкладка — если доступна, иначе первая доступная, без вкладок — null', async () => {
  const { effectiveReportTab } = await import('../src/report-tabs.js');
  const MEMBER = await migrated({});
  assert.equal(effectiveReportTab(MEMBER, 'rop'), 'rop');
  assert.equal(effectiveReportTab(MEMBER, 'journal'), 'journal');
  // вкладка из сохранённых настроек, «Моих отчётов» или ссылки ?r=, на которую нет права, — запроса к ней нет
  assert.equal(effectiveReportTab(CONTROL_ONLY, 'ceo'), 'control');
  assert.equal(effectiveReportTab(await migrated({ deal_access: 'own' }), 'compare'), 'day');
  assert.equal(effectiveReportTab(MEMBER, 'nonsense'), 'day');
  assert.equal(effectiveReportTab(MEMBER, null), 'day');
  // без вкладок (открыл /reports по адресу) — null: экран ничего не запрашивает
  assert.equal(effectiveReportTab(auth(['see.notes']), 'ceo'), null);
  assert.equal(effectiveReportTab(null, 'ceo'), null);
});

test('seesTeam, mayRescheduleTask, canAny', async () => {
  const { seesTeam, mayRescheduleTask, canAny, isOwnerAuth } = await import('../src/access.js');
  const OWNER = await ownerAuth();
  const MEMBER = await migrated({});
  // видимость: администратор и роль «своего отдела»; прежний сотрудник с доступом «все» — нет, как раньше
  assert.equal(seesTeam(OWNER), true);
  assert.equal(seesTeam(auth([], { deal_scope: 'group' })), true);
  assert.equal(seesTeam(MEMBER), false);
  assert.equal(seesTeam(auth([], { deal_scope: 'own' })), false);
  assert.equal(seesTeam(null), false);
  assert.equal(isOwnerAuth(OWNER), true);
  assert.equal(isOwnerAuth(MEMBER), false);
  // перенос задачи: администратор — любую; остальные — только свою
  const mine = { id: 5, owner_id: 1 },
    theirs = { id: 6, owner_id: 2 };
  assert.equal(mayRescheduleTask(OWNER, theirs), true);
  assert.equal(mayRescheduleTask(MEMBER, mine), true);
  assert.equal(mayRescheduleTask(MEMBER, theirs), false);
  assert.equal(mayRescheduleTask(auth([], { deal_scope: 'group' }), theirs), false);
  assert.equal(mayRescheduleTask(null, mine), false);
  assert.equal(mayRescheduleTask(MEMBER, null), false);
  // хотя бы одно право из списка
  assert.equal(canAny(CONTROL_ONLY, 'reports.ceo', 'reports.control'), true);
  assert.equal(canAny(CONTROL_ONLY, 'reports.ceo', 'reports.rop'), false);
  assert.equal(canAny(CONTROL_ONLY), false);
  assert.equal(canAny(null, 'reports.control'), false);
});

// Кнопка показывается по праву маршрута, который она вызывает. Таблица «элемент → маршрут → право» сверяется
// с объявлениями маршрутов (tests/access-declarations.json) и с прежним условием интерфейса на данных переноса:
// прежний сотрудник и администратор видят те же кнопки, что до ролей
test('кнопки интерфейса: право маршрута и прежние условия на данных переноса', async () => {
  const { readFileSync } = await import('node:fs');
  const declared = new Set(JSON.parse(readFileSync(new URL('access-declarations.json', import.meta.url), 'utf8')));
  const perm = (entity, action) => (admin, permissions) => admin || permissions?.[entity]?.[action] !== false;
  const adminOnly = admin => admin;
  const both = action => (admin, permissions) =>
    perm('contact', action)(admin, permissions) && perm('company', action)(admin, permissions);
  // [элемент, маршруты, право, прежнее условие (администратор?, permissions_json)]
  const BUTTONS = [
    ['«Удалить задачу», массовое «удалить»', ['DELETE /api/tasks/:id'], 'tasks.delete', perm('task', 'delete')],
    ['массовые действия с задачами', ['PATCH /api/tasks/:id'], 'tasks.edit', perm('task', 'edit')],
    ['«Дублировать» сделку', ['POST /api/deals/:id/duplicate'], 'deals.create', perm('deal', 'create')],
    ['«+ поле» контакта и сделки', ['POST /api/custom-fields'], 'settings.pipelines', adminOnly],
    [
      '«порядок полей» карточки',
      ['PUT /api/deal-field-order', 'PUT /api/deal-fields-shown'],
      'settings.pipelines',
      adminOnly,
    ],
    [
      'правка причин отказа',
      ['POST /api/loss-reasons', 'PATCH /api/loss-reasons/:id', 'DELETE /api/loss-reasons/:id'],
      'settings.pipelines',
      adminOnly,
    ],
    [
      '«Управление» тегами',
      ['POST /api/deal-tags/rename', 'POST /api/deal-tags/delete'],
      'settings.pipelines',
      adminOnly,
    ],
    ['«Переименовать» воронку', ['PATCH /api/pipelines/:id'], 'settings.pipelines', adminOnly],
    ['стрелки порядка этапов', ['PUT /api/pipelines/:id/stage-order'], 'settings.pipelines', adminOnly],
    [
      '«Добавить этап», правка этапа по названию',
      ['POST /api/stages', 'PATCH /api/stages/:id'],
      'settings.pipelines',
      adminOnly,
    ],
    [
      'веб-формы: добавить, включить',
      ['POST /api/pipelines/:id/forms', 'PATCH /api/forms/:id'],
      'settings.pipelines',
      adminOnly,
    ],
    [
      '«Добавить пользователя», окно сотрудника',
      ['POST /api/users', 'PATCH /api/users/:id'],
      'settings.users',
      adminOnly,
    ],
    ['меню отделов', ['POST /api/user-groups', 'PATCH /api/user-groups/:id'], 'settings.users', adminOnly],
    // список контактов и компаний: раньше кнопки стояли у всех, а сервер отвечал отказом; прежнее условие — ответ сервера
    [
      'контакты: «ответственный», «теги», «изм. поле»',
      ['POST /api/entities/bulk-field'],
      'contacts.edit',
      both('edit'),
    ],
    ['контакты: «доб. задачу»', ['POST /api/entities/bulk-task'], 'tasks.create', perm('task', 'create')],
    ['контакты: «удалить»', ['POST /api/entities/bulk-delete'], 'contacts.delete', both('delete')],
  ];
  for (const [name, routes, right] of BUTTONS)
    for (const route of routes) assert.ok(declared.has(`${route} → need ${right}`), `${name}: ${route} → ${right}`);
  const OWNER = await ownerAuth();
  const variants = [
    '{}',
    '{"task":{"delete":false}}',
    '{"task":{"edit":false,"delete":false}}',
    '{"deal":{"create":false,"edit":false,"delete":false}}',
    '{"contact":{"edit":false},"company":{"delete":false},"task":{"create":false}}',
  ];
  for (const [name, , right, old] of BUTTONS) {
    assert.equal(can(OWNER, right), old(true, {}), `администратор: ${name}`);
    for (const deal_access of ['all', 'own'])
      for (const permissions_json of variants) {
        const member = await migrated({ deal_access, permissions_json });
        assert.equal(can(member, right), old(false, JSON.parse(permissions_json)), `${name}: ${permissions_json}`);
      }
  }
});

// --- окно сотрудника: зеркала mayManageUser и правил назначения роли ---
// строка роли в базе → роль в /api/roles (действующие права и видимость, как roleView сервера)
const roleViewOf = async row => {
  const { roleContent } = await import('../server/access/policy.js');
  const content = roleContent(row);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    rights: content.rights,
    deal_scope: content.dealScope,
    pipeline_scope: content.pipelineScope,
  };
};

test('mayManageUserAuth совпадает с mayManageUser сервера', async () => {
  const { createDb } = await import('../server/db.js');
  const { ALL_RIGHTS } = await import('../server/access/catalog.js');
  const { accessFor, mayManageUser, usePolicyDb, visiblePipelineIds } = await import('../server/access/policy.js');
  const { mayManageUserAuth } = await import('../src/access.js');
  const db = createDb(':memory:');
  usePolicyDb(db);
  try {
    const now = 1;
    const addRole = (name, kind, rights, deal_scope, pipeline_scope) =>
      Number(
        db
          .prepare(
            'INSERT INTO roles (name,kind,rights_json,deal_scope,pipeline_scope,updated_at) VALUES (?,?,?,?,?,?)',
          )
          .run(name, kind, JSON.stringify(rights), deal_scope, pipeline_scope, now).lastInsertRowid,
      );
    const addGroup = name => Number(db.prepare('INSERT INTO user_groups (name) VALUES (?)').run(name).lastInsertRowid);
    const addPipe = name => Number(db.prepare('INSERT INTO pipelines (name) VALUES (?)').run(name).lastInsertRowid);
    let mail = 0;
    const addUser = (roleId, groupId = null, pipes = []) => {
      const id = Number(
        db
          .prepare('INSERT INTO users (name,email,password_hash,group_id,role_id) VALUES (?,?,?,?,?)')
          .run(`Сотрудник ${mail}`, `mirror-${mail++}@example.test`, 'x', groupId, roleId).lastInsertRowid,
      );
      for (const pipe of pipes)
        db.prepare('INSERT INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)').run(id, pipe);
      return id;
    };
    const ownerRole = addRole('Владелец зеркала', 'owner', [], 'all', 'all');
    const hrGroup = addRole(
      'Кадровик отдела',
      'staff',
      ['settings.users', 'deals.create', 'deals.edit'],
      'group',
      'all',
    );
    const hrAll = addRole('Кадровик всех', 'staff', ['settings.users', 'deals.create', 'deals.edit'], 'all', 'all');
    const hrPipes = addRole('Кадровик воронок', 'staff', ['settings.users', 'deals.create'], 'all', 'assigned');
    const narrow = addRole('Узкая', 'staff', ['deals.create'], 'own', 'all');
    const narrowPipes = addRole('Узкая на воронках', 'staff', ['deals.create'], 'all', 'assigned');
    const wide = addRole('Шире', 'staff', ['deals.create', 'deals.delete'], 'own', 'all');
    const g1 = addGroup('Отдел 1'),
      g2 = addGroup('Отдел 2');
    const pA = addPipe('Воронка А'),
      pB = addPipe('Воронка Б');
    const owner = addUser(ownerRole),
      owner2 = addUser(ownerRole),
      hr = addUser(hrGroup, g1),
      hrWhole = addUser(hrAll, g1),
      hrPiped = addUser(hrPipes, null, [pA]),
      mate = addUser(narrow, g1),
      stranger = addUser(narrow, g2),
      widerMate = addUser(wide, g1),
      noGroup = addUser(narrow, null),
      pipedIn = addUser(narrowPipes, null, [pA]),
      pipedOut = addUser(narrowPipes, null, [pA, pB]);

    const roleRows = db.prepare('SELECT * FROM roles').all();
    const roles = await Promise.all(roleRows.map(roleViewOf));
    // запрос сервера и /api/me браузера для одного сотрудника
    const sides = id => {
      const row = db
        .prepare(
          'SELECT u.id,u.group_id,u.role_id,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=?',
        )
        .get(id);
      const access = accessFor(row);
      const req = { access, user: { id } };
      const pipes = db.prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=? ORDER BY pipeline_id').pluck();
      return {
        req,
        auth: {
          id,
          role_id: row.role_id,
          role_kind: access.kind,
          rights: ALL_RIGHTS.filter(code => access.rights.has(code)),
          deal_scope: access.dealScope,
          pipeline_scope: access.pipelineScope,
          pipeline_ids: access.pipelineScope === 'all' ? null : pipes.all(id),
          group_id: row.group_id,
        },
      };
    };
    // сотрудник: строка для политики (как targetUser) и строка /api/users, которую видит кадровик req
    const target = (req, id) => {
      const server = db
        .prepare(
          'SELECT u.id,u.group_id,u.role_id,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u LEFT JOIN roles r ON r.id=u.role_id WHERE u.id=?',
        )
        .get(id);
      const all = db
        .prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=? ORDER BY pipeline_id')
        .pluck()
        .all(id);
      const visible = visiblePipelineIds(req);
      const shown = visible ? all.filter(p => visible.has(p)) : all;
      const client = {
        id,
        group_id: server.group_id,
        role_id: server.role_id,
        role_kind: server.kind,
        pipeline_ids: shown,
        ...(shown.length < all.length ? { pipelines_hidden: true } : {}),
      };
      return { server, client };
    };
    const cases = [
      ['владелец правит сотрудника', owner, mate, true],
      ['владелец правит другого владельца', owner, owner2, true],
      ['кадровик — не себя', hr, hr, false],
      ['кадровик — не владельца', hrWhole, owner, false],
      ['кадровик отдела — сотрудника своего отдела', hr, mate, true],
      ['кадровик отдела — не чужой отдел', hr, stranger, false],
      ['кадровик всех сделок — и чужой отдел', hrWhole, stranger, true],
      ['кадровик — не роль шире своей', hr, widerMate, false],
      ['кадровик отдела — не сотрудника без отдела', hr, noGroup, false],
      ['кадровик воронок — сотрудника с воронками из своего набора', hrPiped, pipedIn, true],
      ['кадровик воронок — не сотрудника с чужой воронкой', hrPiped, pipedOut, false],
      ['кадровик воронок — не роль на всех воронках', hrPiped, noGroup, false],
    ];
    for (const [name, who, whom, expected] of cases) {
      const { req, auth } = sides(who);
      const { server, client } = target(req, whom);
      assert.equal(mayManageUser(req, server), expected, `сервер: ${name}`);
      assert.equal(mayManageUserAuth(auth, client, roles), expected, `браузер: ${name}`);
    }
    assert.equal(mayManageUserAuth(null, { id: mate }, roles), false);
    assert.equal(mayManageUserAuth(sides(owner).auth, null, roles), false);
  } finally {
    usePolicyDb(null);
    db.close();
  }
});

test('assignableRoles: роль владельца — только администратору, гостевые — никогда', async () => {
  const { ALL_RIGHTS } = await import('../server/access/catalog.js');
  const { accessFor, mayAssignRole, roleAssignable } = await import('../server/access/policy.js');
  const { assignableRoles } = await import('../src/access.js');
  const row = (id, kind, rights, deal_scope = 'all', pipeline_scope = 'all') => ({
    id,
    name: `Роль ${id}`,
    kind,
    rights_json: JSON.stringify(rights),
    deal_scope,
    pipeline_scope,
    updated_at: 1,
  });
  const rows = [
    row(1, 'owner', ALL_RIGHTS),
    row(2, 'staff', ALL_RIGHTS),
    row(3, 'staff', ['deals.create', 'settings.users'], 'group'),
    row(4, 'staff', ['deals.create'], 'own'),
    row(5, 'staff', ['deals.create', 'deals.delete'], 'own'),
    row(6, 'staff', ['deals.create'], 'all', 'assigned'),
    row(7, 'guest', ['reports.day'], 'all', 'assigned'),
  ];
  const roles = await Promise.all(rows.map(roleViewOf));
  const sides = roleRow => {
    const access = accessFor({ ...roleRow, role_id: roleRow.id, id: 100 + roleRow.id, group_id: null });
    return {
      req: { access },
      auth: {
        id: 100 + roleRow.id,
        role_id: roleRow.id,
        role_kind: access.kind,
        rights: ALL_RIGHTS.filter(code => access.rights.has(code)),
        deal_scope: access.dealScope,
        pipeline_scope: access.pipelineScope,
      },
    };
  };
  const ids = list => list.map(role => role.id);
  for (const who of rows.slice(0, 6)) {
    const { req, auth } = sides(who);
    const server = rows.filter(r => roleAssignable(r) && mayAssignRole(req, r));
    assert.deepEqual(ids(assignableRoles(auth, roles)), ids(server), `роль ${who.id}`);
  }
  // администратор — все, кроме гостевой; роль со всеми правами — все обычные, но не владельца
  assert.deepEqual(ids(assignableRoles(sides(rows[0]).auth, roles)), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(ids(assignableRoles(sides(rows[1]).auth, roles)), [2, 3, 4, 5, 6]);
  assert.deepEqual(ids(assignableRoles(sides(rows[2]).auth, roles)), [3, 4]);
  assert.deepEqual(assignableRoles(null, roles), []);
  assert.deepEqual(assignableRoles(sides(rows[0]).auth, null), []);
});

// --- гость: меню, настройки, срок ---
// GUEST — /api/me гостя: вид роли guest, права только из разрешённых гостю (видимость и отчёты), назначенные воронки
const GUEST = {
  id: 9,
  role_kind: 'guest',
  rights: ['see.notes', 'reports.ceo'],
  deal_scope: 'all',
  pipeline_scope: 'assigned',
  pipeline_ids: [1],
  access_until: null,
};
// 3 декабря 2026, полдень по Москве
const NOW = Date.parse('2026-12-03T09:00:00Z');

test('настройки гостя — личный блок и «Поддержать проект»', async () => {
  const { settingsSections } = await import('../src/settings-sections.js');
  // «Поддержать проект» гостю тоже: раздел обязателен по лицензии для всех пользователей (NOTICE, 7(b))
  assert.deepEqual(
    settingsSections(GUEST).map(([k]) => k),
    ['general', 'donate'],
  );
  // даже с правами на настройки гостевая роль их не показывает (сервер их гостю и не даст)
  assert.deepEqual(keys(settingsSections({ ...GUEST, rights: ['settings.maintenance', 'settings.users'] })), [
    'general',
    'donate',
  ]);
});

test('подпись срока гостя', async () => {
  const { guestAccessText, accessTermText } = await import('../src/access.js');
  // конец 15 декабря по Москве (23:59:59 МСК) — так сервер хранит срок «до даты»
  const dec15 = Date.parse('2026-12-15T20:59:59Z') / 1000;
  assert.equal(guestAccessText({ access_until: dec15 }, NOW), 'Гостевой доступ до 15 декабря');
  assert.equal(guestAccessText({ access_until: null }, NOW), 'Гостевой доступ без срока');
  assert.equal(guestAccessText({}, NOW), 'Гостевой доступ без срока');
  // срок в другом году — с годом, без «г.»
  const jan15 = Date.parse('2027-01-15T20:59:59Z') / 1000;
  assert.equal(guestAccessText({ access_until: jan15 }, NOW), 'Гостевой доступ до 15 января 2027');
  // день — по Москве: 31 декабря 22:00 UTC — уже 1 января 2027 в Москве
  assert.equal(
    guestAccessText({ access_until: Date.parse('2026-12-31T22:00:00Z') / 1000 }, NOW),
    'Гостевой доступ до 1 января 2027',
  );
  // подпись в окне сотрудника
  assert.equal(accessTermText(dec15, NOW), 'до 15 декабря');
  assert.equal(accessTermText(null, NOW), 'без срока');
});

test('вкладки отчётов гостя — только разрешённые', async () => {
  const { reportTabs, reportsInMenu } = await import('../src/report-tabs.js');
  assert.deepEqual(keys(reportTabs(GUEST)), ['ceo']);
  assert.equal(reportsInMenu(GUEST), true);
  // гость без отчётов — пункта «Отчёты» нет
  assert.equal(reportsInMenu({ ...GUEST, rights: ['see.notes'] }), false);
  // «Мой день» и «Журнал действий» гостю недоступны (каталог), четыре отчёта — по правам
  const { guestAllowed } = await import('../server/access/catalog.js');
  const allGuest = {
    ...GUEST,
    rights: [
      'reports.day',
      'reports.ceo',
      'reports.rop',
      'reports.compare',
      'reports.control',
      'reports.journal',
      'see.notes',
    ].filter(guestAllowed),
  };
  assert.deepEqual(keys(reportTabs(allGuest)), ['ceo', 'rop', 'compare', 'control']);
});

test('разделы гостя: без задач, поиска, базы, входящих и файлов; первый экран — сделки', async () => {
  const { isGuestAuth, viewHidden, homeView, GUEST_HIDDEN_VIEWS } = await import('../src/access.js');
  const STAFF = auth(['deals.create']);
  assert.equal(isGuestAuth(GUEST), true);
  assert.equal(isGuestAuth(STAFF), false);
  assert.equal(isGuestAuth(null), false);
  for (const view of ['tasks', 'search', 'lists', 'contacts', 'companies', 'all', 'files', 'inbox'])
    assert.equal(viewHidden(GUEST, view), true, view);
  for (const view of ['deals', 'deal', 'entity', 'reports', 'settings'])
    assert.equal(viewHidden(GUEST, view), false, view);
  // сотруднику прежнее: скрыто только то, чего нет на телефоне
  for (const view of GUEST_HIDDEN_VIEWS) assert.equal(viewHidden(STAFF, view), false, view);
  const PHONE = ['reports', 'settings', 'pipeline-settings'];
  assert.equal(viewHidden(STAFF, 'reports', PHONE), true);
  assert.equal(viewHidden(GUEST, 'reports', PHONE), true);
  assert.equal(viewHidden(GUEST, 'deals', PHONE), false);
  // первый экран: телефон сотрудника — «Мои задачи», гость — «Сделки» везде
  assert.equal(homeView(STAFF, true), 'tasks');
  assert.equal(homeView(STAFF, false), 'deals');
  assert.equal(homeView(GUEST, true), 'deals');
  assert.equal(homeView(GUEST, false), 'deals');
  // «Мой день» на телефоне: с правом reports.day — первый экран, без права — раздела нет
  const DAY = auth(['deals.create', 'reports.day']);
  assert.equal(homeView(DAY, true), 'today');
  assert.equal(homeView(DAY, false), 'deals');
  assert.equal(viewHidden(DAY, 'today', PHONE), false);
  assert.equal(viewHidden(STAFF, 'today', PHONE), true);
});

test('окно сотрудника: гостю — только гостевые роли, сотруднику — прежние назначаемые', async () => {
  const { userRoleChoices, assignableRoles } = await import('../src/access.js');
  const role = (id, kind, rights = [], deal_scope = 'all', pipeline_scope = 'all') => ({
    id,
    kind,
    rights,
    deal_scope,
    pipeline_scope,
  });
  const roles = [
    role(1, 'owner'),
    role(2, 'staff', ['deals.create']),
    role(3, 'guest', ['reports.ceo'], 'all', 'assigned'),
    role(4, 'guest', ['reports.ceo', 'reports.rop'], 'all', 'assigned'),
  ];
  const OWNER = { id: 1, role_kind: 'owner', rights: [], deal_scope: 'all', pipeline_scope: 'all' };
  const ids = list => list.map(r => r.id);
  assert.deepEqual(ids(userRoleChoices(OWNER, roles, { id: 5, role_id: 3, role_kind: 'guest' })), [3, 4]);
  // вид гостя узнаётся и по роли, если в строке нет role_kind
  assert.deepEqual(ids(userRoleChoices(OWNER, roles, { id: 5, role_id: 4 })), [3, 4]);
  assert.deepEqual(ids(userRoleChoices(OWNER, roles, { id: 6, role_id: 2 })), ids(assignableRoles(OWNER, roles)));
  assert.deepEqual(ids(userRoleChoices(OWNER, roles, null)), [1, 2]);
  // кадровик с правом только на «Директора»: гостевая роль шире его — не предлагается, нынешняя остаётся
  const HR = { id: 2, role_kind: 'staff', rights: ['reports.ceo'], deal_scope: 'all', pipeline_scope: 'all' };
  assert.deepEqual(ids(userRoleChoices(HR, roles, { id: 5, role_id: 4, role_kind: 'guest' })), [3, 4]);
  assert.deepEqual(ids(userRoleChoices(HR, roles, { id: 5, role_id: 3, role_kind: 'guest' })), [3]);
});

// карточка сделки и доска: право кнопки — право маршрута
test('карточка сделки: администратор, прежний сотрудник и гость', async () => {
  const { dealCardRights, composerKinds, canCompose, canDragDeal, canQuickPanel } = await import('../src/access.js');
  const staffRights = [
    'deals.edit',
    'deals.create',
    'deals.delete',
    'contacts.edit',
    'contacts.create',
    'tasks.create',
    'tasks.edit',
    'notes.create',
    'files.upload',
  ];
  const owner = { role_kind: 'owner', rights: staffRights };
  const member = { role_kind: 'staff', rights: staffRights.filter(code => code !== 'deals.delete') };
  const guest = { role_kind: 'guest', rights: ['deals.view', 'see.notes'] };

  for (const auth of [owner, member]) {
    const rights = dealCardRights(auth);
    assert.deepEqual(
      Object.entries(rights)
        .filter(([key, on]) => !on && key !== 'remove')
        .map(([key]) => key),
      [],
    );
    assert.deepEqual(composerKinds(auth), { note: true, task: true, communication: true });
    assert.equal(canCompose(auth), true);
    assert.equal(canDragDeal(auth), true);
    assert.equal(canQuickPanel(auth), true);
  }
  assert.equal(dealCardRights(owner).remove, true);
  assert.equal(dealCardRights(member).remove, false);

  // гость: ни одного права записи, форма под лентой, перенос карточек и быстрое окно закрыты
  assert.ok(Object.values(dealCardRights(guest)).every(on => on === false));
  assert.deepEqual(composerKinds(guest), { note: false, task: false, communication: false });
  assert.equal(canCompose(guest), false);
  assert.equal(canDragDeal(guest), false);
  assert.equal(canQuickPanel(guest), false);
  assert.equal(canCompose(null), false);
});

test('карточка сделки: права по отдельности (только задачи, только примечания)', async () => {
  const { dealCardRights, composerKinds, canCompose, canQuickPanel } = await import('../src/access.js');
  const tasksOnly = { rights: ['tasks.create', 'tasks.edit'] };
  assert.deepEqual(composerKinds(tasksOnly), { note: false, task: true, communication: false });
  assert.equal(canCompose(tasksOnly), true);
  assert.equal(dealCardRights(tasksOnly).edit, false);
  assert.equal(dealCardRights(tasksOnly).addTask, true);
  assert.equal(canQuickPanel(tasksOnly), true);
  // создать контакт из сделки — оба права сразу (POST /deals/:id/contacts/new)
  assert.equal(dealCardRights({ rights: ['deals.edit'] }).createContact, false);
  assert.equal(dealCardRights({ rights: ['contacts.create'] }).createContact, false);
  assert.equal(dealCardRights({ rights: ['deals.edit', 'contacts.create'] }).createContact, true);
  assert.equal(composerKinds({ rights: ['notes.create'] }).note, true);
});

test('mayCopyPipeline: кнопку «Копировать» воронки браузер показывает тем же ролям, которых пускает сервер', async () => {
  const { mayCopyPipeline } = await import('../src/access.js');
  const policy = await import('../server/access/policy.js');
  for (const kind of ['owner', 'staff', 'guest'])
    for (const rights of [[], ['settings.pipelines', 'deals.create']]) {
      const access = policy.accessFor({
        id: 1,
        role_id: 1,
        kind,
        rights_json: JSON.stringify(rights),
        deal_scope: 'all',
        pipeline_scope: 'all',
        updated_at: 1,
        group_id: null,
      });
      const server =
        policy.mayCopyPipeline({ access }) &&
        ['settings.pipelines', 'deals.create'].every(code => access.rights.has(code));
      assert.equal(mayCopyPipeline({ role_kind: kind, rights }), server, `${kind} ${rights}`);
    }
});
