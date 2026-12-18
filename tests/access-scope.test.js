// Видимость роли: отдел, назначенные воронки
// (user_pipelines), видимость запроса одним простым объектом (visibilityOf) для основного потока и потоков.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb } from '../server/db.js';
import {
  accessFor,
  dealScopeSql,
  dealSqlFor,
  entityIdsSql,
  entityIdsSqlFor,
  entityScopeSql,
  entitySqlFor,
  leadScopeSql,
  leadSqlFor,
  mayAssignOwner,
  mayOwnEntity,
  mayViewPerson,
  ownerDeniedText,
  pipelineSqlFor,
  seeDeal,
  seeEntity,
  seeLead,
  seePipeline,
  seeRecord,
  seeStage,
  seeTask,
  seesAllDeals,
  taskScopeSql,
  taskSqlFor,
  usePolicyDb,
  visibilityOf,
} from '../server/access/policy.js';

const db = createDb(':memory:');
usePolicyDb(db);
const nowSec = () => Math.floor(Date.now() / 1000);
const group = name => Number(db.prepare('INSERT INTO user_groups (name) VALUES (?)').run(name).lastInsertRowid);
const G1 = group('Отдел 1'),
  G2 = group('Отдел 2');
const user = (email, groupId, disabled = false) =>
  Number(
    db
      .prepare('INSERT INTO users (name,email,password_hash,group_id,disabled_at) VALUES (?,?,?,?,?)')
      .run(email, email, 'x', groupId, disabled ? nowSec() : null).lastInsertRowid,
  );
const A = user('a@scope.test', G1),
  K = user('k@scope.test', G1, true),
  B = user('b@scope.test', G2),
  V = user('v@scope.test', null);
const pipeline = name => {
  const id = Number(db.prepare('INSERT INTO pipelines (name) VALUES (?)').run(name).lastInsertRowid);
  db.prepare("INSERT INTO stages (pipeline_id,name,kind) VALUES (?,'Новые','active')").run(id);
  return id;
};
const P1 = pipeline('P1'),
  P2 = pipeline('P2');
const stageOf = p => db.prepare('SELECT id FROM stages WHERE pipeline_id=? ORDER BY id LIMIT 1').pluck().get(p);
const deal = (owner, p) =>
  Number(
    db.prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)').run('Сделка', stageOf(p), owner)
      .lastInsertRowid,
  );
const dealA = deal(A, P1),
  dealK = deal(K, P1),
  dealB = deal(B, P1),
  dealV = deal(V, P1),
  dealB2 = deal(B, P2);

let roleSeq = 100;
// запрос сотрудника с ролью из полей over (видимость, права); роль каждый раз новая — кеш прав не мешает
const as = (id, over = {}) => {
  const row = db.prepare('SELECT id,group_id FROM users WHERE id=?').get(id);
  return {
    access: accessFor({
      ...row,
      role_id: roleSeq++,
      kind: 'staff',
      rights_json: '[]',
      deal_scope: 'own',
      pipeline_scope: 'all',
      updated_at: 1,
      ...over,
    }),
  };
};
const assign = (id, pipes) => {
  db.prepare('DELETE FROM user_pipelines WHERE user_id=?').run(id);
  for (const p of pipes) db.prepare('INSERT INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)').run(id, p);
};
const dealIds = req => {
  const { sql, params } = dealScopeSql(req, 'd');
  return db.prepare(`SELECT d.id FROM deals d WHERE d.deleted_at IS NULL AND ${sql} ORDER BY d.id`).pluck().all(params);
};

test('отдел: видны сделки отдела, в том числе отключённого сотрудника; без отдела — только свои', () => {
  assert.deepEqual(dealIds(as(A, { deal_scope: 'group' })), [dealA, dealK]);
  assert.deepEqual(dealIds(as(V, { deal_scope: 'group' })), [dealV]);
  // сотрудник с вышедшим сроком доступа — тоже в отделе
  db.prepare('UPDATE users SET access_until=? WHERE id=?').run(nowSec() - 10, A);
  assert.deepEqual(dealIds(as(K, { deal_scope: 'group' })), [dealA, dealK]);
  db.prepare('UPDATE users SET access_until=NULL WHERE id=?').run(A);
  assert.deepEqual(dealIds(as(B, { deal_scope: 'own' })), [dealB, dealB2]);
  assert.deepEqual(dealIds(as(B, { deal_scope: 'all' })), [dealA, dealK, dealB, dealV, dealB2]);
});

