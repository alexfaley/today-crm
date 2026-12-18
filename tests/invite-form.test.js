// Окно «Пригласить гостя» и список приглашений: тело срока доступа, подписи, ссылка
// и зеркало права приглашать (mayInviteGuestAuth ↔ mayInviteGuest сервера).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCESS_CHOICES,
  accessBody,
  accessLabel,
  inviteStatusText,
  inviteUrl,
  linkLifeText,
  minAccessDate,
} from '../src/invite-form.js';

test('accessBody по выбору', () => {
  assert.deepEqual(accessBody('14'), { days: 14 });
  assert.deepEqual(accessBody('7'), { days: 7 });
  assert.deepEqual(accessBody('90'), { days: 90 });
  assert.deepEqual(accessBody('forever'), { forever: true });
  assert.deepEqual(accessBody('date', '2026-12-15'), { until: '2026-12-15' });
  assert.equal(accessBody('date', ''), null);
  assert.equal(accessBody('date'), null);
  assert.equal(accessBody('date', '15.12.2026'), null);
  // дней, которых нет в выборе, сервер не примет — и окно их не шлёт
  assert.equal(accessBody('10'), null);
  assert.equal(accessBody(''), null);
  assert.deepEqual(
    ACCESS_CHOICES.map(([key]) => key),
    ['forever', '7', '14', '30', '90', 'date'],
  );
});

test('тело срока из окна сервер принимает, дата — не раньше завтрашней по Москве', async () => {
  const { accessUntilOf } = await import('../server/access/guest-access.js');
  const now = Math.floor(Date.parse('2026-12-03T22:30:00Z') / 1000); // 4 декабря 01:30 по Москве
  for (const [key] of ACCESS_CHOICES.filter(([key]) => key !== 'date'))
    assert.notEqual(accessUntilOf(accessBody(key), now), undefined, key);
  const tomorrow = minAccessDate(now * 1000);
  assert.equal(tomorrow, '2026-12-05');
  assert.notEqual(accessUntilOf(accessBody('date', tomorrow), now), undefined);
  assert.equal(accessUntilOf(accessBody('date', '2026-12-04'), now), undefined, 'сегодня по Москве — уже нельзя');
});

test('статусы приглашений', () => {
  assert.equal(inviteStatusText('active'), 'Действует');
  assert.equal(inviteStatusText('accepted'), 'Принято');
  assert.equal(inviteStatusText('expired'), 'Истекло');
  assert.equal(inviteStatusText('revoked'), 'Отозвано');
  assert.equal(inviteStatusText('что-то'), '—');
});

test('срок приглашения в списке', () => {
  assert.equal(accessLabel({ days: 14 }), '14 дней');
  assert.equal(accessLabel({ forever: true }), 'Бессрочно');
  assert.equal(accessLabel({ until: '2026-12-15' }), 'до 15 декабря 2026 г.');
  assert.equal(accessLabel(null), '—');
});

test('ссылка приглашения — адрес CRM и путь от сервера', () => {
  const saved = globalThis.location;
  globalThis.location = { origin: 'https://crm.example.test' };
  try {
    assert.equal(inviteUrl('/invite/abc'), 'https://crm.example.test/invite/abc');
  } finally {
    globalThis.location = saved;
  }
});

