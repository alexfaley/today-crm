// Права, «Гость»: гость в политике и API сотрудника — срок доступа, гость только по
// приглашению, срок только у гостя, у гостя хотя бы одна воронка, видимость гостевой роли «все».
// До приглашений гость заводится, как заводились обычные роли до их назначения: сотрудник с обычной ролью
// через API, затем гостевая роль прямо в базе (asGuest).
// Приглашения: гости включаются настройкой TODAY_CRM_GUESTS=1, ссылка одноразовая, занятая почта
// не гасит приглашение, перебор упирается в предел входа, кадровик видит и отзывает только свои.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { startServer } from './access-helpers.mjs';
import { accessUntilOf, accessText } from '../server/access/guest-access.js';
import { isGuest, guestKindChange, mayInviteGuest, visibilityOf } from '../server/access/policy.js';

const t = await startServer('access-stage4');
const { db, call, login, owner, newRole, newUser } = t;
// после запуска сервера: core.js открывает базу по DATABASE_PATH из startServer
const { loginFailures } = await import('../server/core.js');

const BY_INVITE = { error: 'Гостя приглашают по ссылке' };
const KIND_CHANGE = { error: 'Гостя нельзя перевести в сотрудники и обратно' };
const ONLY_GUEST = { error: 'Срок доступа задаётся только гостю' };
const BAD_TERM = { error: 'Проверьте срок доступа' };
const NO_PIPES = { error: 'Выберите воронки гостя' };

const nowSec = () => Math.floor(Date.now() / 1000);
const builtin = async kind => (await call(owner, 'GET', '/roles')).body.find(r => r.builtin === kind);
const roleOf = userId => db.prepare('SELECT role_id FROM users WHERE id=?').pluck().get(userId);
const untilOf = userId => db.prepare('SELECT access_until FROM users WHERE id=?').pluck().get(userId);
const pipesOf = userId =>
  db.prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=? ORDER BY pipeline_id').pluck().all(userId);
const ownerId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
// дата по Москве через shift дней от сегодня: 'ГГГГ-ММ-ДД'
const moscowDay = shift => new Date((nowSec() + 3 * 3600 + shift * 86400) * 1000).toISOString().slice(0, 10);

const pipeA = await t.newPipeline('Гостевая А');
const pipeB = await t.newPipeline('Гостевая Б');
const guestRole = await builtin('guest');
const reportGuest = await newRole({ name: 'Гость отчётов', kind: 'guest', rights: ['reports.ceo'] });
const staffRole = await newRole({ name: 'Обычная этапа 4', rights: ['deals.create'], deal_scope: 'all' });

// гость: сотрудник с обычной ролью и воронкой А через API, затем гостевая роль в базе (до приглашений — только так)
const asGuest = async (roleId = guestRole.id) => {
  const user = await newUser(staffRole.id, { pipeline_ids: [pipeA.id] });
  db.prepare('UPDATE users SET role_id=? WHERE id=?').run(roleId, user.id);
  return user;
};

test('гость только по приглашению: POST /api/users с гостевой ролью — 400 «Гостя приглашают по ссылке»', async () => {
  for (const role of [guestRole, reportGuest]) {
    const email = `invite-only-${role.id}@example.test`;
    const r = await call(owner, 'POST', '/users', {
      name: 'Гость без ссылки',
      email,
      password: 'member-password',
      role_id: role.id,
      pipeline_ids: [pipeA.id],
    });
    assert.deepEqual([r.status, r.body], [400, BY_INVITE], role.name);
    assert.equal(db.prepare('SELECT COUNT(*) FROM users WHERE email=?').pluck().get(email), 0);
  }
});

test('роль через границу гостя — 400; гостевая на гостевую — 200', async () => {
  // сотрудник → гость
  const worker = await newUser(staffRole.id);
  const toGuest = await call(owner, 'PATCH', `/users/${worker.id}`, { role_id: guestRole.id });
  assert.deepEqual([toGuest.status, toGuest.body], [400, KIND_CHANGE]);
  assert.equal(roleOf(worker.id), staffRole.id);
  // гость → сотрудник (и администратор)
  const guest = await asGuest();
  for (const role of [staffRole, await builtin('owner')]) {
    const r = await call(owner, 'PATCH', `/users/${guest.id}`, { role_id: role.id });
    assert.deepEqual([r.status, r.body], [400, KIND_CHANGE], role.name);
    assert.equal(roleOf(guest.id), guestRole.id);
  }
  // гостевая → гостевая
  const swap = await call(owner, 'PATCH', `/users/${guest.id}`, { role_id: reportGuest.id });
  assert.equal(swap.status, 200, JSON.stringify(swap.body));
  assert.equal(roleOf(guest.id), reportGuest.id);
  assert.equal(swap.body.role_id, reportGuest.id);

  // перенос сотрудников удаляемой роли через границу — тот же отказ; гостевая на гостевую — можно
  const doomedStaff = await newRole({ name: 'Удаляемая обычная', rights: ['deals.create'] });
  const leaving = await newUser(doomedStaff.id);
  const crossMove = await call(owner, 'DELETE', `/roles/${doomedStaff.id}?move_to=${guestRole.id}`);
  assert.deepEqual([crossMove.status, crossMove.body], [400, KIND_CHANGE]);
  assert.equal(roleOf(leaving.id), doomedStaff.id);
  const doomedGuest = await newRole({ name: 'Удаляемая гостевая', kind: 'guest', rights: [] });
  const guestLeaving = await asGuest(doomedGuest.id);
  const backMove = await call(owner, 'DELETE', `/roles/${doomedGuest.id}?move_to=${staffRole.id}`);
  assert.deepEqual([backMove.status, backMove.body], [400, KIND_CHANGE]);
  const guestMove = await call(owner, 'DELETE', `/roles/${doomedGuest.id}?move_to=${guestRole.id}`);
  assert.equal(guestMove.status, 200, JSON.stringify(guestMove.body));
  assert.equal(roleOf(guestLeaving.id), guestRole.id);

  // вид роли с людьми через границу не меняется: это то же назначение, только всем сразу
  const heldStaff = await newRole({ name: 'Обычная с людьми', rights: ['deals.create'] });
  await newUser(heldStaff.id);
  const staffToGuest = await call(owner, 'PATCH', `/roles/${heldStaff.id}`, { kind: 'guest', rights: [] });
  assert.deepEqual([staffToGuest.status, staffToGuest.body], [400, KIND_CHANGE]);
  const heldGuest = await newRole({ name: 'Гостевая с людьми', kind: 'guest', rights: [] });
  await asGuest(heldGuest.id);
  const guestToStaff = await call(owner, 'PATCH', `/roles/${heldGuest.id}`, { kind: 'staff' });
  assert.deepEqual([guestToStaff.status, guestToStaff.body], [400, KIND_CHANGE]);
  assert.deepEqual(
    db.prepare('SELECT kind FROM roles WHERE id IN (?,?) ORDER BY id').pluck().all(heldStaff.id, heldGuest.id),
    ['staff', 'guest'],
  );
});