test('назначенные воронки: только их сделки; ничего не назначено — ни одной; с отделом — пересечение', () => {
  assign(A, [P2]);
  assert.deepEqual(dealIds(as(A, { deal_scope: 'all', pipeline_scope: 'assigned' })), [dealB2]);
  assert.deepEqual(dealIds(as(A, { deal_scope: 'group', pipeline_scope: 'assigned' })), []);
  assert.deepEqual(dealIds(as(V, { deal_scope: 'all', pipeline_scope: 'assigned' })), []);
  assert.deepEqual(dealIds(as(A, { deal_scope: 'own', pipeline_scope: 'assigned' })), []);
  // гость: воронки всегда назначенные, что бы ни лежало в роли
  assert.deepEqual(dealIds(as(A, { kind: 'guest', deal_scope: 'all', pipeline_scope: 'all' })), [dealB2]);
});

const reqA = as(A, { deal_scope: 'all', pipeline_scope: 'assigned' });
const ownerReq = as(A, { kind: 'owner', deal_scope: 'own', pipeline_scope: 'assigned' });

test('воронка и этап: невидимые и несуществующие — одинаково false', () => {
  assert.equal(seePipeline(reqA, P1), false);
  assert.equal(seePipeline(reqA, 999999), false);
  assert.equal(seeStage(reqA, stageOf(P1)), false);
  assert.equal(seePipeline(reqA, P2), true);
  assert.equal(seeStage(reqA, stageOf(P2)), true);
  assert.equal(seeStage(reqA, 999999), false);
  assert.equal(seePipeline(ownerReq, P1), true);
  assert.equal(seeStage(ownerReq, stageOf(P1)), true);
  assert.equal(seePipeline(ownerReq, 999999), false);
  assert.equal(seePipeline({}, P1), false);
  assert.equal(seeStage({}, stageOf(P1)), false);
});

test('visibilityOf: простой объект для потока; владелец видит всё', () => {
  assert.deepEqual(structuredClone(visibilityOf(reqA)), visibilityOf(reqA));
  assert.equal(visibilityOf(ownerReq).pipes, null);
  assert.equal(visibilityOf(ownerReq).deals, 'all');
  const vis = visibilityOf(reqA);
  assert.deepEqual(vis, {
    me: A,
    deals: 'all',
    team: '[]',
    pipes: JSON.stringify([P2]),
    base: false,
    see: { contactDetails: false, files: false, notes: false },
    hiddenFields: [],
    guest: false,
  });
  assert.ok(Object.isFrozen(vis) && Object.isFrozen(vis.see) && Object.isFrozen(vis.hiddenFields));
  // считается раз на запрос
  assert.equal(visibilityOf(reqA), vis);
  assert.equal(visibilityOf({}), null);
  assert.equal(visibilityOf(null), null);
});

test('visibilityOf: «отдел» без отдела — «свои»; права see и «База» из роли', () => {
  const lone = visibilityOf(as(V, { deal_scope: 'group' }));
  assert.equal(lone.deals, 'own');
  assert.equal(lone.me, V);
  const lead = visibilityOf(
    as(A, { deal_scope: 'group', rights_json: '["section.base","see.contact_details","see.files","see.notes"]' }),
  );
  assert.equal(lead.deals, 'group');
  assert.deepEqual(JSON.parse(lead.team).sort(), [A, K].sort());
  assert.equal(lead.base, true);
  assert.deepEqual(lead.see, { contactDetails: true, files: true, notes: true });
  const partial = visibilityOf(as(A, { rights_json: '["see.files"]' }));
  assert.deepEqual(partial.see, { contactDetails: false, files: true, notes: false });
});

test('dealSqlFor: чистая функция видимости — то же условие, что dealScopeSql; без видимости — ни одной', () => {
  for (const req of [reqA, ownerReq, as(A, { deal_scope: 'group', pipeline_scope: 'assigned' }), as(B)]) {
    const vis = structuredClone(visibilityOf(req));
    assert.deepEqual(dealSqlFor(vis, 't'), dealScopeSql(req, 't'));
  }
  assert.deepEqual(dealSqlFor(null), { sql: '0', params: {} });
  assert.deepEqual(dealScopeSql({}), { sql: '0', params: {} });
  assert.deepEqual(dealSqlFor({ ...visibilityOf(reqA), deals: 'чужое' }), { sql: '0', params: {} });
  assert.throws(() => dealSqlFor(visibilityOf(reqA), 'd; DROP TABLE deals'), /псевдоним/);
  // имя параметра воронок не совпадает с @pipes фильтров истории и журнала
  const { sql, params } = dealSqlFor(visibilityOf(reqA));
  assert.match(sql, /json_each\(@scopePipes\)/);
  assert.doesNotMatch(sql, /@pipes\b/);
  assert.deepEqual(Object.keys(params), ['scopePipes']);
});