test('mayInviteGuestAuth совпадает с mayInviteGuest сервера', async () => {
  const { createDb } = await import('../server/db.js');
  const { ALL_RIGHTS } = await import('../server/access/catalog.js');
  const { accessFor, mayAssignPipelines, mayAssignRole, mayInviteGuest, roleContent, usePolicyDb } =
    await import('../server/access/policy.js');
  const { mayInviteGuestAuth, inviteRoles, invitePipelines } = await import('../src/access.js');
  const db = createDb(':memory:');
  usePolicyDb(db);
  try {
    const addRole = (name, kind, rights, deal_scope, pipeline_scope) =>
      Number(
        db
          .prepare(
            'INSERT INTO roles (name,kind,rights_json,deal_scope,pipeline_scope,updated_at) VALUES (?,?,?,?,?,1)',
          )
          .run(name, kind, JSON.stringify(rights), deal_scope, pipeline_scope).lastInsertRowid,
      );
    const addPipe = name => Number(db.prepare('INSERT INTO pipelines (name) VALUES (?)').run(name).lastInsertRowid);
    let mail = 0;
    const addUser = (roleId, pipes = []) => {
      const id = Number(
        db
          .prepare('INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,?)')
          .run(`Сотрудник ${mail}`, `invite-mirror-${mail++}@example.test`, 'x', roleId).lastInsertRowid,
      );
      for (const pipe of pipes)
        db.prepare('INSERT INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)').run(id, pipe);
      return id;
    };
    const pA = addPipe('Воронка А'),
      pB = addPipe('Воронка Б');
    const ownerRole = addRole('Владелец зеркала', 'owner', [], 'all', 'all');
    const hrAll = addRole('Кадровик всех', 'staff', ['settings.users', 'reports.day'], 'all', 'all');
    const hrPipes = addRole('Кадровик воронок', 'staff', ['settings.users', 'reports.day'], 'all', 'assigned');
    const hrGroup = addRole('Кадровик отдела', 'staff', ['settings.users', 'reports.day'], 'group', 'all');
    const hrNarrow = addRole('Кадровик без отчётов', 'staff', ['settings.users'], 'all', 'all');
    addRole('Гость с отчётом', 'guest', ['reports.day'], 'all', 'assigned');
    addRole('Гость без прав', 'guest', [], 'all', 'assigned');
    const people = [addUser(ownerRole), addUser(hrAll), addUser(hrPipes, [pA]), addUser(hrGroup), addUser(hrNarrow)];
    const roleRows = db.prepare('SELECT * FROM roles').all();
    const roles = roleRows.map(row => {
      const content = roleContent(row);
      return {
        id: row.id,
        name: row.name,
        kind: row.kind,
        rights: content.rights,
        deal_scope: content.dealScope,
        pipeline_scope: content.pipelineScope,
      };
    });
    const pipelines = [{ id: pA }, { id: pB }];
    const pipeSets = [[], [pA], [pB], [pA, pB]];
    // сколько сочетаний сервер разрешил: зеркало сверяется и на «да», и на «нет»
    let allowed = 0,
      total = 0;
    for (const id of people) {
      const row = db
        .prepare(
          'SELECT u.id,u.group_id,u.role_id,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=?',
        )
        .get(id);
      const access = accessFor(row);
      const req = { access, user: { id } };
      const auth = {
        id,
        role_id: row.role_id,
        role_kind: access.kind,
        rights: ALL_RIGHTS.filter(code => access.rights.has(code)),
        deal_scope: access.dealScope,
        pipeline_scope: access.pipelineScope,
        pipeline_ids:
          access.pipelineScope === 'all'
            ? null
            : db.prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=?').pluck().all(id),
      };
      for (const roleRow of roleRows)
        for (const ids of pipeSets) {
          const view = roles.find(r => r.id === roleRow.id);
          total++;
          if (mayInviteGuest(req, roleRow, ids)) allowed++;
          assert.equal(
            mayInviteGuestAuth(auth, view, ids),
            mayInviteGuest(req, roleRow, ids),
            `сотрудник ${id}, роль «${roleRow.name}», воронки [${ids}]`,
          );
        }
      // роли и воронки окна — ровно те, что сервер разрешит
      assert.deepEqual(
        inviteRoles(auth, roles).map(r => r.id),
        roleRows.filter(r => r.kind === 'guest' && mayAssignRole(req, r)).map(r => r.id),
        `роли, сотрудник ${id}`,
      );
      assert.deepEqual(
        invitePipelines(auth, pipelines).map(p => p.id),
        [pA, pB].filter(pid => mayAssignPipelines(req, [pid])),
        `воронки, сотрудник ${id}`,
      );
    }
    assert.ok(allowed > 0 && allowed < total, `разрешено ${allowed} из ${total}`);
    // администратор зовёт на любую гостевую роль; без /api/me или без списка ролей — никого
    const guestIds = roleRows.filter(r => r.kind === 'guest').map(r => r.id);
    assert.deepEqual(
      inviteRoles({ role_kind: 'owner' }, roles).map(r => r.id),
      guestIds,
    );
    assert.deepEqual(inviteRoles(null, roles), []);
    assert.deepEqual(inviteRoles({ role_kind: 'owner' }, null), []);
  } finally {
    usePolicyDb(null);
    db.close();
  }
});

test('срок ссылки под окном — expires_at из ответа, а не «7 дней» (финальное ревью этапа 4, пункт 6)', () => {
  const now = Date.parse('2026-12-03T09:00:00Z');
  // неделя: 10 декабря 12:00 МСК
  assert.equal(
    linkLifeText(Math.floor(now / 1000) + 7 * 86400, now),
    'Ссылка одноразовая и действует до 10 декабря в 12:00 (МСК). Покажем её только сейчас.',
  );
  // доступ «до 5 декабря» короче недели: ссылка — до конца 5 декабря по Москве
  assert.equal(
    linkLifeText(Date.parse('2026-12-05T23:59:59+03:00') / 1000, now),
    'Ссылка одноразовая и действует до 5 декабря в 23:59 (МСК). Покажем её только сейчас.',
  );
  // другой год — с годом
  assert.match(linkLifeText(Date.parse('2027-01-02T10:00:00+03:00') / 1000, now), /до 2 января 2027 г\./);
  assert.equal(linkLifeText(undefined, now), 'Ссылка одноразовая. Покажем её только сейчас.');
});

test('«Бессрочно» у доступа гостя — своя строка, «Без срока» задач не задевает', async () => {
  const en = (await import('../src/i18n/en.js')).default;
  const sr = (await import('../src/i18n/sr.js')).default;
  assert.equal(ACCESS_CHOICES.find(([key]) => key === 'forever')[1], 'Бессрочно');
  assert.equal(en['Бессрочно'], 'No end date');
  assert.equal(en['Без срока'], 'No due date');
  assert.ok(sr['Бессрочно'] && sr['Бессрочно'] !== sr['Без срока']);
});
