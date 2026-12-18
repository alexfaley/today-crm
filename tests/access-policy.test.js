// Политика доступа (server/access/policy.js): права по коду, видимость сделок, владелец, вход по роли.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { ALL_RIGHTS } from '../server/access/catalog.js';
import { accessFor, can, dealScopeSql, dealSqlFor, isOwner } from '../server/access/policy.js';
import { cookieClient, openServer } from './api-harness.mjs';

const staff = (over = {}) => ({
  id: 7,
  role_id: 2,
  kind: 'staff',
  rights_json: '["deals.edit"]',
  deal_scope: 'own',
  pipeline_scope: 'all',
  group_id: null,
  updated_at: 1,
  ...over,
});

test('политика: право по коду, видимость «свои», владелец, неизвестный код', () => {
  const req = { access: accessFor(staff()) };
  assert.equal(can(req, 'deals.edit'), true);
  assert.equal(can(req, 'deals.delete'), false);
  assert.throws(() => can(req, 'deal.edit'));
  assert.deepEqual(dealScopeSql(req), { sql: 'd.owner_id=@me', params: { me: 7 } });
  assert.equal(isOwner(req), false);
});

test('политика: опечатка в коде права — громкая ошибка с кодом в тексте', () => {
  const req = { access: accessFor(staff()) };
  assert.throws(() => can(req, 'deals.edti'), { message: 'Неизвестное право: deals.edti' });
  assert.throws(() => can(req, undefined), /Неизвестное право/);
});

test('политика: владелец получает все права и все сделки, что бы ни лежало в роли', () => {
  const req = { access: accessFor(staff({ kind: 'owner', rights_json: '[]', deal_scope: 'own', role_id: 1 })) };
  assert.equal(isOwner(req), true);
  for (const code of ALL_RIGHTS) assert.equal(can(req, code), true, code);
  assert.deepEqual(dealScopeSql(req), { sql: '1', params: {} });
  assert.deepEqual(dealScopeSql({ access: accessFor(staff({ deal_scope: 'all', role_id: 3 })) }), {
    sql: '1',
    params: {},
  });
});

test('политика: без доступа, с чужим кодом в роли и с битым JSON — запрещено', () => {
  assert.equal(can({}, 'deals.edit'), false);
  const odd = { access: accessFor(staff({ role_id: 40, rights_json: '["deals.edit","deals.fly"]' })) };
  assert.equal(can(odd, 'deals.edit'), true);
  assert.deepEqual([...odd.access.rights], ['deals.edit']);
  const broken = { access: accessFor(staff({ role_id: 41, rights_json: '{не json' })) };
  assert.equal(broken.access.rights.size, 0);
});

test('политика: разбор прав кешируется по роли и времени правки, правка роли видна сразу', () => {
  const a = accessFor(staff({ role_id: 50, updated_at: 10 }));
  const b = accessFor(staff({ id: 8, role_id: 50, updated_at: 10 }));
  assert.equal(a.rights, b.rights);
  const edited = accessFor(staff({ role_id: 50, updated_at: 11, rights_json: '["deals.delete"]' }));
  assert.equal(edited.rights.has('deals.delete'), true);
  assert.equal(edited.rights.has('deals.edit'), false);
  // две правки роли за одну секунду: тот же updated_at, другое содержимое — действуют новые права
  const sameSecond = accessFor(staff({ role_id: 50, updated_at: 11, rights_json: '["deals.create"]' }));
  assert.equal(sameSecond.rights.has('deals.create'), true);
  assert.equal(sameSecond.rights.has('deals.delete'), false);
});

test('политика: гостевая роль — только права «можно гостю» и только назначенные воронки', () => {
  const guest = {
    access: accessFor(
      staff({
        kind: 'guest',
        role_id: 70,
        deal_scope: 'all',
        pipeline_scope: 'all',
        rights_json: '["deals.delete","section.base","see.files","reports.ceo"]',
      }),
    ),
  };
  assert.equal(can(guest, 'deals.delete'), false);
  assert.equal(can(guest, 'section.base'), false);
  assert.equal(can(guest, 'see.files'), true);
  assert.equal(can(guest, 'reports.ceo'), true);
  assert.equal(guest.access.pipelineScope, 'assigned');
});

// назначенные воронки (сами сделки — tests/access-scope.test.js): условие по этапам назначенных воронок
test('политика: «только назначенные воронки» — сделки этапов назначенных воронок, с охватом владельца — пересечение', () => {
  const vis = { me: 7, deals: 'all', team: '[]', pipes: '[3]', base: false, see: {}, hiddenFields: [] };
  const pipes =
    't.stage_id IN (SELECT st.id FROM stages st WHERE st.pipeline_id IN (SELECT value FROM json_each(@scopePipes)))';
  assert.deepEqual(dealSqlFor(vis, 't'), { sql: pipes, params: { scopePipes: '[3]' } });
  assert.deepEqual(dealSqlFor({ ...vis, deals: 'own' }, 't'), {
    sql: `(t.owner_id=@me AND ${pipes})`,
    params: { me: 7, scopePipes: '[3]' },
  });
  assert.throws(() => dealSqlFor(vis, 'd; DROP TABLE deals'));
  assert.throws(() => dealScopeSql({ access: accessFor(staff({ role_id: 61 })) }, 'd; DROP TABLE deals'));
});