test('срок только у гостя: у сотрудника и администратора — 400 «Срок доступа задаётся только гостю»', async () => {
  const worker = await newUser(staffRole.id);
  for (const access_until of [{ days: 14 }, { forever: true }]) {
    const r = await call(owner, 'PATCH', `/users/${worker.id}`, { access_until });
    assert.deepEqual([r.status, r.body], [400, ONLY_GUEST], JSON.stringify(access_until));
  }
  assert.equal(untilOf(worker.id), null);
  // новый сотрудник — тоже без срока
  const hireEmail = 'term-hire@example.test';
  const hire = await call(owner, 'POST', '/users', {
    name: 'Со сроком',
    email: hireEmail,
    password: 'member-password',
    role_id: staffRole.id,
    access_until: { days: 30 },
  });
  assert.deepEqual([hire.status, hire.body], [400, ONLY_GUEST]);
  assert.equal(db.prepare('SELECT COUNT(*) FROM users WHERE email=?').pluck().get(hireEmail), 0);
  // последний администратор: срок не закрывает ему вход (хвост первых ролей)
  const self = await call(owner, 'PATCH', `/users/${ownerId}`, { access_until: { days: 7 } });
  assert.deepEqual([self.status, self.body], [400, ONLY_GUEST]);
  assert.equal(untilOf(ownerId), null);
  assert.equal((await call(owner, 'GET', '/me')).status, 200);
  // вместе с другими полями — отказ целиком, имя не меняется
  const mixed = await call(owner, 'PATCH', `/users/${worker.id}`, { name: 'Новое имя', access_until: { days: 7 } });
  assert.deepEqual([mixed.status, mixed.body], [400, ONLY_GUEST]);
  assert.notEqual(db.prepare('SELECT name FROM users WHERE id=?').pluck().get(worker.id), 'Новое имя');
  // в /api/me и списке сотрудников срок есть у всех: без срока — null
  assert.equal((await call(owner, 'GET', '/me')).body.access_until, null);
  const listed = (await call(owner, 'GET', '/users')).body.find(u => u.id === worker.id);
  assert.equal(listed.access_until, null);
});

test('срок гостя: 14 дней, до даты, без срока; дата в прошлом — 400 «Проверьте срок доступа»', async () => {
  // разбор срока
  const now = Date.parse('2026-12-03T12:00:00Z') / 1000;
  assert.equal(accessUntilOf({ days: 14 }, now), now + 14 * 86400);
  for (const days of [7, 30, 90]) assert.equal(accessUntilOf({ days }, now), now + days * 86400);
  assert.equal(accessUntilOf({ until: '2026-12-15' }, now), Date.parse('2026-12-15T20:59:59Z') / 1000);
  assert.equal(accessUntilOf({ until: '2026-12-04' }, now), Date.parse('2026-12-04T20:59:59Z') / 1000, 'завтра');
  assert.equal(accessUntilOf({ forever: true }, now), null);
  for (const bad of [
    { days: 15 },
    { days: '14' },
    { days: 0 },
    { until: '2026-12-03' },
    { until: '2026-12-02' },
    { until: '2026-02-30' },
    { until: '15.12.2026' },
    { until: 20261215 },
    { forever: false },
    { days: 14, forever: true },
    {},
    [],
    null,
    '14',
  ])
    assert.equal(accessUntilOf(bad, now), undefined, JSON.stringify(bad));
  // сегодня по Москве уже 4-е, хотя по UTC ещё 3-е: «до 4-го» — сегодня, ошибка
  const lateNight = Date.parse('2026-12-03T22:00:00Z') / 1000;
  assert.equal(accessUntilOf({ until: '2026-12-04' }, lateNight), undefined);
  assert.equal(accessText(Date.parse('2026-12-15T20:59:59Z') / 1000), 'до 15 декабря');
  assert.equal(accessText(null), 'без срока');

  // запись сроком через API
  const guest = await asGuest();
  const before = nowSec();
  const days = await call(owner, 'PATCH', `/users/${guest.id}`, { access_until: { days: 14 } });
  assert.equal(days.status, 200, JSON.stringify(days.body));
  const set = untilOf(guest.id);
  assert.ok(set >= before + 14 * 86400 && set <= nowSec() + 14 * 86400, String(set));
  assert.equal(days.body.access_until, set);

  const date = moscowDay(10);
  const byDate = await call(owner, 'PATCH', `/users/${guest.id}`, { access_until: { until: date } });
  assert.equal(byDate.status, 200, JSON.stringify(byDate.body));
  assert.equal(untilOf(guest.id), Date.parse(date + 'T23:59:59+03:00') / 1000);

  // гость входит и видит свой срок в /api/me
  const cookie = await login(guest.email);
  assert.equal((await call(cookie, 'GET', '/me')).body.access_until, untilOf(guest.id));
  assert.equal((await call(owner, 'GET', '/users')).body.find(u => u.id === guest.id).access_until, untilOf(guest.id));

  // дата в прошлом, сегодня, неизвестный способ — 400, срок прежний
  const kept = untilOf(guest.id);
  for (const access_until of [{ until: '2020-01-01' }, { until: moscowDay(0) }, { days: 5 }, { weeks: 2 }, null]) {
    const r = await call(owner, 'PATCH', `/users/${guest.id}`, { access_until });
    assert.deepEqual([r.status, r.body], [400, BAD_TERM], JSON.stringify(access_until));
    assert.equal(untilOf(guest.id), kept);
  }

  const forever = await call(owner, 'PATCH', `/users/${guest.id}`, { access_until: { forever: true } });
  assert.equal(forever.status, 200, JSON.stringify(forever.body));
  assert.equal(untilOf(guest.id), null);
  assert.equal(forever.body.access_until, null);
});

test('гость без воронок — 400 «Выберите воронки гостя»', async () => {
  const guest = await asGuest();
  const r = await call(owner, 'PATCH', `/users/${guest.id}`, { pipeline_ids: [] });
  assert.deepEqual([r.status, r.body], [400, NO_PIPES]);
  assert.deepEqual(pipesOf(guest.id), [pipeA.id]);
  // другая воронка вместо прежней — можно
  const moved = await call(owner, 'PATCH', `/users/${guest.id}`, { pipeline_ids: [pipeB.id] });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(pipesOf(guest.id), [pipeB.id]);
  // у сотрудника на назначенных воронках пустой набор по-прежнему можно
  const piped = await newRole({ name: 'Назначенные этапа 4', rights: ['deals.create'], pipeline_scope: 'assigned' });
  const worker = await newUser(piped.id, { pipeline_ids: [pipeA.id] });
  assert.equal((await call(owner, 'PATCH', `/users/${worker.id}`, { pipeline_ids: [] })).status, 200);
});

test('гостевая роль сохраняется с видимостью «все»', async () => {
  const r = await call(owner, 'POST', '/roles', {
    name: 'Гость своих',
    kind: 'guest',
    rights: [],
    deal_scope: 'own',
    pipeline_scope: 'all',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.deal_scope, r.body.pipeline_scope], ['all', 'assigned']);
  const row = () => db.prepare('SELECT deal_scope,pipeline_scope FROM roles WHERE id=?').get(r.body.id);
  assert.deepEqual(row(), { deal_scope: 'all', pipeline_scope: 'assigned' });
  const patched = await call(owner, 'PATCH', `/roles/${r.body.id}`, { deal_scope: 'group' });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.deal_scope, 'all');
  assert.deepEqual(row(), { deal_scope: 'all', pipeline_scope: 'assigned' });
  // строка роли с иной видимостью (старая запись в базе) действует как «все»
  db.prepare("UPDATE roles SET deal_scope='own' WHERE id=?").run(r.body.id);
  const guest = await asGuest(r.body.id);
  const me = (await call(await login(guest.email), 'GET', '/me')).body;
  assert.deepEqual([me.role_kind, me.deal_scope, me.pipeline_scope], ['guest', 'all', 'assigned']);
});

test('журнал: смена срока гостя — строка в истории', async () => {
  const guest = await asGuest();
  const date = moscowDay(12);
  const until = Date.parse(date + 'T23:59:59+03:00') / 1000;
  assert.equal((await call(owner, 'PATCH', `/users/${guest.id}`, { access_until: { until: date } })).status, 200);
  assert.equal((await call(owner, 'PATCH', `/users/${guest.id}`, { access_until: { forever: true } })).status, 200);
  // тот же срок ещё раз — без новой строки
  assert.equal((await call(owner, 'PATCH', `/users/${guest.id}`, { access_until: { forever: true } })).status, 200);
  const history = (await call(owner, 'GET', `/access-history?type=user&id=${guest.id}`)).body.map(row => row.text);
  assert.deepEqual(history.slice(0, 2), ['доступ: без срока', `доступ: ${accessText(until)}`]);
  assert.match(history[1], /^доступ: до \d{1,2} [а-я]+$/);
});