test('видимость данными: без ключа воронок или с чужим значением — ни одной сделки и воронки (закрыто)', () => {
  const vis = visibilityOf(ownerReq);
  assert.equal(vis.pipes, null);
  for (const pipes of [undefined, 0, false, [], {}]) {
    const odd = { ...vis, pipes };
    assert.deepEqual(dealSqlFor(odd), { sql: '0', params: {} }, `сделки, pipes=${JSON.stringify(pipes)}`);
    assert.deepEqual(pipelineSqlFor(odd), { sql: '0', params: {} }, `воронки, pipes=${JSON.stringify(pipes)}`);
  }
  const { pipes, ...noKey } = vis;
  assert.equal(pipes, null);
  assert.deepEqual(dealSqlFor(noKey), { sql: '0', params: {} });
  assert.deepEqual(pipelineSqlFor(noKey), { sql: '0', params: {} });
  assert.deepEqual(dealSqlFor({ me: 1, deals: 'all' }), { sql: '0', params: {} });
  assert.deepEqual(pipelineSqlFor({ me: 1, deals: 'all' }), { sql: '0', params: {} });
});

test('pipelineSqlFor: все воронки — без условия; назначенные — только они', () => {
  assert.deepEqual(pipelineSqlFor(visibilityOf(ownerReq)), { sql: '1', params: {} });
  assert.deepEqual(pipelineSqlFor(null), { sql: '0', params: {} });
  const { sql, params } = pipelineSqlFor(visibilityOf(reqA), 'x');
  assert.deepEqual(db.prepare(`SELECT x.id FROM pipelines x WHERE ${sql} ORDER BY x.id`).pluck().all(params), [P2]);
  assert.throws(() => pipelineSqlFor(visibilityOf(reqA), 'p)'), /псевдоним/);
});

test('seesAllDeals: только «все» и все воронки', () => {
  assert.equal(seesAllDeals(ownerReq), true);
  assert.equal(seesAllDeals(as(B, { deal_scope: 'all' })), true);
  assert.equal(seesAllDeals(reqA), false);
  assert.equal(seesAllDeals(as(A, { deal_scope: 'group' })), false);
  assert.equal(seesAllDeals(as(A)), false);
  assert.equal(seesAllDeals({}), false);
});