test('вход и видимость на сервере: роль, отдел, отключённые, срок доступа, поля роли', async () => {
  const { db, base, close } = await openServer('policy');
  const request = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  const core = await import('../server/core.js');
  const policy = await import('../server/access/policy.js');
  const nowSec = () => Math.floor(Date.now() / 1000);
  const roleOf = id => db.prepare('SELECT role_id FROM users WHERE id=?').get(id).role_id;
  try {
    const owner = await request('/setup', 'POST', {
      name: 'Admin',
      email: 'admin@example.test',
      password: 'passphrase-for-tests',
    });
    const adminCookie = request.cookie;
    const me = await request('/me');
    // прежних полей (role, *_access, permissions) нет: браузер читает роль и права
    assert.equal(me.role_kind, 'owner');
    assert.equal(me.deal_scope, 'all');
    assert.equal(me.role, undefined);
    assert.equal(me.permissions, undefined);

    const member = await request(
      '/users',
      'POST',
      {
        name: 'Менеджер',
        email: 'member@example.test',
        password: 'member-password',
        role_id: roleForOld(db, { role: 'member' }),
      },
      201,
    );
    // роль, перенесённая из прежних полей (права задаёт только роль): сервер читает только роль
    await request(`/users/${member.id}`, 'PATCH', {
      role_id: roleForOld(db, {
        role: 'member',
        deal_access: 'own',
        contact_access: 'own',
        company_access: 'own',
        permissions_json: JSON.stringify({ deal: { delete: false }, task: { delete: false } }),
      }),
    });
    const login = await request('/login', 'POST', { email: 'member@example.test', password: 'member-password' });
    const memberCookie = request.cookie;
    const view = await request('/me');
    for (const user of [login, view]) {
      assert.equal(user.role_kind, 'staff');
      assert.equal(user.deal_scope, 'own');
      assert.ok(!user.rights.includes('section.base'));
      assert.ok(!user.rights.includes('deals.delete'));
      assert.ok(!user.rights.includes('tasks.delete'));
      assert.ok(user.rights.includes('deals.edit'));
      for (const key of ['role', 'deal_access', 'task_access', 'contact_access', 'company_access', 'permissions'])
        assert.equal(user[key], undefined, key);
      assert.equal(user.password_hash, undefined);
    }
    await request('/settings', 'PATCH', { name: 'Нельзя' }, 403);

    // ошибки входа одинаковые: отключённый и с вышедшим сроком не отличить от неверного пароля
    const wrong = await request('/login', 'POST', { email: 'member@example.test', password: 'wrong-password' }, 401);
    db.prepare('UPDATE users SET disabled_at=? WHERE id=?').run(nowSec(), member.id);
    request.cookie = memberCookie;
    await request('/me', 'GET', null, 401);
    assert.deepEqual(
      await request('/login', 'POST', { email: 'member@example.test', password: 'member-password' }, 401),
      wrong,
    );
    db.prepare('UPDATE users SET disabled_at=NULL, access_until=? WHERE id=?').run(nowSec() - 1, member.id);
    request.cookie = memberCookie;
    await request('/me', 'GET', null, 401);
    assert.deepEqual(
      await request('/login', 'POST', { email: 'member@example.test', password: 'member-password' }, 401),
      wrong,
    );
    db.prepare('UPDATE users SET access_until=? WHERE id=?').run(nowSec() + 3600, member.id);
    request.cookie = memberCookie;
    await request('/me');
    await request('/login', 'POST', { email: 'member@example.test', password: 'member-password' });

    // сотрудник без роли (голая вставка мимо маршрутов) не входит и не проходит по сессии: по умолчанию закрыто
    const raw = Number(
      db
        .prepare('INSERT INTO users (name,email,password_hash) VALUES (?,?,?)')
        .run('Сырой', 'raw@example.test', core.hashPassword('raw-password-1')).lastInsertRowid,
    );
    const token = randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)').run(
      createHash('sha256').update(token).digest('hex'),
      raw,
      Date.now() + 6e5,
    );
    request.cookie = `${core.SESSION_COOKIE}=${token}`;
    await request('/me', 'GET', null, 401);
    await request('/deals?pipeline_id=any', 'GET', null, 401);
    request.cookie = '';
    assert.deepEqual(
      await request('/login', 'POST', { email: 'raw@example.test', password: 'raw-password-1' }, 401),
      wrong,
    );
    assert.equal(roleOf(raw), null, 'вход не назначает роль');

    // отдел: руководитель видит сделки сотрудников своего отдела, в том числе отключённых (переназначает их),
    // без отдела — только свои
    const group = db.prepare("INSERT INTO user_groups (name) VALUES ('Продажи')").run().lastInsertRowid;
    const other = db.prepare("INSERT INTO user_groups (name) VALUES ('Склад')").run().lastInsertRowid;
    const lead = db.prepare("SELECT * FROM roles WHERE builtin='lead'").get();
    const addUser = (email, groupId, extra = '') =>
      Number(
        db
          .prepare(
            `INSERT INTO users (name,email,password_hash,role_id,group_id${extra ? ',' + extra : ''}) VALUES (?,?,'x',?,?${extra ? ',?' : ''})`,
          )
          .run(...[email, email, lead.id, groupId, ...(extra ? [nowSec()] : [])]).lastInsertRowid,
      );
    const boss = addUser('boss@example.test', group);
    const mate = addUser('mate@example.test', group);
    const gone = addUser('gone@example.test', group, 'disabled_at');
    const stranger = addUser('stranger@example.test', other);
    const loner = addUser('loner@example.test', null);
    const stage = db.prepare("SELECT id FROM stages WHERE kind='active' ORDER BY id LIMIT 1").get().id;
    const deal = ownerId =>
      Number(
        db.prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)').run('Сделка', stage, ownerId)
          .lastInsertRowid,
      );
    const deals = {
      boss: deal(boss),
      mate: deal(mate),
      gone: deal(gone),
      stranger: deal(stranger),
      loner: deal(loner),
    };
    const reqFor = id => {
      const row = db
        .prepare(
          'SELECT u.id,u.role_id,u.group_id,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=?',
        )
        .get(id);
      return { user: { id }, access: policy.accessFor(row) };
    };
    const visible = req => {
      const { sql, params } = policy.dealScopeSql(req);
      return new Set(
        db
          .prepare(`SELECT d.id FROM deals d WHERE d.deleted_at IS NULL AND ${sql}`)
          .all(params)
          .map(r => r.id),
      );
    };
    const bossSees = visible(reqFor(boss));
    assert.ok(bossSees.has(deals.boss) && bossSees.has(deals.mate) && bossSees.has(deals.gone));
    assert.ok(!bossSees.has(deals.stranger) && !bossSees.has(deals.loner));
    assert.deepEqual([...visible(reqFor(loner))], [deals.loner]);
    assert.deepEqual(policy.dealScopeSql(reqFor(loner)), { sql: 'd.owner_id=@me', params: { me: loner } });
    assert.equal(policy.seeDeal(reqFor(boss), deals.mate), true);
    assert.equal(policy.seeDeal(reqFor(boss), deals.stranger), false);
    // отдел видит не все сделки (старые булевы помощники ownDeals/ownTasks удалены)
    assert.equal(policy.seesAllDeals(reqFor(boss)), false);

    // права — только по роли (прежние обёртки core.js allowed и requirePermission удалены)
    const asMember = reqFor(member.id);
    assert.equal(policy.can(asMember, 'deals.edit'), true);
    assert.equal(policy.can(asMember, 'deals.delete'), false);
    assert.equal(core.allowed, undefined);
    assert.equal(core.requirePermission, undefined);
    assert.equal(policy.can(asMember, 'section.base'), false);
    assert.equal(policy.mayRescheduleTask(asMember, { owner_id: member.id }), true);
    assert.equal(policy.mayRescheduleTask(asMember, { owner_id: owner.id }), false);
    assert.equal(policy.mayRescheduleTask(reqFor(owner.id), { owner_id: member.id }), true);
    assert.equal(core.dealAllowed(asMember, deals.boss), false);
    assert.equal(core.dealAllowed(reqFor(owner.id), deals.boss), true);
    // задача — по номеру (условие видимости задач в SQL); без сделки видна только назначенная мне
    const looseTask = ownerId =>
      Number(db.prepare('INSERT INTO tasks (title,owner_id) VALUES (?,?)').run('Задача', ownerId).lastInsertRowid);
    assert.equal(policy.seeTask(asMember, { id: looseTask(member.id) }), true);
    assert.equal(policy.seeTask(asMember, { id: looseTask(owner.id) }), false);
    // внутренний запрос без auth ({ user: { id } }) берёт роль сотрудника из базы; неизвестный — закрыт
    assert.equal(policy.seesAllDeals({ user: { id: member.id } }), false);
    assert.equal(policy.seesAllDeals({ user: { id: owner.id } }), true);
    assert.equal(policy.seesAllDeals({ user: { id: 999999, role: 'admin' } }), false);
    assert.equal(policy.can({ user: { id: gone } }, 'deals.edit'), false);
    assert.equal(policy.can({ access: policy.INTEGRATION_ACCESS }, 'deals.export'), true);

    // последнего администратора по роли не понизить
    request.cookie = adminCookie;
    await request(`/users/${owner.id}`, 'PATCH', { role_id: roleForOld(db, { role: 'member' }) }, 409);
  } finally {
    await close();
  }
});