test('политика: isGuest, guestKindChange, mayInviteGuest', async () => {
  const guest = await asGuest();
  assert.equal(isGuest({ user: { id: guest.id } }), true);
  assert.equal(isGuest({ user: { id: ownerId } }), false);
  assert.equal(isGuest(null), false);
  // видимость гостя несёт признак гостя: present убирает по нему почты сотрудников
  assert.equal(visibilityOf({ user: { id: guest.id } }).guest, true);
  assert.equal(visibilityOf({ user: { id: ownerId } }).guest, false);

  const role = kind => ({ kind });
  assert.equal(guestKindChange(role('staff'), role('guest')), true);
  assert.equal(guestKindChange(role('guest'), role('owner')), true);
  assert.equal(guestKindChange(role('guest'), role('guest')), false);
  assert.equal(guestKindChange(role('staff'), role('owner')), false);

  const guestRow = db.prepare('SELECT * FROM roles WHERE id=?').get(guestRole.id);
  const staffRow = db.prepare('SELECT * FROM roles WHERE id=?').get(staffRole.id);
  const admin = { user: { id: ownerId } };
  assert.equal(mayInviteGuest(admin, guestRow, [pipeA.id, pipeB.id]), true);
  assert.equal(mayInviteGuest(admin, guestRow, []), false, 'без воронок');
  assert.equal(mayInviteGuest(admin, guestRow, undefined), false);
  assert.equal(mayInviteGuest(admin, staffRow, [pipeA.id]), false, 'не гостевая');
  assert.equal(mayInviteGuest(admin, null, [pipeA.id]), false);
  // кадровик на назначенных воронках: только в свои воронки
  const hrRole = await newRole({
    name: 'Кадровик гостей',
    rights: ['settings.users'],
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  const hr = await newUser(hrRole.id, { pipeline_ids: [pipeA.id] });
  assert.equal(mayInviteGuest({ user: { id: hr.id } }, guestRow, [pipeA.id]), true);
  assert.equal(mayInviteGuest({ user: { id: hr.id } }, guestRow, [pipeB.id]), false, 'чужая воронка');
  // гостевая роль шире роли кадровика — отказ
  const reportRow = db.prepare('SELECT * FROM roles WHERE id=?').get(reportGuest.id);
  assert.equal(mayInviteGuest({ user: { id: hr.id } }, reportRow, [pipeA.id]), false, 'роль шире');
  // кадровик того же круга не назначает гостевую роль обычным путём
  const hrCookie = await login(hr.email);
  const hire = await call(hrCookie, 'POST', '/users', {
    name: 'Гость кадровика',
    email: 'hr-guest@example.test',
    password: 'member-password',
    role_id: guestRole.id,
    pipeline_ids: [pipeA.id],
  });
  assert.deepEqual([hire.status, hire.body], [400, BY_INVITE]);
});

// --- справочники и ответы гостю ---
// Гость с воронкой P1; в P2 сделка коллеги Б с тегом ТЕГ-ЧУЖОЙ-91, почта Б kollega@example.test, отдел Б «Секретный
// отдел». В P1 — сделка коллеги А. Гостю видны только А и он сам, теги и цвета сделок P1, группы с P1
const FOREIGN_TAG = 'ТЕГ-ЧУЖОЙ-91',
  FOREIGN_TAG_COLOR = '#912391',
  FOREIGN_STAGE_COLOR = '#913913',
  OWN_TAG = 'ТЕГ-СВОЙ-17',
  OWN_TAG_COLOR = '#171717';
const refs = await (async () => {
  const p1 = await t.newPipeline('Справочники P1');
  const p2 = await t.newPipeline('Справочники P2');
  db.prepare('UPDATE stages SET color=? WHERE id=?').run(FOREIGN_STAGE_COLOR, p2.active);
  const secret = t.newGroup('Секретный отдел');
  const colleagueA = await newUser(staffRole.id);
  const colleagueB = await newUser(staffRole.id);
  db.prepare('UPDATE users SET email=?, group_id=? WHERE id=?').run('kollega@example.test', secret, colleagueB.id);
  const ownDeal = t.newDeal('Сделка гостя', p1.active, colleagueA.id);
  const foreignDeal = t.newDeal('Чужая сделка', p2.active, colleagueB.id);
  db.prepare('UPDATE deals SET tags=? WHERE id=?').run(OWN_TAG, ownDeal);
  db.prepare('UPDATE deals SET tags=? WHERE id=?').run(`${FOREIGN_TAG}, ${OWN_TAG}`, foreignDeal);
  // контакты сделок: тег чужого контакта гостю не виден
  const contact = (name, tags, dealId) => {
    const id = Number(
      db.prepare('INSERT INTO contacts (name,tags,owner_id) VALUES (?,?,?)').run(name, tags, colleagueB.id)
        .lastInsertRowid,
    );
    db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(id, dealId);
    db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dealId, id);
    return id;
  };
  contact('Контакт гостя', OWN_TAG, ownDeal);
  contact('Чужой контакт', FOREIGN_TAG, foreignDeal);
  for (const [tag, color] of [
    [FOREIGN_TAG, FOREIGN_TAG_COLOR],
    [OWN_TAG, OWN_TAG_COLOR],
  ])
    assert.equal((await call(owner, 'PUT', '/tag-colors', { tag, color })).status, 200);
  // группы воронок: с P1, только с P2, пустая
  const group = name => Number(db.prepare('INSERT INTO pipeline_groups (name) VALUES (?)').run(name).lastInsertRowid);
  const withP1 = group('Группа с P1'),
    withP2 = group('Группа только с P2'),
    empty = group('Пустая группа');
  db.prepare('UPDATE pipelines SET group_id=? WHERE id=?').run(withP1, p1.id);
  db.prepare('UPDATE pipelines SET group_id=? WHERE id=?').run(withP2, p2.id);
  // поля: сделки — в раскладке P1 и вне её; контакта — мессенджер и обычное
  const field = async (entity_type, name) => {
    const r = await call(owner, 'POST', '/custom-fields', { entity_type, name, field_type: 'text' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id;
  };
  const inLayout = await field('deal', 'Поле в раскладке'),
    outLayout = await field('deal', 'Поле вне раскладки'),
    telegram = await field('contact', 'Telegram'),
    city = await field('contact', 'Город');
  const layout = await call(owner, 'PUT', `/pipelines/${p1.id}/card-layout`, {
    fields: ['client', `field:${inLayout}`],
    show_avatar: false,
  });
  assert.equal(layout.status, 200, JSON.stringify(layout.body));
  const keys = ['price', `field:${outLayout}`, `field:${inLayout}`, 'tags'];
  assert.equal((await call(owner, 'PUT', '/deal-field-order', { keys })).status, 200);
  assert.equal((await call(owner, 'PUT', '/deal-fields-shown', { keys })).status, 200);
  // гость: сотрудник с воронкой P1, потом гостевая роль в базе
  const guest = await newUser(staffRole.id, { pipeline_ids: [p1.id] });
  db.prepare('UPDATE users SET role_id=? WHERE id=?').run(guestRole.id, guest.id);
  return {
    p1,
    p2,
    colleagueA,
    colleagueB,
    withP1,
    withP2,
    empty,
    inLayout,
    outLayout,
    telegram,
    city,
    guest,
    cookie: await login(guest.email),
  };
})();
const get = async (cookie, path) => {
  const r = await call(cookie, 'GET', path);
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
  return r.body;
};

test('справочники гостя: сотрудники — только имена ответственных его воронок и он сам', async () => {
  const users = await get(refs.cookie, '/users');
  assert.deepEqual(
    users.map(u => u.id).sort((a, b) => a - b),
    [refs.colleagueA.id, refs.guest.id].sort((a, b) => a - b),
  );
  for (const user of users) assert.deepEqual(Object.keys(user).sort(), ['id', 'name'], JSON.stringify(user));
  const text = JSON.stringify(users);
  for (const needle of ['kollega@example.test', '@example.test', 'Секретный отдел', 'email'])
    assert.ok(!text.includes(needle), needle);
  // сделка коллеги Б переехала в P1 — Б появляется (по сделкам, а не по списку); в корзине — не считается
  const moved = t.newDeal('Переехавшая', refs.p1.active, refs.colleagueB.id);
  assert.ok((await get(refs.cookie, '/users')).some(u => u.id === refs.colleagueB.id));
  db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(moved);
  assert.ok(!(await get(refs.cookie, '/users')).some(u => u.id === refs.colleagueB.id));
});

test('отделы гостю — пусто; группы воронок — только с его воронками', async () => {
  assert.deepEqual(await get(refs.cookie, '/user-groups'), []);
  const groups = await get(refs.cookie, '/pipeline-groups');
  assert.deepEqual(
    groups.map(g => g.id),
    [refs.withP1],
  );
  assert.deepEqual(groups[0], db.prepare('SELECT * FROM pipeline_groups WHERE id=?').get(refs.withP1));
});

test('теги и цвета — только из видимых сделок', async () => {
  const tags = await get(refs.cookie, '/deal-tags');
  assert.deepEqual(tags, [{ name: OWN_TAG, count: 1, color: OWN_TAG_COLOR }]);
  assert.deepEqual(await get(refs.cookie, '/tag-colors'), { [OWN_TAG.toLocaleLowerCase('ru-RU')]: OWN_TAG_COLOR });
  const used = await get(refs.cookie, '/colors/used');
  assert.ok(used.includes(OWN_TAG_COLOR), JSON.stringify(used));
  assert.ok(!used.includes(FOREIGN_TAG_COLOR) && !used.includes(FOREIGN_STAGE_COLOR), JSON.stringify(used));
  // цвета этапов его воронки на месте
  const ownStages = db.prepare('SELECT DISTINCT lower(color) FROM stages WHERE pipeline_id=?').pluck().all(refs.p1.id);
  for (const color of ownStages) assert.ok(used.includes(color), color);
  for (const kind of ['contact', 'company', 'all']) {
    const page = await get(refs.cookie, `/entity-tags?kind=${kind}`);
    assert.ok(!JSON.stringify(page).includes(FOREIGN_TAG), `${kind}: ${JSON.stringify(page)}`);
  }
  assert.ok(JSON.stringify(await get(refs.cookie, '/entity-tags?kind=contact')).includes(OWN_TAG));
  for (const path of ['/deal-tags', '/tag-colors', '/colors/used'])
    assert.ok(!JSON.stringify(await get(refs.cookie, path)).includes(FOREIGN_TAG.toLocaleLowerCase('ru-RU')), path);
});

// раскладка карточки — мини-карточка доски, поля сделки она гостю не урезает
test('поля сделки гостю — все, как у сотрудника; поля контакта — без скрытых от роли', async () => {
  const fields = await get(refs.cookie, '/custom-fields');
  const ids = fields.map(f => f.id);
  // раскладка карточки P1 задана, но поле вне её приходит
  assert.ok(ids.includes(refs.inLayout) && ids.includes(refs.outLayout), JSON.stringify(ids));
  // поля контакта: все, кроме скрытых от роли (мессенджер без see.contact_details)
  assert.ok(ids.includes(refs.city));
  assert.ok(!ids.includes(refs.telegram));
  // поля сделки и их порядок — как у администратора
  for (const path of ['/custom-fields?entity_type=deal', '/deal-field-order', '/deal-fields-shown'])
    assert.deepEqual(await get(refs.cookie, path), await get(owner, path), path);
  assert.deepEqual(await get(refs.cookie, '/deal-field-order'), [
    'price',
    `field:${refs.outLayout}`,
    `field:${refs.inLayout}`,
    'tags',
  ]);
});

test('уведомления и значок обновлений гостю — пусто', async () => {
  // подозрительная заявка — уведомление администратору; гостю — ничего
  db.prepare(
    "INSERT INTO inbox_leads (pipeline_id,title,status,suspicious) VALUES (?,'Спам гостю','pending','быстро')",
  ).run(refs.p1.id);
  assert.ok((await get(owner, '/notifications')).length > 0);
  assert.deepEqual(await get(refs.cookie, '/notifications'), []);
  assert.deepEqual(await get(refs.cookie, '/updates/badge'), { due: false });
});

test('сотрудникам справочники прежние', async () => {
  // ответы — как у прежнего кода (до переноса в политику): те же запросы, что стояли в маршрутах
  const old = {
    '/users': () =>
      db
        .prepare(
          'SELECT u.id,u.name,u.email,u.group_id,g.name group_name,u.role_id,r.name role_name,r.kind role_kind,u.disabled_at,u.access_until FROM users u LEFT JOIN user_groups g ON g.id=u.group_id LEFT JOIN roles r ON r.id=u.role_id ORDER BY u.name COLLATE NOCASE',
        )
        .all(),
    '/user-groups': () =>
      db
        .prepare(
          'SELECT g.id,g.name,COUNT(u.id) members FROM user_groups g LEFT JOIN users u ON u.group_id=g.id GROUP BY g.id ORDER BY g.name COLLATE NOCASE,g.id',
        )
        .all(),
    '/pipeline-groups': () => db.prepare('SELECT * FROM pipeline_groups ORDER BY sort_order,id').all(),
    '/custom-fields': () => db.prepare('SELECT * FROM custom_fields ORDER BY entity_type,sort_order,id').all(),
    '/custom-fields?entity_type=deal': () =>
      db.prepare("SELECT * FROM custom_fields WHERE entity_type='deal' ORDER BY sort_order,id").all(),
    '/deal-field-order': () =>
      JSON.parse(db.prepare("SELECT value FROM app_settings WHERE key='deal_field_order'").pluck().get()),
    '/deal-fields-shown': () =>
      JSON.parse(db.prepare("SELECT value FROM app_settings WHERE key='deal_fields_shown'").pluck().get()),
    '/colors/used': () =>
      db
        .prepare('SELECT DISTINCT lower(color) c FROM stages UNION SELECT DISTINCT color FROM tag_colors')
        .pluck()
        .all()
        .filter(v => /^#[0-9a-f]{6}$/i.test(v)),
    '/updates/badge': null,
  };
  // сотрудник на назначенных воронках без контактных данных: урезания гостя его не касаются
  const narrowRole = await newRole({
    name: 'Узкий сотрудник справочников',
    rights: ['deals.create'],
    deal_scope: 'own',
    pipeline_scope: 'assigned',
  });
  const narrow = await newUser(narrowRole.id, { pipeline_ids: [refs.p1.id] });
  const hrRole = await newRole({
    name: 'Кадровик справочников',
    rights: ['settings.users'],
    deal_scope: 'all',
    pipeline_scope: 'all',
  });
  const hr = await newUser(hrRole.id);
  for (const [who, cookie] of [
    ['администратор', owner],
    ['узкий сотрудник', await login(narrow.email)],
    ['кадровик', await login(hr.email)],
  ]) {
    for (const [path, expected] of Object.entries(old)) {
      const body = await get(cookie, path);
      if (path === '/users') {
        // кадровику и администратору — ещё назначенные воронки; остальное — как прежде
        const plain = body.map(({ pipeline_ids: _p, pipelines_hidden: _h, ...rest }) => rest);
        assert.deepEqual(plain, expected(), `${who} ${path}`);
        assert.ok(
          body.some(u => u.email === 'kollega@example.test'),
          `${who}: почты сотрудников на месте`,
        );
      } else if (expected) assert.deepEqual(body, expected(), `${who} ${path}`);
    }
  }
  // теги и их цвета у сотрудника — как раньше: у администратора все
  const tags = (await get(owner, '/deal-tags')).map(tag => tag.name);
  assert.ok(tags.includes(FOREIGN_TAG) && tags.includes(OWN_TAG));
  assert.equal((await get(owner, '/tag-colors'))[FOREIGN_TAG.toLocaleLowerCase('ru-RU')], FOREIGN_TAG_COLOR);
});

// ── Приглашения ──────────────────────────────────────────────────────────────────────────────────────
const NOT_FOUND = { error: 'Не найдено' };
const DEAD = { error: 'Приглашение не действует' };
const NO_INVITE = { error: 'Приглашение не найдено' };
const DENIED = { error: 'Нет прав на это действие' };
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const guests = on => {
  if (on) process.env.TODAY_CRM_GUESTS = '1';
  else delete process.env.TODAY_CRM_GUESTS;
};
const invite = (cookie, body = {}) =>
  call(cookie, 'POST', '/invites', {
    role_id: guestRole.id,
    pipeline_ids: [pipeA.id],
    access: { days: 14 },
    note: 'ООО Ромашка',
    ...body,
  });
let guestNo = 0;
const accept = (token, body = {}) =>
  call('', 'POST', `/invite/${token}`, {
    name: 'Гость Ромашки',
    email: `guest${++guestNo}@example.test`,
    password: 'guest-password',
    ...body,
  });
const userByEmail = email => db.prepare('SELECT * FROM users WHERE email=?').get(email);
const countEmail = email => db.prepare('SELECT COUNT(*) FROM users WHERE email=?').pluck().get(email);
const fakeToken = () => randomBytes(32).toString('base64url');

test('гости выключены: приглашения — 404, в /api/settings guests: false', async () => {
  guests(false);
  try {
    assert.equal((await call(owner, 'GET', '/settings')).body.guests, false);
    const token = fakeToken();
    for (const [method, path, body] of [
      ['POST', '/invites', { role_id: guestRole.id, pipeline_ids: [pipeA.id], access: { days: 14 } }],
      ['GET', '/invites'],
      ['DELETE', '/invites/1'],
    ]) {
      const r = await call(owner, method, path, body);
      assert.deepEqual([r.status, r.body], [404, NOT_FOUND], `${method} ${path}`);
    }
    for (const method of ['GET', 'POST']) {
      const body = method === 'POST' ? { name: 'Г', email: 'g@example.test', password: 'x'.repeat(12) } : undefined;
      const r = await call('', method, `/invite/${token}`, body);
      assert.deepEqual([r.status, r.body], [404, NOT_FOUND], `${method} /invite`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) FROM invites').pluck().get(), 0);
  } finally {
    guests(true);
  }
  assert.equal((await call(owner, 'GET', '/settings')).body.guests, true);
});

test('приглашение от ссылки до входа: гость входит, роль гостевая, воронки и срок из приглашения', async () => {
  const sent = nowSec();
  const created = await invite(owner, { access: { days: 14 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, token, path, expires_at } = created.body;
  assert.match(token, TOKEN);
  assert.equal(path, `/invite/${token}`);
  assert.ok(expires_at >= sent + 7 * 86400 && expires_at <= nowSec() + 7 * 86400, String(expires_at));
  assert.deepEqual(Object.keys(created.body).sort(), ['expires_at', 'id', 'path', 'token']);

  // страница приглашения без входа: только название CRM
  const page = await call('', 'GET', `/invite/${token}`);
  assert.deepEqual([page.status, page.body], [200, { account: 'today CRM' }]);

  const email = 'romashka@example.test';
  const now = nowSec();
  const r = await accept(token, { name: 'Ирина из Ромашки', email: ' Romashka@Example.test ' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(r.cookie, 'кука сессии');
  const guest = userByEmail(email);
  assert.equal(r.body.id, guest.id);
  assert.equal(r.body.email, email);
  assert.equal(guest.role_id, guestRole.id);
  assert.ok(
    guest.access_until >= now + 14 * 86400 && guest.access_until <= now + 14 * 86400 + 5,
    String(guest.access_until),
  );
  assert.deepEqual(pipesOf(guest.id), [pipeA.id]);
  const me = await call(r.cookie, 'GET', '/me');
  assert.equal(me.status, 200);
  assert.deepEqual([me.body.id, me.body.role_kind], [guest.id, 'guest']);
  // гость входит и паролем
  assert.equal((await call(await login(email, 'guest-password'), 'GET', '/me')).status, 200);

  // в списке — принятое, с гостем; токена нет
  const listed = (await call(owner, 'GET', '/invites')).body.find(row => row.id === id);
  assert.equal(listed.status, 'accepted');
  assert.deepEqual([listed.user_id, listed.user_name, listed.author_name], [guest.id, 'Ирина из Ромашки', 'Админ']);
  assert.deepEqual(listed.pipelines, [{ id: pipeA.id, name: 'Гостевая А' }]);
  assert.deepEqual(listed.access, { days: 14 });
  assert.deepEqual([listed.role_id, listed.role_name, listed.note], [guestRole.id, guestRole.name, 'ООО Ромашка']);
  assert.ok(!JSON.stringify(listed).includes(token));
  assert.equal(db.prepare('SELECT user_id FROM invites WHERE id=?').pluck().get(id), guest.id);

  // журнал: приглашение пишет кадровик, принятие — сам гость
  const rows = db
    .prepare(
      'SELECT target_type,target_id,user_id,event FROM access_activity WHERE (target_type=? AND target_id=?) OR (target_type=? AND target_id=?) ORDER BY id',
    )
    .all('invite', id, 'user', guest.id);
  assert.deepEqual(rows, [
    {
      target_type: 'invite',
      target_id: id,
      user_id: ownerId,
      event: `приглашение для «ООО Ромашка»: роль «${guestRole.name}», воронки «Гостевая А», срок 14 дней`,
    },
    {
      target_type: 'user',
      target_id: guest.id,
      user_id: guest.id,
      event: 'Ирина из Ромашки: принял приглашение от «Админ»',
    },
  ]);
  const journal = (await call(owner, 'GET', '/reports/journal?types=access&q=Ромашка')).body.map(item => item.event);
  assert.ok(
    journal.some(text => text.startsWith('приглашение для «ООО Ромашка»')),
    JSON.stringify(journal),
  );

  // срок «до даты» и «без срока»
  const date = moscowDay(20);
  const byDate = await invite(owner, { access: { until: date }, note: '' });
  assert.equal(byDate.status, 201, JSON.stringify(byDate.body));
  const dated = await accept(byDate.body.token);
  assert.equal(dated.status, 201, JSON.stringify(dated.body));
  assert.equal(untilOf(dated.body.id), Date.parse(date + 'T23:59:59+03:00') / 1000);
  const forever = await invite(owner, { access: { forever: true }, pipeline_ids: [pipeA.id, pipeB.id] });
  const endless = await accept(forever.body.token);
  assert.equal(endless.status, 201, JSON.stringify(endless.body));
  assert.equal(untilOf(endless.body.id), null);
  assert.deepEqual(pipesOf(endless.body.id), [pipeA.id, pipeB.id]);
});

test('ссылка одноразовая: второе принятие — 404 «Приглашение не действует», учётка одна', async () => {
  const { token } = (await invite(owner)).body;
  const first = await accept(token, { email: 'once@example.test' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await accept(token, { email: 'twice@example.test' });
  assert.deepEqual([second.status, second.body], [404, DEAD]);
  const again = await accept(token, { email: 'once@example.test' });
  assert.deepEqual([again.status, again.body], [404, DEAD]);
  const page = await call('', 'GET', `/invite/${token}`);
  assert.deepEqual([page.status, page.body], [404, DEAD]);
  assert.equal(countEmail('once@example.test'), 1);
  assert.equal(countEmail('twice@example.test'), 0);
});

test('отозванное и истёкшее — 404 тем же текстом', async () => {
  const revoked = (await invite(owner)).body;
  const off = await call(owner, 'DELETE', `/invites/${revoked.id}`);
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.ok(db.prepare('SELECT revoked_at FROM invites WHERE id=?').pluck().get(revoked.id) > 0);
  const offAgain = await call(owner, 'DELETE', `/invites/${revoked.id}`);
  assert.deepEqual([offAgain.status, offAgain.body], [409, { error: 'Приглашение уже не действует' }]);
  assert.equal(
    db
      .prepare("SELECT event FROM access_activity WHERE target_type='invite' AND target_id=? ORDER BY id DESC")
      .pluck()
      .get(revoked.id),
    'приглашение отозвано',
  );

  const expired = (await invite(owner)).body;
  db.prepare('UPDATE invites SET expires_at=? WHERE id=?').run(nowSec() - 1, expired.id);
  for (const token of [revoked.token, expired.token, fakeToken(), 'короткий', 'a'.repeat(44)]) {
    const email = `dead-${guestNo}@example.test`;
    const r = await accept(encodeURIComponent(token), { email });
    assert.deepEqual([r.status, r.body], [404, DEAD], token);
    assert.equal(countEmail(email), 0);
    const page = await call('', 'GET', `/invite/${encodeURIComponent(token)}`);
    assert.deepEqual([page.status, page.body], [404, DEAD], token);
  }
  const list = (await call(owner, 'GET', '/invites')).body;
  assert.equal(list.find(row => row.id === revoked.id).status, 'revoked');
  assert.equal(list.find(row => row.id === expired.id).status, 'expired');
  // новые сверху
  assert.deepEqual(
    list.map(row => row.id),
    [...list.map(row => row.id)].sort((a, b) => b - a),
  );
  const expiredOff = await call(owner, 'DELETE', `/invites/${expired.id}`);
  assert.deepEqual([expiredOff.status, expiredOff.body], [409, { error: 'Приглашение уже не действует' }]);
});

test('занятая почта — 409, приглашение действует дальше', async () => {
  const { id, token } = (await invite(owner)).body;
  const taken = await accept(token, { email: 'admin@example.test' });
  assert.deepEqual([taken.status, taken.body], [409, { error: 'Email уже используется' }]);
  assert.deepEqual(db.prepare('SELECT accepted_at,user_id FROM invites WHERE id=?').get(id), {
    accepted_at: null,
    user_id: null,
  });
  const bad = await accept(token, { password: 'short' });
  assert.deepEqual([bad.status, bad.body], [400, { error: 'Укажите имя, email и пароль от 10 символов' }]);
  const ok = await accept(token, { email: 'after-taken@example.test' });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(countEmail('after-taken@example.test'), 1);
});

test('приглашение: роль, воронки, срок, подпись и предел действующих проверяются', async () => {
  const check = async (body, status, error) => {
    const before = db.prepare('SELECT COUNT(*) FROM invites').pluck().get();
    const r = await invite(owner, body);
    assert.deepEqual([r.status, r.body], [status, { error }], JSON.stringify(body));
    assert.equal(db.prepare('SELECT COUNT(*) FROM invites').pluck().get(), before);
  };
  await check({ role_id: staffRole.id }, 400, 'Выберите гостевую роль');
  await check({ role_id: (await builtin('owner')).id }, 400, 'Выберите гостевую роль');
  await check({ role_id: 999999 }, 400, 'Выберите гостевую роль');
  await check({ pipeline_ids: [] }, 400, 'Выберите воронки гостя');
  await check({ pipeline_ids: undefined }, 400, 'Выберите воронки гостя');
  await check({ pipeline_ids: ['1'] }, 400, 'Проверьте воронки');
  await check({ pipeline_ids: [999999] }, 400, 'Проверьте воронки');
  for (const access of [{ days: 15 }, { until: '2020-01-01' }, { until: moscowDay(0) }, null, undefined])
    await check({ access }, 400, 'Проверьте срок доступа');
  await check({ note: 'я'.repeat(121) }, 400, 'Для кого приглашение — до 120 знаков');
  await check({ note: 5 }, 400, 'Для кого приглашение — до 120 знаков');
  // не больше 100 действующих
  const active = () =>
    db
      .prepare('SELECT COUNT(*) FROM invites WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at>?')
      .pluck()
      .get(nowSec());
  const insert = db.prepare(
    `INSERT INTO invites (token_hash,role_id,pipeline_ids_json,access_json,created_by,created_at,expires_at)
     VALUES (?,?,?,?,?,?,?)`,
  );
  const filler = [];
  for (let i = active(); i < 100; i++)
    filler.push(
      Number(
        insert.run(
          `filler-${i}`,
          guestRole.id,
          JSON.stringify([pipeA.id]),
          '{"days":7}',
          ownerId,
          nowSec(),
          nowSec() + 3600,
        ).lastInsertRowid,
      ),
    );
  await check({}, 400, 'Не больше 100 действующих приглашений');
  db.prepare('UPDATE invites SET revoked_at=? WHERE id IN (SELECT value FROM json_each(?))').run(
    nowSec(),
    JSON.stringify(filler),
  );
  assert.equal((await invite(owner)).status, 201);
});

test('кадровик на назначенных воронках: чужая воронка — 403; список и отзыв — только свои приглашения', async () => {
  const hrRole = await newRole({
    name: 'Кадровик приглашений',
    rights: ['settings.users', 'reports.journal', 'see.notes'],
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  const hr = await newUser(hrRole.id, { pipeline_ids: [pipeA.id] });
  const hrCookie = await login(hr.email);
  for (const pipeline_ids of [[pipeB.id], [pipeA.id, pipeB.id], [999999]]) {
    const r = await invite(hrCookie, { pipeline_ids, note: 'Чужая воронка' });
    assert.deepEqual([r.status, r.body], [403, DENIED], JSON.stringify(pipeline_ids));
  }
  // гостевая роль шире роли кадровика — тоже 403
  const wide = await invite(hrCookie, { role_id: reportGuest.id });
  assert.deepEqual([wide.status, wide.body], [403, DENIED]);

  const mine = await invite(hrCookie, { note: 'Своё кадровика' });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  const foreign = await invite(owner, { pipeline_ids: [pipeB.id], note: 'Чужое кадровику' });
  assert.equal(foreign.status, 201, JSON.stringify(foreign.body));
  const mixed = await invite(owner, { pipeline_ids: [pipeA.id, pipeB.id], note: 'Пополам' });

  const seen = (await call(hrCookie, 'GET', '/invites')).body;
  const ids = seen.map(row => row.id);
  assert.ok(ids.includes(mine.body.id));
  assert.ok(!ids.includes(foreign.body.id) && !ids.includes(mixed.body.id), JSON.stringify(ids));
  assert.ok(seen.every(row => row.pipelines.every(p => p.id === pipeA.id)));
  for (const id of [foreign.body.id, mixed.body.id, 999999]) {
    const r = await call(hrCookie, 'DELETE', `/invites/${id}`);
    assert.deepEqual([r.status, r.body], [404, NO_INVITE], String(id));
  }
  assert.equal(db.prepare('SELECT revoked_at FROM invites WHERE id=?').pluck().get(foreign.body.id), null);
  assert.equal((await call(hrCookie, 'DELETE', `/invites/${mine.body.id}`)).status, 200);
  // журнал: строки о чужих приглашениях кадровику не видны
  const journal = async q =>
    (await call(hrCookie, 'GET', `/reports/journal?types=access&q=${encodeURIComponent(q)}`)).body.map(i => i.event);
  // своё: приглашение и отзыв
  assert.equal((await journal('Своё кадровика')).length, 2);
  assert.deepEqual(await journal('Чужое кадровику'), []);
  assert.deepEqual(await journal('Пополам'), []);
  assert.equal(
    (await call(owner, 'GET', `/reports/journal?types=access&q=${encodeURIComponent('Пополам')}`)).body.length,
    1,
  );
  // без settings.users — 403
  const plain = await login((await newUser(staffRole.id)).email);
  for (const [method, path] of [
    ['GET', '/invites'],
    ['POST', '/invites'],
    ['DELETE', `/invites/${foreign.body.id}`],
  ]) {
    const r = await call(plain, method, path, method === 'POST' ? {} : undefined);
    assert.deepEqual([r.status, r.body], [403, DENIED], `${method} ${path}`);
  }
});

test('роль с действующим приглашением не удаляется — 409', async () => {
  const role = await newRole({ name: 'Гостевая под приглашение', kind: 'guest', rights: [] });
  const sent = (await invite(owner, { role_id: role.id })).body;
  const blocked = await call(owner, 'DELETE', `/roles/${role.id}`);
  assert.deepEqual(
    [blocked.status, blocked.body],
    [409, { error: 'На роль есть действующие приглашения: отзовите их' }],
  );
  assert.ok(db.prepare('SELECT 1 FROM roles WHERE id=?').get(role.id));
  // отозванное не мешает: роль удаляется, старые приглашения уходят вместе с ней
  assert.equal((await call(owner, 'DELETE', `/invites/${sent.id}`)).status, 200);
  const removed = await call(owner, 'DELETE', `/roles/${role.id}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(db.prepare('SELECT COUNT(*) FROM invites WHERE role_id=?').pluck().get(role.id), 0);
  // принятое приглашение тоже не держит роль: её гость переводится на другую гостевую
  const role2 = await newRole({ name: 'Гостевая принятая', kind: 'guest', rights: [] });
  const taken = await accept((await invite(owner, { role_id: role2.id })).body.token);
  assert.equal(taken.status, 201);
  const moved = await call(owner, 'DELETE', `/roles/${role2.id}?move_to=${guestRole.id}`);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(roleOf(taken.body.id), guestRole.id);
});

test('в базе только хеш токена', async () => {
  const { id, token } = (await invite(owner)).body;
  const row = db.prepare('SELECT * FROM invites WHERE id=?').get(id);
  assert.notEqual(row.token_hash, token);
  assert.equal(row.token_hash, createHash('sha256').update(token).digest('hex'));
  assert.ok(!JSON.stringify(row).includes(token));
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM access_activity').all()).includes(token));
});

test('перебор: 21-я попытка с неверным токеном — 429, настоящая ссылка с того же адреса работает (Ruling 8)', async () => {
  loginFailures.clear();
  const { token } = (await invite(owner)).body;
  for (let i = 0; i < 25; i++) {
    const r = i % 2 ? await call('', 'GET', `/invite/${fakeToken()}`) : await accept(fakeToken());
    // токен не по форме, несуществующий — один счётчик адреса
    assert.deepEqual([r.status, r.body], i < 20 ? [404, DEAD] : [429, r.body], String(i));
  }
  for (const [method, path] of [
    ['GET', `/invite/${fakeToken()}`],
    ['POST', `/invite/${fakeToken()}`],
    ['GET', '/invite/short'],
  ]) {
    const response = await fetch(t.base + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body:
        method === 'POST'
          ? JSON.stringify({ name: 'Г', email: 'brute@example.test', password: 'guest-password' })
          : undefined,
    });
    assert.equal(response.status, 429, `${method} ${path}`);
    assert.ok(Number(response.headers.get('retry-after')) > 0);
  }
  // на боевом у всех посетителей один адрес (шлюз Docker): шум случайными токенами не запирает настоящую ссылку
  const page = await call('', 'GET', `/invite/${token}`);
  assert.deepEqual([page.status, page.body], [200, { account: 'today CRM' }]);
  const email = 'after-noise@example.test';
  assert.equal((await accept(token, { email })).status, 201);
  assert.equal(countEmail(email), 1);
  // принятая ссылка — снова неверный токен: счётчик адреса, 429
  assert.equal((await call('', 'GET', `/invite/${token}`)).status, 429);
  // вход сотрудников предел приглашений не трогает
  assert.equal(
    (await call('', 'POST', '/login', { email: 'admin@example.test', password: 'passphrase-for-tests' })).status,
    200,
  );
  loginFailures.clear();
});

test('база до приглашений: журнал прав пересобирается с видом «invite», строки и номера на месте', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { default: Database } = await import('better-sqlite3');
  const { createDb } = await import('../server/db.js');
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-invites-migrate-'));
  try {
    const file = join(dir, 'crm.db');
    const prepared = createDb(file);
    // журнал прав, как до гостей: вид записи только 'role' и 'user'
    prepared.exec(`DROP TABLE access_activity;
      CREATE TABLE access_activity (id INTEGER PRIMARY KEY,
        target_type TEXT NOT NULL CHECK(target_type IN ('role','user')), target_id INTEGER NOT NULL,
        target_name TEXT NOT NULL DEFAULT '', user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        event TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO access_activity (id,target_type,target_id,target_name,event,created_at)
        VALUES (7,'role',3,'Стажёр','Роль «Стажёр» создана','2026-11-30 10:00:00');
      DROP TABLE invites;`);
    prepared.close();
    const old = new Database(file);
    assert.throws(() =>
      old.prepare("INSERT INTO access_activity (target_type,target_id,event) VALUES ('invite',1,'x')").run(),
    );
    old.close();
    const db2 = createDb(file);
    assert.deepEqual(
      db2.prepare('SELECT id,target_type,target_id,target_name,event,created_at FROM access_activity').all(),
      [
        {
          id: 7,
          target_type: 'role',
          target_id: 3,
          target_name: 'Стажёр',
          event: 'Роль «Стажёр» создана',
          created_at: '2026-11-30 10:00:00',
        },
      ],
    );
    db2.prepare("INSERT INTO access_activity (target_type,target_id,event) VALUES ('invite',1,'x')").run();
    assert.ok(db2.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_access_activity_target'").get());
    assert.ok(db2.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='invites'").get());
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Правки ревью приглашений ───────────────────────────────────────────────────────────────────────────────────────
test('гостевая роль со ссылкой не становится обычной; ссылка на ставшую обычной роль — 404, сотрудника нет', async () => {
  loginFailures.clear();
  const role = await newRole({ name: 'Гостевая со ссылкой', kind: 'guest', rights: [] });
  const sent = (await invite(owner, { role_id: role.id })).body;
  const kind = () => db.prepare('SELECT kind FROM roles WHERE id=?').pluck().get(role.id);
  // действующее приглашение держит вид роли, как сотрудник на ней
  const toStaff = await call(owner, 'PATCH', `/roles/${role.id}`, { kind: 'staff' });
  assert.deepEqual([toStaff.status, toStaff.body], [400, KIND_CHANGE]);
  assert.equal(kind(), 'guest');

  // вид сменён мимо проверки (откат на прежнюю версию, правка базы): ссылка не даёт учётку сотрудника
  db.prepare("UPDATE roles SET kind='staff' WHERE id=?").run(role.id);
  const email = 'staff-by-link@example.test';
  const r = await accept(sent.token, { email });
  assert.deepEqual([r.status, r.body], [404, DEAD]);
  assert.equal(countEmail(email), 0);
  assert.deepEqual(db.prepare('SELECT accepted_at,user_id FROM invites WHERE id=?').get(sent.id), {
    accepted_at: null,
    user_id: null,
  });
  const page = await call('', 'GET', `/invite/${sent.token}`);
  assert.deepEqual([page.status, page.body], [404, DEAD]);
  db.prepare("UPDATE roles SET kind='guest' WHERE id=?").run(role.id);

  // отозванное приглашение вид роли не держит
  assert.equal((await call(owner, 'DELETE', `/invites/${sent.id}`)).status, 200);
  const moved = await call(owner, 'PATCH', `/roles/${role.id}`, { kind: 'staff' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(kind(), 'staff');
  loginFailures.clear();
});

test('предел приглашений и предел входа — разные счётчики: почта «invite:<адрес>» во входе ссылку не закрывает', async () => {
  loginFailures.clear();
  const { token } = (await invite(owner)).body;
  for (const email of ['invite:127.0.0.1', 'invite:::ffff:127.0.0.1'])
    for (let i = 0; i < 20; i++) {
      const r = await call('', 'POST', '/login', { email, password: 'wrong-password' });
      assert.equal(r.status, 401, `${email} ${i}`);
    }
  // сам вход с этой «почтой» упёрся в предел
  assert.equal(
    (await call('', 'POST', '/login', { email: 'invite:127.0.0.1', password: 'wrong-password' })).status,
    429,
  );
  const page = await call('', 'GET', `/invite/${token}`);
  assert.deepEqual([page.status, page.body], [200, { account: 'today CRM' }]);
  loginFailures.clear();
});

test('занятая почта при принятии считается попыткой: после 20 ответов 409 — 429, приглашение действует', async () => {
  loginFailures.clear();
  const { id, token } = (await invite(owner)).body;
  for (let i = 0; i < 20; i++) {
    const r = await accept(token, { email: 'admin@example.test' });
    assert.deepEqual([r.status, r.body], [409, { error: 'Email уже используется' }], String(i));
  }
  const email = 'after-oracle@example.test';
  const blocked = await accept(token, { email });
  assert.equal(blocked.status, 429, JSON.stringify(blocked.body));
  assert.equal(countEmail(email), 0);
  assert.equal(db.prepare('SELECT accepted_at FROM invites WHERE id=?').pluck().get(id), null);
  // предел — у этой ссылки: другая ссылка и неверные токены с того же адреса его не наследуют
  const other = (await invite(owner)).body;
  assert.deepEqual((await call('', 'GET', `/invite/${other.token}`)).status, 200);
  assert.deepEqual((await call('', 'GET', `/invite/${fakeToken()}`)).body, DEAD);
  assert.equal((await call('', 'GET', `/invite/${token}`)).status, 429, 'страница этой ссылки тоже заперта');
  loginFailures.clear();
  assert.equal((await accept(token, { email })).status, 201);
});

// ── Автор приглашения ────────────────────────────────────────────────────────────
test('ссылка не переживает автора: отключённый автор — его приглашения отозваны, принять нельзя', async () => {
  loginFailures.clear();
  const hrRole = await newRole({
    name: 'Кадровик-автор',
    rights: ['settings.users'],
    deal_scope: 'all',
    pipeline_scope: 'all',
  });
  const hr = await newUser(hrRole.id);
  const hrCookie = await login(hr.email);
  const first = (await invite(hrCookie)).body,
    second = (await invite(hrCookie)).body,
    mine = (await invite(owner)).body;
  assert.ok(first.token && second.token && mine.token);
  // отключение по кнопке: действующие приглашения автора отозваны, в журнале — кто отключил
  const off = await call(owner, 'POST', `/users/${hr.id}/disable`, {});
  assert.equal(off.status, 200, JSON.stringify(off.body));
  const revoked = db
    .prepare('SELECT COUNT(*) FROM invites WHERE created_by=? AND revoked_at IS NOT NULL')
    .pluck()
    .get(hr.id);
  assert.equal(revoked, 2);
  const journalText = db
    .prepare("SELECT event FROM access_activity WHERE target_type='invite' AND target_id=?")
    .pluck()
    .all(first.id)
    .join('\n');
  assert.match(journalText, /приглашение отозвано: автор отключён/);
  for (const token of [first.token, second.token]) {
    assert.deepEqual((await call('', 'GET', `/invite/${token}`)).body, DEAD);
    assert.deepEqual((await accept(token)).body, DEAD);
  }
  // приглашения других авторов не тронуты
  assert.equal((await call('', 'GET', `/invite/${mine.token}`)).status, 200);
  loginFailures.clear();
});

test('автор отключён в базе или потерял право — принятие 404 «Приглашение не действует» и считается попыткой', async () => {
  loginFailures.clear();
  const hrRole = await newRole({
    name: 'Кадровик, которого урежут',
    rights: ['settings.users'],
    deal_scope: 'all',
    pipeline_scope: 'all',
  });
  const hr = await newUser(hrRole.id);
  const hrCookie = await login(hr.email);
  // отключён мимо кнопки (правка базы, срок): приглашение живо, но автор больше не может так пригласить
  const lone = (await invite(hrCookie)).body;
  db.prepare('UPDATE users SET disabled_at=? WHERE id=?').run(1, hr.id);
  const before = db.prepare('SELECT COUNT(*) FROM users').pluck().get();
  assert.deepEqual((await call('', 'GET', `/invite/${lone.token}`)).body, DEAD);
  assert.deepEqual((await accept(lone.token)).body, DEAD);
  assert.equal(db.prepare('SELECT COUNT(*) FROM users').pluck().get(), before);
  // включён снова — ссылка действует (приглашение не отзывалось)
  db.prepare('UPDATE users SET disabled_at=NULL WHERE id=?').run(hr.id);
  assert.equal((await call('', 'GET', `/invite/${lone.token}`)).status, 200);
  // роль автора урезана: без «Пользователей» и на назначенных воронках без воронки приглашения — ссылка не действует
  const narrowed = (await invite(hrCookie)).body;
  const pipesRole = await newRole({
    name: 'Кадровик на чужой воронке',
    rights: ['settings.users'],
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  const moved = await call(owner, 'PATCH', `/users/${hr.id}`, { role_id: pipesRole.id, pipeline_ids: [pipeB.id] });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual((await accept(narrowed.token)).body, DEAD);
  const noRight = await newRole({ name: 'Без пользователей', rights: [], deal_scope: 'all', pipeline_scope: 'all' });
  const r = await call(owner, 'PATCH', `/users/${hr.id}`, { role_id: noRight.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await accept(narrowed.token)).body, DEAD);
  // контроль: та же роль, что при приглашении, — ссылка снова действует
  const back = await call(owner, 'PATCH', `/users/${hr.id}`, { role_id: hrRole.id });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal((await call('', 'GET', `/invite/${narrowed.token}`)).status, 200);
  // неудачи по живой ссылке считаются по ней: после 20 — 429 именно ей
  db.prepare('UPDATE users SET disabled_at=? WHERE id=?').run(1, hr.id);
  loginFailures.clear();
  for (let i = 0; i < 20; i++) assert.deepEqual((await accept(narrowed.token)).body, DEAD, String(i));
  assert.equal((await accept(narrowed.token)).status, 429);
  db.prepare('UPDATE users SET disabled_at=NULL WHERE id=?').run(hr.id);
  loginFailures.clear();
});
