// Сторож планов запросов. Переделка скорости переписала доску, поиск, отчёты, выгрузку
// и карточку: они перебирали таблицы целиком и на 200 000 сделок отвечали секундами. Отдельные сторожа проверяют
// эти места (board-plan, deal-card-speed, search-speed.speed.js, report-speed, csv-speed), а этот — всё остальное и всё новое:
// обходит все GET-маршруты сервера (список берётся из кода, новый маршрут попадает сюда сам) у администратора
// и у менеджера «только свои» (и у руководителя отдела, «только назначенных воронок» и гостя), записывает каждый выполненный SQL с его параметрами и строит план. Запрос не должен
// перебирать целиком большую таблицу — ту, что растёт вместе с работой (BIG). Нужен перебор — строка в ALLOWED
// с причиной; лучше — индекс (server/db.js) и план с SEARCH. Подробно — docs/dev/performance.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { login, tourIds, tourPaths } from '../scripts/load/route-tour.mjs';

// таблицы, которые растут вместе с работой CRM: перебор любой из них целиком — секунды на большой базе
export const BIG = [
  'deals',
  'contacts',
  'companies',
  'tasks',
  'task_checklist_items',
  'notes',
  'entity_notes',
  'deal_contacts',
  'deal_stage_history',
  'deal_field_history',
  'deal_communications',
  'entity_activity',
  'custom_field_values',
  'attachments',
  'inbox_leads',
  'webhook_events',
  'webhook_deliveries',
  'search_index',
  'sessions',
  'api_idempotency',
  'import_plan_rows',
  'entity_keys',
];

// [адрес (номера — :id), таблица, почему перебор допустим]. «норма» — перебор дешёвый и останется; «долг» — замер
// на 200 000 сделок (машина разработчика, scripts/load/route-times.mjs; боевая медленнее ×13), правка — здесь. Новая строка —
// только с замером или проверяемой причиной
const ALLOWED = [
  // норма: перебор дешёвый на 200 000 сделок (машина разработчика)
  ['/api/companies', 'companies', 'норма: общее число списка по индексу, 6 мс на 190 000'],
  ['/api/contacts', 'contacts', 'норма: общее число списка по индексу, 6 мс на 190 000'],
  ['/api/trash/deals', 'deals', 'норма: корзина по индексу этапов, 7 мс'],
  ['/api/trash/tasks', 'tasks', 'норма: корзина задач, 5 мс на 77 000'],
  // долг: машина разработчика, 200 000 сделок / 77 000 задач / 190 000 контактов
  ['/api/contacts?limit=100&q=Анна', 'companies', 'долг: 834 мс — компании перебираются для поиска по названию'],
  ['/api/deal-tags', 'deals', 'долг: 251 мс — теги собираются из всех сделок'],
  ['/api/tasks?state=done&limit=100', 'tasks', 'долг: 217 мс', ['load01', 'load04']],
  ['/api/entity-list?kind=all&limit=100', 'contacts', 'долг: 190 мс — «База»: контакты и компании одним списком'],
  ['/api/entity-list?kind=all&limit=100', 'companies', 'долг: вместе с контактами'],
  ['/api/tasks/counts', 'tasks', 'долг: 151 мс, счётчики меню опрашиваются постоянно', ['load01', 'load04']],
  ['/api/deals/facets?pipeline_id=:id', 'deals', 'долг: 74–103 мс, источники и теги воронки'],
  ['/api/contacts/:id', 'deals', 'долг: 91 мс — сделки контакта'],
  ['/api/contacts/:id', 'tasks', 'долг: вместе со сделками контакта'],
  ['/api/loss-reasons', 'deals', 'долг: 78 мс — число сделок у каждой причины'],
  ['/api/tasks/facets', 'tasks', 'долг: 71 мс', ['load01', 'load04']],
  ['/api/tasks', 'tasks', 'долг: 63 мс', ['load01', 'load04']],
  ['/api/deals?pipeline_id=:id&limit=100&sort=name&dir=desc', 'deals', 'долг: 40–60 мс, сортировка по названию'],
  ['/api/deals?pipeline_id=:id&limit=100&preset=overdue', 'deals', 'долг: 21–67 мс'],
  ['/api/companies/:id', 'tasks', 'долг: 27 мс — задачи компании'],
  ['/api/tasks?state=overdue&limit=100', 'tasks', 'долг: 23 мс'],
  ['/api/notifications', 'deals', 'долг: 19 мс всего, но на каждом опросе — корзина к удалению'],
  ['/api/notifications', 'contacts', 'долг: вместе с корзиной сделок'],
  ['/api/notifications', 'companies', 'долг: вместе с корзиной сделок'],
  ['/api/notifications', 'tasks', 'долг: вместе с корзиной сделок'],
  ['/api/notifications', 'inbox_leads', 'долг: подозрительные заявки, в тестовой базе их нет'],
];

// адрес без номеров: /api/contacts/12 → /api/contacts/:id, pipeline_id=26 → pipeline_id=:id (limit=100 остаётся)
const shape = path => path.replace(/\/\d+(?=\/|$|\?)/g, '/:id').replace(/(\w*id)=\d+/g, '$1=:id');

const KEYWORDS = new Set(
  'where on left inner outer cross join group order limit using natural select values as set union'.split(' '),
);
// имя в плане (таблица или её псевдоним в запросе) → таблица
const tablesOf = sql => {
  const map = new Map();
  for (const [, table, alias] of sql.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_]\w*)(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/gi)) {
    map.set(table, table);
    if (alias && !KEYWORDS.has(alias.toLowerCase())) map.set(alias, table);
  }
  return map;
};