test('user_pipelines: удаление воронки или сотрудника убирает назначение', () => {
  const P3 = pipeline('P3');
  const T = user('t@scope.test', null);
  assign(T, [P3, P2]);
  db.prepare('DELETE FROM pipelines WHERE id=?').run(P3);
  assert.deepEqual(db.prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=?').pluck().all(T), [P2]);
  db.prepare('DELETE FROM users WHERE id=?').run(T);
  assert.deepEqual(db.prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=?').pluck().all(T), []);
});

test('политика без базы: громкая ошибка вместо падения на null', () => {
  usePolicyDb(null);
  try {
    assert.throws(() => visibilityOf(as(A, { deal_scope: 'group' })), { message: 'Политике не передана база' });
    assert.throws(() => visibilityOf(as(A, { deal_scope: 'all', pipeline_scope: 'assigned' })), {
      message: 'Политике не передана база',
    });
    // одна сделка, контакт и компания — тот же громкий отказ, а не падение на null
    assert.throws(() => seeDeal(as(A, { deal_scope: 'all' }), dealA), { message: 'Политике не передана база' });
    assert.throws(() => seeEntity(as(A), 'contact', 1), { message: 'Политике не передана база' });
  } finally {
    usePolicyDb(db);
  }
});

// --- задачи, контакты, компании, заявки ---

const NOTES = '["see.notes"]';
const task = (owner, dealId = null) =>
  Number(
    db.prepare('INSERT INTO tasks (title,deal_id,owner_id) VALUES (?,?,?)').run('Задача', dealId, owner)
      .lastInsertRowid,
  );
// номера из набора ids, которые проходят условие видимости задач
const taskIds = (req, ids) => {
  const { sql, params } = taskScopeSql(req, 't');
  return db
    .prepare(`SELECT t.id FROM tasks t WHERE t.id IN (SELECT value FROM json_each(@ids)) AND ${sql} ORDER BY t.id`)
    .pluck()
    .all({ ...params, ids: JSON.stringify(ids) });
};

test('задачи «свои»: назначенные мне (и на невидимой сделке) и задачи видимых сделок', () => {
  const dA = deal(A, P1),
    dB = deal(B, P1),
    dTrash = deal(A, P1);
  const mineOnB = task(A, dB),
    otherOnA = task(B, dA),
    otherOnB = task(B, dB),
    otherLoose = task(B),
    mineLoose = task(A),
    otherOnTrash = task(B, dTrash);
  db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(dTrash);
  const all = [mineOnB, otherOnA, otherOnB, otherLoose, mineLoose, otherOnTrash];
  const own = as(A, { rights_json: NOTES });
  // задача на сделке в корзине видна только назначенному
  assert.deepEqual(taskIds(own, all), [mineOnB, otherOnA, mineLoose]);
  for (const id of all) assert.equal(seeTask(own, { id }), [mineOnB, otherOnA, mineLoose].includes(id), `задача ${id}`);
  assert.equal(seeTask(own, { id: 999999 }), false);
  assert.equal(seeTask(own, null), false);
  // «все» и все воронки — все задачи; владелец — тоже
  assert.deepEqual(taskScopeSql(as(A, { deal_scope: 'all', rights_json: NOTES })), { sql: '1', params: {} });
  assert.deepEqual(taskIds(ownerReq, all), all);
  // «все» при назначенных воронках: свои и задачи сделок этих воронок
  assign(A, [P2]);
  const dB2 = deal(B, P2),
    otherOnP2 = task(B, dB2);
  assert.deepEqual(
    taskIds(as(A, { deal_scope: 'all', pipeline_scope: 'assigned', rights_json: NOTES }), [...all, otherOnP2]),
    [mineOnB, mineLoose, otherOnP2],
  );
  // без see.notes — только назначенные мне, даже при «все»
  assert.deepEqual(taskIds(as(A), all), [mineOnB, mineLoose]);
  assert.deepEqual(taskIds(as(A, { deal_scope: 'all' }), all), [mineOnB, mineLoose]);
  // чистая функция: то же, что обёртка по запросу
  for (const req of [own, as(A, { deal_scope: 'group', rights_json: NOTES }), as(A), ownerReq])
    assert.deepEqual(taskSqlFor(structuredClone(visibilityOf(req)), 'x'), taskScopeSql(req, 'x'));
});

test('задачи «отдел»: назначенные отделу и задачи видимых сделок; без see.notes — только назначенные мне', () => {
  const dK = deal(K, P1),
    dB = deal(B, P1);
  const goneOnB = task(K, dB),
    otherOnK = task(B, dK),
    otherOnB = task(B, dB),
    loneLoose = task(V),
    mineOnB = task(A, dB);
  const all = [goneOnB, otherOnK, otherOnB, loneLoose, mineOnB];
  assert.deepEqual(taskIds(as(A, { deal_scope: 'group', rights_json: NOTES }), all), [goneOnB, otherOnK, mineOnB]);
  assert.deepEqual(taskIds(as(A, { deal_scope: 'group' }), all), [mineOnB]);
  // «отдел» без отдела — «свои»
  assert.deepEqual(taskIds(as(V, { deal_scope: 'group', rights_json: NOTES }), all), [loneLoose]);
});

const contact = owner =>
  Number(db.prepare('INSERT INTO contacts (name,owner_id) VALUES (?,?)').run('Контакт', owner).lastInsertRowid);
const company = owner =>
  Number(db.prepare('INSERT INTO companies (name,owner_id) VALUES (?,?)').run('Компания', owner).lastInsertRowid);
// видимые номера из набора: списком (entityIdsSql) и условием на строку (entityScopeSql)
const entityViaIds = (req, kind, ids) => {
  const table = kind === 'contact' ? 'contacts' : 'companies';
  const scope = entityIdsSql(req, kind);
  const where = scope ? `AND e.id IN (${scope.sql})` : '';
  return db
    .prepare(`SELECT e.id FROM ${table} e WHERE e.id IN (SELECT value FROM json_each(@ids)) ${where} ORDER BY e.id`)
    .pluck()
    .all({ ...(scope?.params ?? {}), ids: JSON.stringify(ids) });
};
const entityViaRow = (req, kind, ids) => {
  const table = kind === 'contact' ? 'contacts' : 'companies';
  const { sql, params } = entityScopeSql(req, kind, 'e');
  return db
    .prepare(`SELECT e.id FROM ${table} e WHERE e.id IN (SELECT value FROM json_each(@ids)) AND ${sql} ORDER BY e.id`)
    .pluck()
    .all({ ...params, ids: JSON.stringify(ids) });
};

test('контакты без «Базы»: свои и связанные с видимыми сделками; сделка в корзине связи не даёт', () => {
  const mine = contact(A),
    main = contact(B),
    linked = contact(B),
    foreign = contact(B),
    viaDept = contact(B);
  const coMine = company(A),
    coDeal = company(B),
    coForeign = company(B);
  const dA = deal(A, P1),
    dB = deal(B, P1),
    dK = deal(K, P1);
  db.prepare('UPDATE deals SET contact_id=?,company_id=? WHERE id=?').run(main, coDeal, dA);
  db.prepare('UPDATE deals SET contact_id=?,company_id=? WHERE id=?').run(foreign, coForeign, dB);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dA, linked);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dB, foreign);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dK, viaDept);
  const contacts = [mine, main, linked, foreign, viaDept],
    companies = [coMine, coDeal, coForeign];
  const own = as(A),
    dept = as(A, { deal_scope: 'group' });
  const check = (req, kind, ids, expected, what) => {
    assert.deepEqual(entityViaIds(req, kind, ids), expected, `${what}: список`);
    assert.deepEqual(entityViaRow(req, kind, ids), expected, `${what}: условие`);
    for (const id of ids) assert.equal(seeEntity(req, kind, id), expected.includes(id), `${what}: запись ${id}`);
  };
  check(own, 'contact', contacts, [mine, main, linked], 'свои, контакты');
  check(own, 'company', companies, [coMine, coDeal], 'свои, компании');
  check(dept, 'contact', contacts, [mine, main, linked, viaDept], 'отдел, контакты');
  // сделка в корзине связи не даёт
  db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id IN (?,?)').run(dA, dK);
  check(own, 'contact', contacts, [mine], 'свои, сделка в корзине');
  check(own, 'company', companies, [coMine], 'свои компании, сделка в корзине');
  check(dept, 'contact', contacts, [mine], 'отдел, сделка в корзине');
  // контакт в корзине: seeEntity — только withDeleted; само условие удаление записи не проверяет
  db.prepare('UPDATE contacts SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(mine);
  assert.equal(seeEntity(own, 'contact', mine), false);
  assert.equal(seeEntity(own, 'contact', mine, { withDeleted: true }), true);
  assert.deepEqual(entityViaIds(own, 'contact', [mine]), [mine]);
  // с «Базой» — все: списку условие не нужно (null), строке — '1'
  const base = as(A, { rights_json: '["section.base"]' });
  assert.equal(entityIdsSql(base, 'contact'), null);
  assert.equal(entityIdsSql(base, 'company'), null);
  assert.deepEqual(entityScopeSql(base, 'contact', 'c'), { sql: '1', params: {} });
  check(base, 'company', companies, companies, 'База, компании');
  // чистые функции — те же, что обёртки по запросу
  for (const req of [own, dept, base, reqA])
    for (const kind of ['contact', 'company']) {
      const vis = structuredClone(visibilityOf(req));
      assert.deepEqual(entitySqlFor(vis, kind, 'c'), entityScopeSql(req, kind, 'c'));
      assert.deepEqual(entityIdsSqlFor(vis, kind), entityIdsSql(req, kind));
    }
  // несколько условий в одном запросе: внутренние псевдонимы не пересекаются
  const c = entityScopeSql(own, 'contact', 'c'),
    co = entityScopeSql(own, 'company', 'co');
  assert.doesNotThrow(() =>
    db
      .prepare(`SELECT c.id FROM contacts c LEFT JOIN companies co ON co.id=c.company_id WHERE ${c.sql} AND ${co.sql}`)
      .all({
        ...c.params,
        ...co.params,
      }),
  );
  assert.throws(() => entitySqlFor(visibilityOf(own), 'deal', 'c'), /Неизвестный тип записи/);
  assert.throws(() => entitySqlFor(visibilityOf(own), 'contact', 'c;'), /псевдоним/);
});

const inboxLead = (p, status = 'pending', resolvedBy = null) =>
  Number(
    db
      .prepare('INSERT INTO inbox_leads (pipeline_id,title,status,resolved_by) VALUES (?,?,?,?)')
      .run(p, 'Заявка', status, resolvedBy).lastInsertRowid,
  );
const leadIds = (req, ids) => {
  const { sql, params } = leadScopeSql(req, 'l');
  return db
    .prepare(
      `SELECT l.id FROM inbox_leads l WHERE l.id IN (SELECT value FROM json_each(@ids)) AND ${sql} ORDER BY l.id`,
    )
    .pluck()
    .all({ ...params, ids: JSON.stringify(ids) });
};

test('заявки: при назначенных воронках — только их; разобранные — разобравшим из отдела', () => {
  const new1 = inboxLead(P1),
    new2 = inboxLead(P2),
    byGone = inboxLead(P1, 'rejected', K),
    byOther = inboxLead(P1, 'rejected', B),
    mine2 = inboxLead(P2, 'accepted', A);
  const all = [new1, new2, byGone, byOther, mine2];
  const check = (req, expected, what) => {
    assert.deepEqual(leadIds(req, all), expected, what);
    for (const id of all) assert.equal(seeLead(req, { id }), expected.includes(id), `${what}: заявка ${id}`);
  };
  check(as(A), [new1, new2, mine2], 'свои');
  check(as(A, { deal_scope: 'group' }), [new1, new2, byGone, mine2], 'отдел');
  check(as(A, { deal_scope: 'all' }), all, 'все');
  assign(A, [P2]);
  check(as(A, { deal_scope: 'all', pipeline_scope: 'assigned' }), [new2, mine2], 'все, назначенные воронки');
  assign(A, []);
  check(as(A, { deal_scope: 'all', pipeline_scope: 'assigned' }), [], 'ничего не назначено');
  assert.equal(seeLead(as(A), null), false);
  assert.equal(seeLead(as(A), { id: 999999 }), false);
  assert.deepEqual(leadScopeSql(ownerReq), { sql: '1', params: {} });
  const req = as(A, { deal_scope: 'group', pipeline_scope: 'assigned' });
  assert.deepEqual(leadSqlFor(structuredClone(visibilityOf(req)), 'x'), leadScopeSql(req, 'x'));
});