test('сторож планов: обычные запросы не перебирают большие таблицы целиком', async () => {
  // запись каждого выполненного запроса с параметрами: у всех запросов better-sqlite3 общий прототип
  const probe = new Database(':memory:');
  const proto = Object.getPrototypeOf(probe.prepare('SELECT 1'));
  probe.close();
  const seen = new Map();
  let route = null;
  const original = {};
  for (const method of ['all', 'get', 'iterate', 'run']) {
    original[method] = proto[method];
    proto[method] = function (...args) {
      if (route && !seen.has(this.source)) seen.set(this.source, { args, route });
      return original[method].apply(this, args);
    };
  }

  const dir = mkdtempSync(join(tmpdir(), 'today-query-plans-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '900', '--pipelines', '3', '--users', '12'],
    { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
  );
  process.env.DATABASE_PATH = path;
  process.env.UPLOAD_DIR = join(dir, 'uploads');
  process.env.NODE_ENV = 'test';
  const { app, db } = await import('../server/index.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const missing = new Set();
    let calls = 0;
    // load01 — администратор, load10 — менеджер «только свои», load03 — руководитель отдела, load04 — «только
    // назначенные воронки», guest01 — гость с двумя воронками: справочники гостя тоже по индексу
    // (scripts/seed-scale.mjs)
    for (const email of [
      'load01@load.test',
      'load10@load.test',
      'load03@load.test',
      'load04@load.test',
      'guest01@load.test',
    ]) {
      const { cookie, user } = await login(base, email);
      const tour = tourPaths(tourIds(db, user.id));
      tour.missing.forEach(r => missing.add(r));
      for (const p of tour.paths) {
        route = `${email.slice(0, 6)} ${shape(p)}`;
        await fetch(base + p, { headers: { Cookie: cookie } }).then(r => r.arrayBuffer());
        route = null;
        calls++;
      }
    }
    assert.deepEqual(
      [...missing],
      [],
      'маршруты с параметром без подстановки: строка в PARAMS (scripts/load/route-tour.mjs)',
    );
    assert.ok(calls > 150 && seen.size > 100, `обход слишком мал: ${calls} запросов, ${seen.size} SQL`);

    const bad = new Map(),
      used = new Set();
    for (const [sql, { args, route: from }] of seen) {
      if (!/^\s*(SELECT|WITH|UPDATE|DELETE)\b/i.test(sql)) continue;
      let plan;
      try {
        plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
      } catch {
        continue; // запрос с особой привязкой параметров — его выполнение уже прошло, план здесь не построить
      }
      const names = tablesOf(sql);
      for (const { detail } of plan) {
        const m = /^SCAN (\w+)/.exec(detail);
        const table = m && names.get(m[1]);
        if (!table || !BIG.includes(table)) continue;
        const where = from.slice(7);
        // четвёртый элемент строки (необязательный) — у кого из обхода перебор допустим: префикс почты load01…
        const who = from.slice(0, 6);
        const allowed = ALLOWED.find(
          ([r, t, , users]) => r === where && t === table && (!users || users.includes(who)),
        );
        if (allowed) {
          used.add(allowed);
          continue;
        }
        const key = `['${where}', '${table}']`;
        if (!bad.has(key)) bad.set(key, `${key}  ${detail} — ${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
      }
    }
    assert.deepEqual([...bad.values()], [], 'перебор большой таблицы целиком:\n' + [...bad.values()].join('\n'));
    // долг исправлен или маршрут ушёл — строка в ALLOWED больше не нужна
    assert.deepEqual(
      ALLOWED.filter(a => !used.has(a)).map(([r, t]) => `${r} ${t}`),
      [],
      'уберите из ALLOWED строки, которые больше не срабатывают',
    );
  } finally {
    for (const method of Object.keys(original)) proto[method] = original[method];
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// видимость роли (server/access/policy.js, dealScopeSql): «только свои» — d.owner_id=@me, «свой отдел» —
// d.owner_id IN json_each(@team) — по индексу владельца idx_deals_owner_live; «только назначенные воронки» —
// d.stage_id IN (этапы json_each(@scopePipes)) — по индексу этапов idx_deals_stage_live.
// Ни в одной форме сделки не перебираются целиком, в том числе в списке воронки
test('видимость «свои», «отдел» и «назначенные воронки»: сделки по индексу', async () => {
  const { createDb } = await import('../server/db.js');
  const { dealScopeSql, usePolicyDb, accessFor } = await import('../server/access/policy.js');
  const db = createDb(':memory:');
  // этот тест идёт после обхода маршрутов: сервер того теста уже закрыт, политике нужна база для отдела и воронок
  usePolicyDb(db);
  const user = db.prepare("INSERT INTO users (name,email,password_hash) VALUES ('М','m@plans.test','x')").run();
  const me = Number(user.lastInsertRowid);
  const group = db.prepare("INSERT INTO user_groups (name) VALUES ('Отдел')").run().lastInsertRowid;
  db.prepare('UPDATE users SET group_id=? WHERE id=?').run(group, me);
  const pipeline = db.prepare("INSERT INTO pipelines (name) VALUES ('Назначенная')").run().lastInsertRowid;
  db.prepare("INSERT INTO stages (pipeline_id,name) VALUES (?,'Новые')").run(pipeline);
  db.prepare('INSERT INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)').run(me, pipeline);
  const forms = [
    ['own', 'all', /d\.owner_id=@me/, 'idx_deals_owner_live'],
    ['group', 'all', /json_each\(@team\)/, 'idx_deals_owner_live'],
    ['all', 'assigned', /json_each\(@scopePipes\)/, 'idx_deals_stage_live'],
    ['group', 'assigned', /json_each\(@team\).*json_each\(@scopePipes\)/, null],
  ];
  for (const [dealScope, pipelineScope, pattern, index] of forms) {
    const name = `${dealScope}+${pipelineScope}`;
    const access = accessFor({
      id: me,
      role_id: 1,
      kind: 'staff',
      rights_json: '[]',
      deal_scope: dealScope,
      pipeline_scope: pipelineScope,
      updated_at: 1,
      group_id: group,
    });
    const { sql, params } = dealScopeSql({ access }, 'd');
    assert.match(sql, pattern, name);
    const plan = q =>
      db
        .prepare('EXPLAIN QUERY PLAN ' + q)
        .all({ ...params, pipeline: 1 })
        .map(r => r.detail);
    const all = plan(`SELECT d.id FROM deals d WHERE d.deleted_at IS NULL AND ${sql}`);
    assert.ok(!all.some(d => /^SCAN d\b/.test(d)), `${name}: ${JSON.stringify(all)}`);
    if (index) {
      const re = new RegExp(`^SEARCH d USING (COVERING )?INDEX ${index}`);
      assert.ok(
        all.some(d => re.test(d)),
        `${name}: ${JSON.stringify(all)}`,
      );
    }
    const list = plan(
      `SELECT d.id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=@pipeline AND d.deleted_at IS NULL AND ${sql}`,
    );
    assert.ok(!list.some(d => /^SCAN d\b/.test(d)), `${name}, список воронки: ${JSON.stringify(list)}`);
  }
  db.close();
});

// видимость контактов, компаний и задач (server/access/policy.js): список контактов и компаний без
// «Базы» — номера от своих записей (idx_contacts_owner_live, idx_companies_owner_live) и от видимых сделок (индекс
// владельца сделок, idx_deal_contacts по сделке); задачи сделки — по idx_tasks_deal, видимость сделки — по её номеру
test('видимость «свои» и «отдел»: контакты, компании и задачи по индексу', async () => {
  const { createDb } = await import('../server/db.js');
  const { accessFor, entityIdsSql, taskScopeSql, usePolicyDb } = await import('../server/access/policy.js');
  const db = createDb(':memory:');
  usePolicyDb(db);
  const me = Number(
    db.prepare("INSERT INTO users (name,email,password_hash) VALUES ('М','m2@plans.test','x')").run().lastInsertRowid,
  );
  const group = db.prepare("INSERT INTO user_groups (name) VALUES ('Отдел')").run().lastInsertRowid;
  db.prepare('UPDATE users SET group_id=? WHERE id=?').run(group, me);
  // ни одна большая таблица и ни один её псевдоним в запросе не перебирается целиком
  const scanned = plan => plan.filter(d => /^SCAN (?!json_each\b)/.test(d));
  for (const dealScope of ['own', 'group']) {
    const access = accessFor({
      id: me,
      role_id: 1,
      kind: 'staff',
      rights_json: '["see.notes"]',
      deal_scope: dealScope,
      pipeline_scope: 'all',
      updated_at: 1,
      group_id: group,
    });
    const req = { access };
    for (const [kind, table, index] of [
      ['contact', 'contacts', 'idx_contacts_owner_live'],
      ['company', 'companies', 'idx_companies_owner_live'],
    ]) {
      const { sql, params } = entityIdsSql(req, kind);
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN SELECT e.id FROM ${table} e WHERE e.deleted_at IS NULL AND e.id IN (${sql})`)
        .all(params)
        .map(r => r.detail);
      assert.deepEqual(scanned(plan), [], `${dealScope}, ${kind}: ${JSON.stringify(plan)}`);
      assert.ok(
        plan.some(d => d.includes(`INDEX ${index}`)),
        `${dealScope}, ${kind}: ${JSON.stringify(plan)}`,
      );
    }
    const { sql, params } = taskScopeSql(req, 't');
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT t.id FROM tasks t WHERE t.deal_id=@x AND ${sql}`)
      .all({ ...params, x: 1 })
      .map(r => r.detail);
    assert.ok(
      /^SEARCH t USING (COVERING )?INDEX idx_tasks_deal/.test(plan[0]),
      `${dealScope}, задачи: ${JSON.stringify(plan)}`,
    );
    assert.deepEqual(scanned(plan), [], `${dealScope}, задачи: ${JSON.stringify(plan)}`);
  }
  db.close();
});

// «Входящие»: список заявок воронки с видимостью роли (leadScopeSql — воронки роли и «разобранные
// мной / отделом») идёт по индексу воронки и статуса, как у администратора: заявки не перебираются целиком
test('видимость заявок «Входящих»: список по индексу воронки при «свои», «отдел» и «назначенных воронках»', async () => {
  // inbox-query.js подключает core.js с его базой: запущенный отдельно тест не должен трогать базу разработки
  const own = process.env.DATABASE_PATH ? null : mkdtempSync(join(tmpdir(), 'today-inbox-plans-'));
  if (own) process.env.DATABASE_PATH = join(own, 'crm.db');
  const { createDb } = await import('../server/db.js');
  const { accessFor, usePolicyDb } = await import('../server/access/policy.js');
  const { inboxQuery } = await import('../server/inbox-query.js');
  const db = createDb(':memory:');
  usePolicyDb(db);
  const me = Number(
    db.prepare("INSERT INTO users (name,email,password_hash) VALUES ('М','m3@plans.test','x')").run().lastInsertRowid,
  );
  const group = db.prepare("INSERT INTO user_groups (name) VALUES ('Отдел')").run().lastInsertRowid;
  db.prepare('UPDATE users SET group_id=? WHERE id=?').run(group, me);
  const pipeline = Number(db.prepare("INSERT INTO pipelines (name) VALUES ('Заявки')").run().lastInsertRowid);
  db.prepare('INSERT INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)').run(me, pipeline);
  for (const [dealScope, pipelineScope, kind] of [
    ['all', 'all', 'owner'],
    ['own', 'all', 'staff'],
    ['group', 'all', 'staff'],
    ['all', 'assigned', 'staff'],
    ['group', 'assigned', 'staff'],
  ]) {
    const access = accessFor({
      id: me,
      role_id: 1,
      kind,
      rights_json: '[]',
      deal_scope: dealScope,
      pipeline_scope: pipelineScope,
      updated_at: 1,
      group_id: group,
    });
    for (const state of ['pending', 'all', 'rejected']) {
      const name = `${dealScope}+${pipelineScope}, ${state}`;
      const query = inboxQuery({ access, user: { id: me }, query: { pipeline_id: String(pipeline), state } });
      assert.ok(!query.error, `${name}: ${query.error}`);
      for (const sql of [
        `SELECT COUNT(*) n FROM inbox_leads l WHERE ${query.where}`,
        `SELECT l.* FROM inbox_leads l WHERE ${query.where} ORDER BY l.id DESC LIMIT 100`,
      ]) {
        const plan = db
          .prepare('EXPLAIN QUERY PLAN ' + sql)
          .all(query.params)
          .map(r => r.detail);
        assert.ok(!plan.some(d => /^SCAN l\b/.test(d)), `${name}: ${JSON.stringify(plan)}`);
        assert.ok(
          plan.some(d => /^SEARCH l USING (COVERING )?INDEX idx_inbox_pipeline_status/.test(d)),
          `${name}: ${JSON.stringify(plan)}`,
        );
      }
    }
  }
  db.close();
  if (own) rmSync(own, { recursive: true, force: true });
});

// история прав роли или сотрудника (GET /api/access-history): строки одной записи по индексу
// idx_access_activity_target, новые сверху без отдельной сортировки — весь журнал прав не перебирается
test('история прав: строки записи по индексу, без перебора журнала и без сортировки', async () => {
  const { createDb } = await import('../server/db.js');
  const { HISTORY_SQL } = await import('../server/access/access-log.js');
  const db = createDb(':memory:');
  const plan = db
    .prepare('EXPLAIN QUERY PLAN ' + HISTORY_SQL)
    .all({ type: 'user', id: 1 })
    .map(r => r.detail);
  assert.ok(
    plan.some(d => /^SEARCH x USING INDEX idx_access_activity_target \(target_type=\? AND target_id=\?\)/.test(d)),
    JSON.stringify(plan),
  );
  assert.ok(!plan.some(d => /^SCAN x\b|TEMP B-TREE/.test(d)), JSON.stringify(plan));
  db.close();
});

// справочники гостя: сотрудники — ответственные сделок его воронок, теги — теги видимых сделок.
// Оба запроса идут от этапов его воронок по idx_deals_stage_live, сделки целиком не перебираются
test('справочники гостя: сотрудники и теги его воронок — по индексу этапов', async () => {
  const { createDb } = await import('../server/db.js');
  const { accessFor, guestUsersSql, usePolicyDb, visibleDealTagsSql } = await import('../server/access/policy.js');
  const db = createDb(':memory:');
  usePolicyDb(db);
  const me = Number(
    db.prepare("INSERT INTO users (name,email,password_hash) VALUES ('Г','g@plans.test','x')").run().lastInsertRowid,
  );
  const pipeline = Number(db.prepare("INSERT INTO pipelines (name) VALUES ('Гостевая')").run().lastInsertRowid);
  db.prepare("INSERT INTO stages (pipeline_id,name) VALUES (?,'Новые')").run(pipeline);
  db.prepare('INSERT INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)').run(me, pipeline);
  const req = {
    access: accessFor({
      id: me,
      role_id: 1,
      kind: 'guest',
      rights_json: '[]',
      deal_scope: 'all',
      pipeline_scope: 'assigned',
      updated_at: 1,
      group_id: null,
    }),
  };
  const users = guestUsersSql(req);
  for (const [name, sql, params] of [
    ['сотрудники', `SELECT u.id,u.name FROM users u WHERE u.id IN (${users.sql})`, users.params],
    ['теги', visibleDealTagsSql(req).sql, visibleDealTagsSql(req).params],
  ]) {
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(params)
      .map(r => r.detail);
    assert.ok(!plan.some(d => /^SCAN d\b/.test(d)), `${name}: ${JSON.stringify(plan)}`);
    assert.ok(
      plan.some(d => /^SEARCH d USING (COVERING )?INDEX idx_deals_stage_live/.test(d)),
      `${name}: ${JSON.stringify(plan)}`,
    );
  }
  db.close();
});

// типы задач для личного ключа (server/api-v4.js taskTypesSeen): видимые типы — по индексу владельца, а не
// перебором таблицы. Один проход с GROUP BY и MAX(видимость) замерен на 200 000 сделок: 25 мс против 15 мс, поэтому
// остались два запроса. Общий DISTINCT по всем типам перебирает tasks (15 мс на 77 000, как «норма» в ALLOWED)
test('типы задач личного ключа: видимые — по индексу владельца', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-query-plans-types-'));
  try {
    const { createDb } = await import('../server/db.js');
    const own = createDb(join(dir, 'crm.db'));
    const plan = own
      .prepare(
        "EXPLAIN QUERY PLAN SELECT DISTINCT t.task_type FROM tasks t WHERE t.deleted_at IS NULL AND t.task_type<>'' AND t.owner_id=@me",
      )
      .all({ me: 1 })
      .map(row => row.detail);
    assert.ok(
      plan.some(line => /SEARCH t USING (COVERING )?INDEX/.test(line)) && !plan.some(line => /SCAN t/.test(line)),
      plan.join('\n'),
    );
    own.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// склейки переезда из ОМА (final-review I3): записи ОМА одной карточки в задании — по индексу
// idx_migration_map_crm. Без него план шёл по первичному ключу (kind=?) и перебирал все строки вида: 8,8 мс на
// 150 000 контактов на машине разработчика на каждую склеенную карточку, 10 000 склеек — около 19 минут на боевом ядре
test('переезд из ОМА: записи склеенной карточки — по индексу карты, без перебора вида', async () => {
  const { createDb } = await import('../server/db.js');
  const { createMigrationTables } = await import('../server/migration/jobs.js');
  const { MERGE_SRC_SQL } = await import('../server/migration/load-people.js');
  const db = createDb(':memory:');
  createMigrationTables(db);
  const plan = db
    .prepare('EXPLAIN QUERY PLAN ' + MERGE_SRC_SQL)
    .all('contact', 1, 1)
    .map(r => r.detail);
  assert.ok(
    plan.some(d =>
      /^SEARCH migration_map USING (COVERING )?INDEX idx_migration_map_crm \(kind=\? AND crm_id=\? AND job_id=\?\)/.test(
        d,
      ),
    ),
    JSON.stringify(plan),
  );
  assert.ok(!plan.some(d => /^SCAN migration_map\b/.test(d)), JSON.stringify(plan));
  db.close();
});

// привязка звонка или сообщения из подключения: каждое событие мостика
// ищет контакт, компанию, сделку и неразобранную заявку — только по индексам. Сортировка «открытая, позже всех» идёт
// по сделкам найденных контактов (их единицы), поэтому TEMP B-TREE здесь допустим, перебор таблицы — нет
test('привязка события подключения: контакт, сделка и заявка — по индексам', async () => {
  const { createDb } = await import('../server/db.js');
  const resolve = await import('../server/comms/resolve.js');
  const db = createDb(':memory:');
  const params = {
    ids: '[1,2]',
    keys: '["phone:79161234567"]',
    kind: 'contact',
    link: 1,
    channel: 'telegram',
    peer: '@ivan',
    key: 'phone:79161234567',
  };
  const expected = {
    CONTACT_DEAL_SQL: [
      /^SEARCH dc USING COVERING INDEX idx_deal_contacts_contact \(contact_id=\?\)/,
      /^SEARCH d USING INTEGER PRIMARY KEY/,
      // воронка сделки (архивная не даёт «открытую») — по первичному ключу
      /^SEARCH p USING INTEGER PRIMARY KEY/,
    ],
    COMPANY_DEAL_SQL: [
      /^SEARCH d USING INDEX idx_deals_company_live \(company_id=\?/,
      /^SEARCH p USING INTEGER PRIMARY KEY/,
    ],
    KEY_HITS_SQL: [/^SEARCH k USING (COVERING )?INDEX idx_entity_keys_key \(kind=\? AND key=\?\)/],
    PEER_CONTACT_SQL: [
      /^SEARCH cp USING (COVERING )?INDEX sqlite_autoindex_channel_peers_1/,
      /^SEARCH c USING INTEGER PRIMARY KEY/,
    ],
    PENDING_LEAD_SQL: [/^SEARCH inbox_leads USING (COVERING )?INDEX idx_inbox_peer_pending \(peer_key=\?\)/],
  };
  for (const [name, patterns] of Object.entries(expected)) {
    const sql = resolve[name];
    const used = Object.fromEntries([...sql.matchAll(/@(\w+)/g)].map(([, key]) => [key, params[key]]));
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(used)
      .map(row => row.detail);
    for (const pattern of patterns)
      assert.ok(
        plan.some(line => pattern.test(line)),
        `${name}: ${plan.join(' | ')}`,
      );
    assert.ok(!plan.some(line => /^SCAN (?!json_each|j\b)/.test(line)), `${name}: ${plan.join(' | ')}`);
  }
  db.close();
});

// события мостика: повтор external_id, ответ на сообщение, открытая задача
// «Перезвонить» сделки и отправленное сообщение подключения — по индексам, без перебора ленты и задач
test('события мостика: повтор, задача «Перезвонить» и статус сообщения — по индексам', async () => {
  const { createDb } = await import('../server/db.js');
  const comms = await import('../server/comms/api.js');
  const db = createDb(':memory:');
  const params = { link: 1, external: 'call-1', deal: 1, title: comms.CALLBACK_TITLE, id: 1 };
  const expected = {
    EXISTING_SQL:
      /^SEARCH deal_communications USING INDEX idx_deal_communications_external \(integration_id=\? AND external_id=\?\)/,
    OPEN_CALLBACK_SQL: /^SEARCH tasks USING INDEX idx_tasks_deal \(deal_id=\? AND completed_at=\?\)/,
    OWN_MESSAGE_SQL: /^SEARCH deal_communications USING INTEGER PRIMARY KEY/,
  };
  for (const [name, pattern] of Object.entries(expected)) {
    const sql = comms[name];
    const used = Object.fromEntries([...sql.matchAll(/@(\w+)/g)].map(([, key]) => [key, params[key]]));
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(used)
      .map(row => row.detail);
    assert.ok(
      plan.some(line => pattern.test(line)),
      `${name}: ${plan.join(' | ')}`,
    );
    assert.ok(!plan.some(line => /^SCAN /.test(line)), `${name}: ${plan.join(' | ')}`);
  }
  db.close();
});

// принятие заявки: собеседник, запоминание собеседников и перенос
// звонков и сообщений заявки в сделку — по индексу idx_deal_communications_inbox, без перебора ленты
test('принятие заявки: звонки и сообщения заявки — по индексу', async () => {
  const { createDb } = await import('../server/db.js');
  const accept = await import('../server/comms/accept.js');
  const db = createDb(':memory:');
  const params = { lead: 1, deal: 1, contact: 1 };
  for (const name of ['LEAD_PEER_SQL', 'LEAD_PEERS_SQL', 'MOVE_TO_DEAL_SQL']) {
    const sql = accept[name];
    const used = Object.fromEntries([...sql.matchAll(/@(\w+)/g)].map(([, key]) => [key, params[key]]));
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(used)
      .map(row => row.detail);
    assert.ok(
      plan.some(line =>
        /^SEARCH deal_communications USING (COVERING )?INDEX idx_deal_communications_inbox \(inbox_lead_id=\?\)/.test(
          line,
        ),
      ),
      `${name}: ${plan.join(' | ')}`,
    );
    assert.ok(!plan.some(line => /^SCAN /.test(line)), `${name}: ${plan.join(' | ')}`);
  }
  db.close();
});

// запись звонка и вложения сервиса: строка ленты — по первичному ключу
test('запись звонка и вложения: строка ленты — по первичному ключу', async () => {
  const { createDb } = await import('../server/db.js');
  const { ROW_SQL } = await import('../server/comms/recording.js');
  const db = createDb(':memory:');
  const plan = db
    .prepare('EXPLAIN QUERY PLAN ' + ROW_SQL)
    .all({ id: 1 })
    .map(row => row.detail);
  assert.ok(
    plan.some(line => /^SEARCH deal_communications USING INTEGER PRIMARY KEY/.test(line)),
    plan.join(' | '),
  );
  assert.ok(!plan.some(line => /^SCAN /.test(line)), plan.join(' | '));
  db.close();
});

// «Позвонить» и «Написать»: получатель из сделки, сообщение для ответа,
// файл подписанной ссылки и доставки события — по индексам. Перебор допустим только у маленьких таблиц подключений
// и адресов вебхуков (их единицы, не больше 20 адресов)
test('действия из CRM: получатель, ответ и доставки события — по индексам', async () => {
  const { createDb } = await import('../server/db.js');
  const actions = await import('../server/comms/actions.js');
  const queue = await import('../server/integrations/webhook-queue.js');
  const db = createDb(':memory:');
  const params = {
    deal: 1,
    peer: '@ivan',
    link: 1,
    channel: 'telegram',
    contact: 1,
    id: 1,
    event: 1,
    endpoint: 1,
    now: 1,
    key: 'AAAAAAAAAAAAAAAAAAAAAA',
  };
  const expected = {
    DEAL_CONTACTS_SQL: [
      /^SEARCH dc USING (COVERING )?INDEX sqlite_autoindex_deal_contacts_1 \(deal_id=\?\)/,
      /^SEARCH c USING INTEGER PRIMARY KEY/,
    ],
    DEAL_PEER_SQL: [/^SEARCH deal_communications USING INDEX idx_deal_communications_deal \(deal_id=\?\)/],
    DEAL_CHANNEL_PEER_SQL: [
      /^SEARCH cp USING (COVERING )?INDEX sqlite_autoindex_channel_peers_1 \(integration_id=\? AND channel=\? AND peer=\?\)/,
      /^SEARCH dc USING (COVERING )?INDEX sqlite_autoindex_deal_contacts_1 \(deal_id=\? AND contact_id=\?\)/,
    ],
    CONTACT_PEER_SQL: [/^SEARCH channel_peers USING INDEX idx_channel_peers_contact \(contact_id=\?\)/],
    COMMUNICATION_SQL: [/^SEARCH deal_communications USING INTEGER PRIMARY KEY/],
    // «Повторить» и привязка переписки к контакту: строки разговора — по индексу разговора (deal_id,
    // conv_key, id), свежие первыми без сортировки во временном дереве
    FAILED_MESSAGE_SQL: [/^SEARCH deal_communications USING INTEGER PRIMARY KEY/],
    CONVERSATION_ROWS_SQL: [
      /^SEARCH deal_communications USING INDEX idx_deal_communications_conv \(deal_id=\? AND conv_key=\?\)/,
    ],
    LINK_PEER_SQL: [],
    LINK_ROWS_SQL: [
      /^SEARCH deal_communications USING INDEX idx_deal_communications_conv \(deal_id=\? AND conv_key=\?\)/,
    ],
    OTHER_DELIVERIES_SQL: [
      /^SEARCH d USING (COVERING )?INDEX sqlite_autoindex_webhook_deliveries_1 \(endpoint_id=\? AND event_id=\?\)/,
    ],
    EVENT_DELIVERIES_SQL: [
      /^SEARCH d USING (COVERING )?INDEX sqlite_autoindex_webhook_deliveries_1 \(endpoint_id=\? AND event_id=\?\)/,
      /^SEARCH e USING INTEGER PRIMARY KEY/,
    ],
  };
  for (const [name, patterns] of Object.entries(expected)) {
    const sql = actions[name] ?? queue[name];
    const used = Object.fromEntries([...sql.matchAll(/@(\w+)/g)].map(([, key]) => [key, params[key]]));
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(used)
      .map(row => row.detail);
    for (const pattern of patterns)
      assert.ok(
        plan.some(line => pattern.test(line)),
        `${name}: ${plan.join(' | ')}`,
      );
    // адреса вебхуков (w) — маленькая таблица; растущие таблицы — только SEARCH
    assert.ok(!plan.some(line => /^SCAN (?!w$)/.test(line)), `${name}: ${plan.join(' | ')}`);
    // переписка сделки перебирается до нужного разговора: свежие первыми прямо из индекса, без сортировки всей ленты
    if (name === 'CONVERSATION_ROWS_SQL')
      assert.ok(!plan.some(line => /TEMP B-TREE/.test(line)), `${name}: ${plan.join(' | ')}`);
  }
  db.close();
});

// почта: письмо подключения по номеру, цепочка по номеру и её размер, письмо для вложения и для ответа —
// по индексам
test('почта: письмо, цепочка, вложения и ответ — по индексам', async () => {
  const { createDb } = await import('../server/db.js');
  const mail = await import('../server/comms/mail.js');
  const files = await import('../server/comms/mail-files.js');
  const actions = await import('../server/comms/actions.js');
  const db = createDb(':memory:');
  const params = { link: 1, external: 'a@b', key: 'a@b', id: 1, deal: 1, keys: '["AAAAAAAAAAAAAAAAAAAAAA"]' };
  const expected = {
    MAIL_BY_ID_SQL: [
      /^SEARCH deal_communications USING INDEX idx_deal_communications_external \(integration_id=\? AND external_id=\?\)/,
    ],
    THREAD_ROW_SQL: [
      /^SEARCH deal_communications USING INDEX idx_deal_communications_thread \(integration_id=\? AND thread_key=\?\)/,
    ],
    // письма цепочки только этой сделки: deal_id сверяется по строкам цепочки (их единицы), поиск — по индексу
    THREAD_COUNT_SQL: [
      /^SEARCH deal_communications USING INDEX idx_deal_communications_thread \(integration_id=\? AND thread_key=\?\)/,
    ],
    // адреса переписки для ответа с правкой «Кому» и «Копии»
    THREAD_PEOPLE_SQL: [
      /^SEARCH deal_communications USING INDEX idx_deal_communications_thread \(integration_id=\? AND thread_key=\?\)/,
    ],
    // и сделка письма — тоже по первичному ключу (корзина, полировка)
    MAIL_ROW_SQL: [/^SEARCH c USING INTEGER PRIMARY KEY/, /^SEARCH d USING INTEGER PRIMARY KEY/],
    MAIL_REPLY_SQL: [/^SEARCH deal_communications USING INTEGER PRIMARY KEY/],
  };
  for (const [name, patterns] of Object.entries(expected)) {
    const sql = mail[name] ?? files[name] ?? actions[name];
    const used = Object.fromEntries([...sql.matchAll(/@(\w+)/g)].map(([, key]) => [key, params[key]]));
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(used)
      .map(row => row.detail);
    for (const pattern of patterns)
      assert.ok(
        plan.some(line => pattern.test(line)),
        `${name}: ${plan.join(' | ')}`,
      );
    assert.ok(!plan.some(line => /^SCAN (?!json_each)/.test(line)), `${name}: ${plan.join(' | ')}`);
    // свежее письмо цепочки — прямо из индекса, без сортировки
    if (name === 'THREAD_ROW_SQL') assert.ok(!plan.some(line => /TEMP B-TREE/.test(line)), plan.join(' | '));
  }
  db.close();
});

// переписка сделки страницами: последние записи карточки и страница
// «раньше» (id < before) — по индексу idx_deal_communications_deal (deal_id, id) в порядке индекса, без сортировки
// во временном B-дереве: на сделке с 5 000 сообщений запрос читает ровно страницу
test('переписка сделки страницами: SEARCH по (deal_id, id) без TEMP B-TREE', async () => {
  const { createDb } = await import('../server/db.js');
  const { COMMS_PAGE_SQL } = await import('../server/routes/deals.js');
  const db = createDb(':memory:');
  const plan = db
    .prepare('EXPLAIN QUERY PLAN ' + COMMS_PAGE_SQL)
    .all({ deal: 1, before: 100, limit: 31 })
    .map(row => row.detail);
  assert.ok(
    plan.some(line => /^SEARCH c USING INDEX idx_deal_communications_deal \(deal_id=\? AND id<\?\)/.test(line)),
    plan.join(' | '),
  );
  assert.ok(!plan.some(line => /^SCAN |TEMP B-TREE/.test(line)), plan.join(' | '));
  db.close();
});

// окно чата: страница одного разговора, его строки, есть ли
// он и «прочитано» — по индексу разговора idx_deal_communications_conv (deal_id, conv_key, id): тихий разговор в сделке
// с тысячами чужих сообщений читает только свои строки. Разговоры сделки — группы по conv_key в порядке того же
// индекса, без временного дерева. Новые на карточках воронки — по частичному индексу idx_deal_communications_unseen;
// последние сообщения разговоров и шапка окна — по первичным ключам; собеседники контактов — по индексу контакта
test('окно чата: разговор, разговоры сделки, новые и «прочитано» — по индексам', async () => {
  const { createDb } = await import('../server/db.js');
  const threads = await import('../server/comms/threads.js');
  const chat = await import('../server/comms/chat.js');
  const db = createDb(':memory:');
  const params = {
    deal: 1,
    before: 100,
    limit: 51,
    key: 'AAAAAAAAAAAAAAAAAAAAAA',
    ids: '[1,2]',
    contact: 1,
    channel: 'whatsapp',
  };
  const conv = /^SEARCH (c|deal_communications) USING INDEX idx_deal_communications_conv \(deal_id=\? AND conv_key=\?/;
  const cases = [
    [
      threads.THREAD_PAGE_SQL,
      /^SEARCH c USING INDEX idx_deal_communications_conv \(deal_id=\? AND conv_key=\? AND id<\?\)/,
    ],
    [threads.CONVERSATION_ROWS_SQL, conv],
    [threads.CONVERSATION_EXISTS_SQL, conv],
    // «прочитано»: индекс разговора или частичный индекс новых сделки — оба читают единицы строк
    [
      threads.MARK_SEEN_SQL,
      /^SEARCH deal_communications USING INDEX idx_deal_communications_(conv \(deal_id=\? AND conv_key=\?\)|unseen \(deal_id=\?\))/,
    ],
    [chat.UNSEEN_CARDS_SQL, /^SEARCH deal_communications USING INDEX idx_deal_communications_unseen \(deal_id=\?\)/],
    [
      chat.CONVERSATION_GROUPS_SQL,
      /^SEARCH deal_communications USING INDEX idx_deal_communications_conv \(deal_id=\? AND conv_key>\?\)/,
    ],
    // карточка контакта: новые — по частичному индексу новых, сделка последнего сообщения — по индексу контакта
    [chat.CONTACT_UNSEEN_SQL, /^SEARCH deal_communications USING INDEX idx_deal_communications_unseen \(deal_id=\?\)/],
    [
      chat.CONTACT_LAST_DEAL_SQL,
      /^SEARCH deal_communications USING INDEX idx_deal_communications_contact \(contact_id=\?\)/,
    ],
    [chat.LAST_MESSAGES_SQL, /^SEARCH c USING INTEGER PRIMARY KEY/],
    [chat.CHAT_DEAL_SQL, /^SEARCH d USING INTEGER PRIMARY KEY/],
    [chat.CONTACT_PEERS_SQL, /^SEARCH channel_peers USING INDEX idx_channel_peers_contact \(contact_id=\?\)/],
  ];
  for (const [sql, pattern] of cases) {
    const used = Object.fromEntries([...sql.matchAll(/@(\w+)/g)].map(([, key]) => [key, params[key]]));
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(used)
      .map(row => row.detail);
    assert.ok(
      plan.some(line => pattern.test(line)),
      plan.join(' | '),
    );
    // перебирается только json_each списка номеров; растущие таблицы — SEARCH
    assert.ok(!plan.some(line => /^SCAN (?!json_each)/.test(line)), plan.join(' | '));
  }
  // страница разговора, его строки и группы разговоров идут в порядке индекса: без сортировки во временном дереве
  for (const sql of [
    threads.THREAD_PAGE_SQL,
    threads.CONVERSATION_ROWS_SQL,
    threads.CONVERSATION_EXISTS_SQL,
    chat.CONVERSATION_GROUPS_SQL,
  ]) {
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(Object.fromEntries([...sql.matchAll(/@(\w+)/g)].map(([, key]) => [key, params[key]])))
      .map(row => row.detail);
    assert.ok(!plan.some(line => /TEMP B-TREE/.test(line)), plan.join(' | '));
  }
  db.close();
});

// звонки и переписка заявки «Входящих»: страница и число — по индексу idx_deal_communications_inbox
// в порядке номера записи, без сортировки; значок источника в списке заявок — одна строка того же индекса на заявку
test('звонки заявки «Входящих»: по индексу заявки, без TEMP B-TREE', async () => {
  const { createDb } = await import('../server/db.js');
  const inbox = await import('../server/routes/inbox.js');
  const db = createDb(':memory:');
  const planOf = (sql, params) =>
    db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(params)
      .map(row => row.detail);
  for (const [sql, params] of [
    [inbox.LEAD_COMMS_SQL, { lead: 1, limit: 100, offset: 0 }],
    [inbox.LEAD_COMMS_COUNT_SQL, { lead: 1 }],
    [`SELECT ${inbox.LEAD_COMMS_SOURCE_SQL} s FROM inbox_leads l WHERE l.id=@lead`, { lead: 1 }],
  ]) {
    const plan = planOf(sql, params);
    assert.ok(
      plan.some(line =>
        /^SEARCH (c|deal_communications) USING (COVERING )?INDEX idx_deal_communications_inbox/.test(line),
      ),
      plan.join(' | '),
    );
    assert.ok(!plan.some(line => /^SCAN (c|deal_communications)\b|TEMP B-TREE/.test(line)), plan.join(' | '));
  }
  db.close();
});

// пометка «много звонков подряд»: последняя заявка подключения — по первичному ключу (номер помнит память процесса)
test('переполнение заявок подключения: последняя заявка — по первичному ключу', async () => {
  const { createDb } = await import('../server/db.js');
  const { FLOOD_LEAD_SQL } = await import('../server/comms/resolve.js');
  const db = createDb(':memory:');
  const plan = db
    .prepare('EXPLAIN QUERY PLAN ' + FLOOD_LEAD_SQL)
    .all({ id: 1, mark: 'x' })
    .map(row => row.detail);
  assert.ok(
    plan.some(line => /^SEARCH inbox_leads USING INTEGER PRIMARY KEY/.test(line)),
    plan.join(' | '),
  );
  assert.ok(!plan.some(line => /^SCAN /.test(line)), plan.join(' | '));
  db.close();
});

// журнал действий за период: звонки и сообщения — по индексу времени записи
// idx_deal_communications_created, а не перебором всей переписки. На 2 млн сообщений перебор стоил 1,1 с на машине разработчика
// (около 14 с на боевом ядре); журнал стоит в SKIP обхода (поток отчётов), поэтому план проверяется здесь
test('журнал за период: переписка — по индексу времени, без перебора', async () => {
  const { createDb } = await import('../server/db.js');
  const { journalQuery } = await import('../server/journal.js');
  const db = createDb(':memory:');
  db.function('contains_search', () => 0);
  const jq = journalQuery(
    { from: '2026-12-01', to: '2026-12-07' },
    { scope: { where: '1', params: {}, userIds: null } },
  );
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN SELECT j.key ${jq.from} WHERE ${jq.where} ORDER BY j.created_at DESC LIMIT 100`)
    .all(jq.params)
    .map(row => row.detail);
  assert.ok(
    plan.some(line =>
      /^SEARCH c USING INDEX idx_deal_communications_created \(created_at>\? AND created_at<\?\)/.test(line),
    ),
    plan.join(' | '),
  );
  assert.ok(!plan.some(line => /^SCAN c$/.test(line)), plan.join(' | '));
  db.close();
});

// переписка сделок в отчётах скорости реакции: записи — подряд по сделке, в порядке индекса
// idx_deal_communications (deal_id, created_at), без сортировки всех строк во временном B-дереве. Отчёты берут записи
// по сделке, поэтому ответ тот же: записи каждой сделки совпадают с прежним запросом (ORDER BY created_at,id),
// и при равном времени — по номеру
test('отчёты: переписка сделок — по индексу сделки без TEMP B-TREE, записи сделки как прежде', async () => {
  const { createDb } = await import('../server/db.js');
  const { REPORT_COMMS_SQL } = await import('../server/report-rules.js');
  const db = createDb(':memory:');
  const sql = REPORT_COMMS_SQL.replace('@IDS', 'SELECT value FROM json_each(@ids)');
  const plan = db
    .prepare('EXPLAIN QUERY PLAN ' + sql)
    .all({ ids: '[1,2]' })
    .map(row => row.detail);
  assert.ok(
    plan.some(line => /^SEARCH deal_communications USING INDEX idx_deal_communications \(deal_id=\?\)/.test(line)),
    plan.join(' | '),
  );
  assert.ok(!plan.some(line => /^SCAN deal_communications|TEMP B-TREE/.test(line)), plan.join(' | '));

  // три сделки вперемешку, одинаковое время у части записей — порядок внутри сделки как у прежнего запроса
  // автор правки (created_by) база берёт из текущего входа процесса — после обхода маршрутов это сотрудник другой
  // базы; связи здесь не проверяются, тест про порядок строк
  db.pragma('foreign_keys = OFF');
  const stage = db.prepare('SELECT id FROM stages ORDER BY id LIMIT 1').pluck().get();
  const user = 1;
  const deals = [1, 2, 3].map(
    () => db.prepare("INSERT INTO deals (name,stage_id) VALUES ('С',?)").run(stage).lastInsertRowid,
  );
  const add = db.prepare(
    "INSERT INTO deal_communications (deal_id,kind,direction,body,user_id,created_at) VALUES (?,'message',?,'',?,?)",
  );
  for (let i = 0; i < 60; i++)
    add.run(
      deals[[2, 0, 1][i % 3]],
      i % 2 ? 'incoming' : 'outgoing',
      i % 4 ? user : null,
      `2026-12-0${1 + ((i * 7) % 5)}T10:00:0${i % 3}.000Z`,
    );
  const byDeal = rows => {
    const groups = {};
    for (const row of rows) (groups[row.deal_id] ||= []).push(row);
    return groups;
  };
  const params = { ids: JSON.stringify([deals[2], deals[0], deals[1]]) };
  const before = db
    .prepare(
      'SELECT deal_id,direction,user_id,created_at FROM deal_communications WHERE deal_id IN (SELECT value FROM json_each(@ids)) ORDER BY created_at,id',
    )
    .all(params);
  assert.deepEqual(byDeal(db.prepare(sql).all(params)), byDeal(before));
  db.close();
});

// звонки и переписка для агента: по сделке и заявке — страницы по номеру записи
// на индексах (deal_id, id) и (inbox_lead_id), по контакту и за период — по времени записи на индексах (contact_id,
// created_at) и (created_at); всё в порядке индекса, без временного дерева. Видимость строк — подзапросы по первичным
// ключам сделки и заявки: и у «все сделки», и у «только свои» с назначенными воронками
test('переписка для агента: сделка, заявка, контакт и период — по индексам, без TEMP B-TREE', async () => {
  const { createDb } = await import('../server/db.js');
  const { commsListSql, periodScanSql, COMMS_BY_IDS_SQL, COMMS_CURSOR_SQL } = await import('../server/comms/list.js');
  const { commsSqlFor } = await import('../server/access/policy.js');
  const db = createDb(':memory:');
  const see = { contactDetails: true, files: true, notes: true };
  const views = [
    { me: 1, deals: 'all', team: '[]', pipes: null, base: true, see, hiddenFields: [], guest: false },
    { me: 1, deals: 'own', team: '[]', pipes: '[1]', base: false, see, hiddenFields: [], guest: false },
  ];
  const expected = {
    lead: /^SEARCH c USING INDEX idx_deal_communications_deal \(deal_id=\? AND id<\?\)/,
    unsorted: /^SEARCH c USING INDEX idx_deal_communications_inbox \(inbox_lead_id=\? AND (rowid|id)<\?\)/,
    contact: /^SEARCH c USING INDEX idx_deal_communications_contact \(contact_id=\? AND created_at[<>]/,
    period: /^SEARCH c USING INDEX idx_deal_communications_created \(created_at>\? AND created_at<\?\)/,
  };
  for (const vis of views)
    for (const inbox of [true, false])
      for (const [mode, pattern] of Object.entries(expected))
        for (const filters of [{}, { from: true, to: true, kind: true }]) {
          if (mode === 'period' && !filters.from) continue;
          // по сделке и заявке видимость записи маршрут проверяет до запроса (seeDeal, seeInboxComms): без условия на строку;
          // за период видимость — столбец чтения с пределом строк (scanPeriod)
          const scope = mode === 'lead' || mode === 'unsorted' ? null : commsSqlFor(vis, inbox, 'c');
          const { sql, params } =
            mode === 'period' ? periodScanSql(scope, filters) : commsListSql(mode, filters, scope);
          const values = {
            ...params,
            target: 1,
            before: 100,
            at: '2026-12-01 10:00:00',
            from: '2026-11-01 00:00:00',
            to: '2026-12-01 00:00:00',
            kind: 'call',
            limit: 51,
            scan: 5000,
          };
          const used = Object.fromEntries([...sql.matchAll(/@(\w+)/g)].map(([, key]) => [key, values[key]]));
          const plan = db
            .prepare('EXPLAIN QUERY PLAN ' + sql)
            .all(used)
            .map(row => row.detail);
          const label = `${mode} ${vis.deals} inbox=${inbox} ${JSON.stringify(filters)}: ${plan.join(' | ')}`;
          assert.ok(
            plan.some(line => pattern.test(line)),
            label,
          );
          // перебор только маленьких таблиц (этапы воронок в условии видимости) и списка номеров
          assert.ok(!plan.some(line => /^SCAN (?!json_each|st$)|TEMP B-TREE/.test(line)), label);
        }
  // курсор страницы по времени и строки найденной страницы за период: по первичному ключу
  for (const [sql, params] of [
    [COMMS_CURSOR_SQL, { before: 1 }],
    [COMMS_BY_IDS_SQL, { ids: '[1,2]' }],
  ]) {
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(params)
      .map(row => row.detail);
    assert.ok(
      plan.some(line => /^SEARCH c USING INTEGER PRIMARY KEY/.test(line)),
      plan.join(' | '),
    );
    assert.ok(!plan.some(line => /^SCAN (?!json_each)|TEMP B-TREE/.test(line)), plan.join(' | '));
  }
  db.close();
});

// ответы на сообщения (финальная проверка, C1): reply_to_id ссылается на ту же таблицу с ON DELETE SET NULL. Удаление
// строки переписки (корзина сделок, «Удалить навсегда», отмена) ищет ответы на неё — без индекса это перебор всей
// переписки на каждую удалённую строку: 727 мс на сделку с 10 сообщениями при 2 млн строк на машине разработчика, с индексом 0 мс.
// План проверки внешнего ключа EXPLAIN QUERY PLAN не показывает, поэтому сторож смотрит байт-код удаления: поиск
// ответов открывает частичный индекс idx_deal_communications_reply
test('удаление переписки и подключения: ссылки reply_to_id и integration_id — по индексам', async () => {
  const { createDb } = await import('../server/db.js');
  const db = createDb(':memory:');
  const names = Object.fromEntries(
    db
      .prepare("SELECT rootpage,name FROM sqlite_master WHERE tbl_name='deal_communications' AND rootpage>0")
      .raw()
      .all(),
  );
  const opened = sql =>
    db
      .prepare('EXPLAIN ' + sql)
      .all(1)
      .filter(row => row.opcode === 'OpenRead')
      .map(row => names[row.p2]);
  for (const sql of ['DELETE FROM deal_communications WHERE id=?', 'DELETE FROM deals WHERE id=?'])
    assert.ok(opened(sql).includes('idx_deal_communications_reply'), `${sql}: ${opened(sql).join(', ')}`);
  // M1: удаление подключения без переписки ищет его строки (integration_id ... ON DELETE SET NULL) по частичному индексу
  const link = 'DELETE FROM integration_links WHERE id=?';
  assert.ok(opened(link).includes('idx_deal_communications_link'), `${link}: ${opened(link).join(', ')}`);
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT id FROM deal_communications WHERE reply_to_id=?')
    .all(1)
    .map(row => row.detail);
  assert.ok(
    plan.some(line => /^SEARCH deal_communications USING (COVERING )?INDEX idx_deal_communications_reply/.test(line)),
    plan.join(' | '),
  );
  db.close();
});