test('кого назначать: свои — себя; отдел — включённых своего отдела; все — любого включённого', () => {
  const own = as(A),
    lead = as(A, { deal_scope: 'group' }),
    every = as(A, { deal_scope: 'all' });
  assert.equal(mayAssignOwner(own, A), true);
  assert.equal(mayAssignOwner(own, B), false);
  assert.equal(mayAssignOwner(lead, A), true);
  assert.equal(mayAssignOwner(lead, K), false); // отключён
  assert.equal(mayAssignOwner(lead, B), false); // чужой отдел
  assert.equal(mayAssignOwner(every, B), true);
  assert.equal(mayAssignOwner(every, V), true);
  assert.equal(mayAssignOwner(every, K), false);
  assert.equal(mayAssignOwner(every, 999999), false);
  assert.equal(mayAssignOwner(every, 'x'), false);
  assert.equal(mayAssignOwner({}, A), false);
  // вышедший срок доступа — как отключённый
  db.prepare('UPDATE users SET access_until=? WHERE id=?').run(nowSec() - 10, B);
  assert.equal(mayAssignOwner(every, B), false);
  db.prepare('UPDATE users SET access_until=NULL WHERE id=?').run(B);
  // «отдел» без отдела — себя
  assert.equal(mayAssignOwner(as(V, { deal_scope: 'group' }), V), true);
  assert.equal(mayAssignOwner(as(V, { deal_scope: 'group' }), A), false);
  assert.equal(ownerDeniedText(own), 'Можно назначать только себе');
  assert.equal(ownerDeniedText(as(V, { deal_scope: 'group' })), 'Можно назначать только себе');
  assert.equal(ownerDeniedText(lead), 'Можно назначать только сотрудникам своего отдела');
  // ответственный контакта и компании: с «Базой» — любой включённый, без неё — только я
  const base = as(A, { rights_json: '["section.base"]' });
  assert.equal(mayOwnEntity(base, B), true);
  assert.equal(mayOwnEntity(base, K), false);
  assert.equal(mayOwnEntity(own, A), true);
  assert.equal(mayOwnEntity(as(A, { deal_scope: 'all' }), B), false);
  assert.equal(mayOwnEntity({}, A), false);
  // карточка сотрудника: все — любой; отдел — свой отдел, отключённые тоже; свои — я
  assert.equal(mayViewPerson(every, B), true);
  assert.equal(mayViewPerson(lead, K), true);
  assert.equal(mayViewPerson(lead, B), false);
  assert.equal(mayViewPerson(own, A), true);
  assert.equal(mayViewPerson(own, K), false);
  assert.equal(mayViewPerson({}, A), false);
});

test('seeRecord: сделка, контакт, компания, задача одной функцией; задача в корзине — только withDeleted', () => {
  const own = as(A, { rights_json: NOTES });
  const d = deal(A, P1),
    c = contact(A),
    co = company(B),
    t = task(A, d),
    tForeign = task(B);
  assert.equal(seeRecord(own, 'deal', d), true);
  assert.equal(seeRecord(own, 'deal', dealB), false);
  assert.equal(seeRecord(own, 'contact', c), true);
  assert.equal(seeRecord(own, 'company', co), false);
  assert.equal(seeRecord(own, 'task', t), true);
  assert.equal(seeRecord(own, 'task', tForeign), false);
  db.prepare('UPDATE tasks SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(t);
  assert.equal(seeRecord(own, 'task', t), false);
  assert.equal(seeRecord(own, 'task', t, { withDeleted: true }), true);
  assert.throws(() => seeRecord(own, 'pipeline', P1), /Неизвестный тип записи/);
});

test('видимость данными: задачи, контакты и заявки без видимости или с чужими значениями — закрыто', () => {
  const NONE = { sql: '0', params: {} };
  assert.deepEqual(taskSqlFor(null), NONE);
  assert.deepEqual(entitySqlFor(null, 'contact', 'c'), NONE);
  assert.deepEqual(leadSqlFor(null), NONE);
  assert.deepEqual(taskScopeSql({}), NONE);
  assert.deepEqual(entityScopeSql({}, 'company', 'co'), NONE);
  assert.deepEqual(leadScopeSql({}), NONE);
  // список без видимости — пустой набор, а не «все» (null)
  const none = entityIdsSqlFor(null, 'contact');
  assert.notEqual(none, null);
  assert.deepEqual(db.prepare(none.sql).all(none.params), []);
  assert.notEqual(entityIdsSql({}, 'company'), null);
  const vis = visibilityOf(as(A, { deal_scope: 'all', rights_json: '["see.notes","section.base"]' }));
  for (const odd of [
    { ...vis, pipes: undefined },
    { ...vis, pipes: [] },
    { ...vis, deals: 'чужое' },
    { ...vis, me: '1' },
    { ...vis, deals: 'group', team: undefined },
  ]) {
    const what = JSON.stringify(odd);
    assert.deepEqual(taskSqlFor(odd), NONE, `задачи ${what}`);
    assert.deepEqual(entitySqlFor(odd, 'contact', 'c'), NONE, `контакты ${what}`);
    assert.deepEqual(leadSqlFor(odd), NONE, `заявки ${what}`);
    const ids = entityIdsSqlFor(odd, 'contact');
    assert.notEqual(ids, null, `список ${what}`);
    assert.deepEqual(db.prepare(ids.sql).all(ids.params), [], `список ${what}`);
  }
  // «База» — только true; иное — без «Базы»
  assert.notEqual(entityIdsSqlFor({ ...vis, base: 'да' }, 'contact'), null);
  // параметры воронок — @scopePipes, @pipes не занимается
  const assigned = visibilityOf(reqA);
  for (const { sql } of [taskSqlFor(assigned), entitySqlFor(assigned, 'contact', 'c'), leadSqlFor(assigned)])
    assert.doesNotMatch(sql, /@pipes\b/);
  assert.throws(() => taskSqlFor(assigned, 't)'), /псевдоним/);
  assert.throws(() => leadSqlFor(assigned, 'l--'), /псевдоним/);
});

// --- отчёты и журнал закрыты по умолчанию ---
test('отчёты и журнал: пустой отдел — ничего, а не «без отбора»; функции отчётов без видимости — ничего', async () => {
  const { reportBounds, journalScope, INTEGRATION_VISIBILITY } = await import('../server/access/policy.js');
  const { journalQuery } = await import('../server/journal.js');
  const { computeDay } = await import('../server/report-day.js');
  const { computeCompare } = await import('../server/report-compare.js');
  const { createReportTables } = await import('../server/reports.js');
  createReportTables(db);
  // отдел без сотрудников (номер сотрудника не из базы — набор отдела пуст)
  const empty = group('Пустой отдел');
  const lonely = {
    access: accessFor({
      id: 999999,
      group_id: empty,
      role_id: roleSeq++,
      kind: 'staff',
      rights_json: JSON.stringify(['see.notes', 'reports.journal']),
      deal_scope: 'group',
      pipeline_scope: 'all',
      updated_at: 1,
    }),
  };
  assert.equal(visibilityOf(lonely).team, '[]');
  assert.equal(reportBounds(lonely, { pipelineIds: [P1], ownerIds: [] }), null, 'отчёт без людей — нет отчёта');
  assert.equal(reportBounds(lonely, { pipelineIds: [P1], ownerIds: [A, B] }), null);
  const scope = journalScope(lonely);
  assert.deepEqual(scope, { userIds: [], where: '0', params: {} });
  // журнал: пустой список людей — ни одной строки, даже при открытом условии записей
  db.prepare("INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,'Правка')").run(dealA, A);
  const count = jq => db.prepare(`SELECT count(*) FROM (SELECT 1 ${jq.from} WHERE ${jq.where})`).pluck().get(jq.params);
  // без scope — ошибка, а не «все строки» (закрыто по умолчанию)
  const { journalPage, journalSummary } = await import('../server/journal.js');
  assert.throws(() => journalQuery({}, {}), /видимост/);
  assert.throws(() => journalQuery({}), /видимост/);
  assert.throws(() => journalQuery({}, { scope: null }), /видимост/);
  assert.throws(() => journalPage(db, {}, { page: { limit: 10, offset: 0 }, vis: INTEGRATION_VISIBILITY }), /видимост/);
  assert.throws(() => journalSummary(db, {}, { users: [], settings: {} }), /видимост/);
  assert.ok(
    count(journalQuery({}, { scope: { userIds: null, where: '1', params: {} } })) > 0,
    'открытое условие — строки есть',
  );
  assert.equal(count(journalQuery({}, { scope: { userIds: [], where: '1', params: {} } })), 0);
  assert.equal(count(journalQuery({ user_ids: String(A) }, { scope: { userIds: [], where: '1', params: {} } })), 0);

  // «Мой день» без видимости — пусто; с полной видимостью — те же задачи, заявки и изменения
  const now = Date.now();
  db.prepare('INSERT INTO tasks (title,due_at,owner_id,deal_id) VALUES (?,?,?,?)').run(
    'Просрочена',
    new Date(now - 3600000).toISOString(),
    A,
    dealA,
  );
  db.prepare("INSERT INTO inbox_leads (pipeline_id,title) VALUES (?,'Заявка')").run(P1);
  db.prepare("INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,'Чужая правка')").run(dealA, B);
  const closed = computeDay(db, { ownerId: A, pipelineIds: [P1], now });
  const full = computeDay(db, { ownerId: A, pipelineIds: [P1], now, vis: INTEGRATION_VISIBILITY });
  for (const key of ['overdue', 'requests', 'changes'])
    assert.ok(full[key].total > 0 && closed[key].total === 0, `${key}: ${full[key].total} / ${closed[key].total}`);
  assert.equal(closed.no_task.total, 0);
  // «Сравнение»: сделки за ячейкой без видимости — ни одной
  db.prepare(
    "INSERT INTO deal_stage_history (deal_id,from_stage_id,to_pipeline_id,to_stage_id,to_stage_name,user_id) VALUES (?,?,?,?,'Этап',?)",
  ).run(dealA, stageOf(P1), P1, stageOf(P1), A);
  const day = ms => new Date(ms + 3 * 3600000).toISOString().slice(0, 10);
  const q = { pipelineIds: [P1], from: day(now - 86400000), to: day(now + 86400000), now, drill: `c.${A}.moves` };
  assert.ok(computeCompare(db, { ...q, vis: INTEGRATION_VISIBILITY }).drill.deals.length > 0);
  assert.deepEqual(computeCompare(db, q).drill.deals, []);
});
