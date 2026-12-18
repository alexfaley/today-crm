// Маршруты: каталог прав и роли («Виды ролей», «Защита от повышения прав», «Журнал»).
// Можно ли менять роль и не шире ли она своей — решает политика (server/access/policy.js); здесь — проверка данных,
// запись и журнал.
import { db, fail, int, accessEvent } from '../core.js';
import { need, needAny, signedIn } from '../access/route-access.js';
import { RIGHTS, ALL_RIGHTS, isRight, guestAllowed } from '../access/catalog.js';
import {
  mayChangeRole,
  mayAssignRole,
  can,
  roleWithin,
  roleContent,
  roleChangeError,
  guestKindChange,
  scopeConflict,
  mayMoveRoleHolders,
  mayReadAccessHistory,
  historyPipelineNames,
  GUEST_KIND_CHANGE,
} from '../access/policy.js';
import { nextRoleId } from '../access/migrate.js';
import { roleHasActiveInvites } from './invites.js';
import { roleDiffText, roleSummaryText, roleMovedText, accessHistory } from '../access/access-log.js';

const DENIED = 'Нет прав на это действие';
const KINDS = ['staff', 'guest'];
const DEAL_SCOPES = ['all', 'group', 'own'];
const PIPELINE_SCOPES = ['all', 'assigned'];

const nowSec = () => Math.floor(Date.now() / 1000);
const roleRow = id => (id ? db.prepare('SELECT * FROM roles WHERE id=?').get(id) : undefined);

// роль для ответа: действующие права (как их видит политика) и число включённых сотрудников
const ACTIVE_USERS =
  'SELECT COUNT(*) n FROM users WHERE role_id=? AND disabled_at IS NULL AND (access_until IS NULL OR access_until>?)';
function roleView(row) {
  const content = roleContent(row);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    builtin: row.builtin,
    rights: content.rights,
    deal_scope: content.dealScope,
    pipeline_scope: content.pipelineScope,
    users: db.prepare(ACTIVE_USERS).get(row.id, nowSec()).n,
  };
}

// название без учёта регистра (кириллица тоже: lower() в SQLite знает только латиницу)
const nameKey = name => name.toLocaleLowerCase('ru-RU');
const nameTaken = (name, exceptId) =>
  db
    .prepare('SELECT id,name FROM roles')
    .all()
    .some(r => r.id !== exceptId && nameKey(r.name) === nameKey(name));

// тело запроса поверх base → { role } или { error }. Поля, которых нет в теле, берутся из base
function roleInput(body, base, exceptId) {
  const pick = key => (Object.hasOwn(body, key) ? body[key] : base[key]);
  const name = typeof pick('name') === 'string' ? pick('name').trim() : '';
  if (!name || name.length > 80) return { error: 'Укажите название роли до 80 знаков' };
  if (nameTaken(name, exceptId)) return { error: 'Роль с таким названием уже есть' };
  const kind = pick('kind');
  if (!KINDS.includes(kind)) return { error: 'Проверьте вид роли' };
  const rights = pick('rights');
  if (!Array.isArray(rights) || rights.some(code => typeof code !== 'string')) return { error: 'Проверьте права роли' };
  const unknown = rights.find(code => !isRight(code));
  if (unknown) return { error: 'Неизвестное право: ' + unknown };
  const notForGuest = kind === 'guest' && rights.find(code => !guestAllowed(code));
  if (notForGuest) return { error: 'Гостевой роли нельзя: ' + notForGuest };
  const dealScope = pick('deal_scope');
  if (!DEAL_SCOPES.includes(dealScope)) return { error: 'Проверьте видимость сделок' };
  const pipelineScope = pick('pipeline_scope');
  if (!PIPELINE_SCOPES.includes(pipelineScope)) return { error: 'Проверьте воронки роли' };
  const role = {
    name,
    kind,
    // порядок каталога, без повторов
    rights: ALL_RIGHTS.filter(code => rights.includes(code)),
    // гость видит все сделки назначенных воронок: воронки всегда «только назначенные», видимость — «все»
    dealScope: kind === 'guest' ? 'all' : dealScope,
    pipelineScope: kind === 'guest' ? 'assigned' : pipelineScope,
  };
  // несовместимые сочетания прав и видимости не сохраняются
  const conflict = scopeConflict(role.rights, role.dealScope, role.pipelineScope);
  if (conflict) return { error: conflict };
  return { role };
}

// сотрудник с ролью — для решения политики об истории (mayReadAccessHistory → mayManageUser)
const historyUser = id =>
  id
    ? db
        .prepare(
          'SELECT u.id,u.group_id,u.role_id,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u LEFT JOIN roles r ON r.id=u.role_id WHERE u.id=?',
        )
        .get(id)
    : undefined;

export default function registerRolesRoutes(app) {
  // каталог прав — любому вошедшему: по нему браузер прячет кнопки
  app.get('/api/rights', signedIn, (_req, res) => res.json(RIGHTS));

  app.get('/api/roles', needAny('settings.roles', 'settings.users'), (_req, res) =>
    res.json(
      db
        .prepare(
          "SELECT * FROM roles ORDER BY CASE kind WHEN 'owner' THEN 0 ELSE 1 END,builtin IS NULL,name COLLATE NOCASE,id",
        )
        .all()
        .map(roleView),
    ),
  );

  // новая роль; copy_of — копия другой роли: поля, которых нет в теле, берутся из неё
  app.post('/api/roles', need('settings.roles'), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let base = { name: '', kind: 'staff', rights: [], deal_scope: 'own', pipeline_scope: 'all' };
    let source = null;
    if (Object.hasOwn(body, 'copy_of')) {
      source = roleRow(int(body.copy_of));
      if (!source) return fail(res, 400, 'Роль для копии не найдена');
      const content = roleContent(source);
      base = {
        name: `${source.name} (копия)`,
        // копия роли администратора — обычная роль со всеми правами: вторую роль владельца завести нельзя
        kind: source.kind === 'owner' ? 'staff' : source.kind,
        rights: content.rights,
        deal_scope: content.dealScope,
        pipeline_scope: content.pipelineScope,
      };
    }
    const input = roleInput(body, base, null);
    if (input.error) return fail(res, 400, input.error);
    const role = input.role;
    if (!roleWithin(req, role.rights, role.dealScope, role.pipelineScope)) return fail(res, 403, DENIED);
    const id = db.transaction(() => {
      const newId = db
        .prepare(
          'INSERT INTO roles (id,name,kind,builtin,rights_json,deal_scope,pipeline_scope,updated_at) VALUES (?,?,?,NULL,?,?,?,?)',
        )
        .run(
          // номер удалённой роли не переходит к новой (nextRoleId)
          nextRoleId(db),
          role.name,
          role.kind,
          JSON.stringify(role.rights),
          role.dealScope,
          role.pipelineScope,
          Date.now(),
        ).lastInsertRowid;
      accessEvent(
        'role',
        newId,
        role.name,
        req.user.id,
        source
          ? `Роль «${role.name}» скопирована из «${source.name}»; ${roleSummaryText(role)}`
          : `Роль «${role.name}» создана; ${roleSummaryText(role)}`,
      );
      return newId;
    })();
    res.status(201).json(roleView(roleRow(id)));
  });

  app.patch('/api/roles/:id', need('settings.roles'), (req, res) => {
    const old = roleRow(int(req.params.id));
    if (!old) return fail(res, 404, 'Роль не найдена');
    if (!mayChangeRole(req, old)) return fail(res, 403, DENIED);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const content = roleContent(old);
    const before = { name: old.name, kind: old.kind, ...content };
    const input = roleInput(
      body,
      {
        name: old.name,
        kind: old.kind,
        rights: content.rights,
        deal_scope: content.dealScope,
        pipeline_scope: content.pipelineScope,
      },
      old.id,
    );
    if (input.error) return fail(res, 400, input.error);
    const role = input.role;
    // у встроенной роли вид не меняется: по нему запуск узнаёт заготовку
    if (old.builtin && role.kind !== old.kind) return fail(res, 400, 'У встроенной роли вид не меняется');
    if (!roleWithin(req, role.rights, role.dealScope, role.pipelineScope)) return fail(res, 403, DENIED);
    // роль с людьми не переходит границу гостя: это та же смена роли, только всем сразу. Действующее
    // приглашение — будущий носитель: по ссылке на ставшую обычной роль человек со стороны получил бы учётку сотрудника
    if (
      guestKindChange(old, role) &&
      (db.prepare('SELECT 1 FROM users WHERE role_id=? LIMIT 1').get(old.id) || roleHasActiveInvites(old.id))
    )
      return fail(res, 400, GUEST_KIND_CHANGE);
    db.transaction(() => {
      db.prepare(
        'UPDATE roles SET name=?,kind=?,rights_json=?,deal_scope=?,pipeline_scope=?,updated_at=? WHERE id=?',
      ).run(role.name, role.kind, JSON.stringify(role.rights), role.dealScope, role.pipelineScope, Date.now(), old.id);
      const diff = roleDiffText(before, role);
      if (diff) accessEvent('role', old.id, role.name, req.user.id, `Роль «${old.name}»: ${diff}`);
    })();
    res.json(roleView(roleRow(old.id)));
  });

  // удалить роль; сотрудники на ней (и отключённые тоже) переводятся на move_to
  app.delete('/api/roles/:id', need('settings.roles'), (req, res) => {
    const old = roleRow(int(req.params.id));
    if (!old) return fail(res, 404, 'Роль не найдена');
    if (!mayChangeRole(req, old)) return fail(res, 403, DENIED);
    // встроенную запуск заведёт заново (migrateRoles), и занятое имя остановило бы его
    if (old.builtin) return fail(res, 409, 'Встроенную роль нельзя удалить');
    // по действующему приглашению гость получил бы удалённую роль; старые приглашения роль не держат
    if (roleHasActiveInvites(old.id)) return fail(res, 409, 'На роль есть действующие приглашения: отзовите их');
    const holders = db.prepare('SELECT COUNT(*) n FROM users WHERE role_id=?').get(old.id).n;
    let target = null;
    if (req.query.move_to !== undefined) {
      target = roleRow(int(req.query.move_to));
      if (!target || target.id === old.id) return fail(res, 400, 'Выберите другую роль для сотрудников');
      // через границу гостя — нельзя, гостевую на гостевую — можно
      const targetError = roleChangeError(old, target);
      if (targetError) return fail(res, 400, targetError);
      if (!mayAssignRole(req, target)) return fail(res, 403, DENIED);
      // перенос — кадровое действие над каждым сотрудником роли: свой отдел, свои воронки (политика)
      if (!mayMoveRoleHolders(req, old.id)) return fail(res, 403, DENIED);
    }
    if (holders && !target)
      return fail(res, 409, `На роли сотрудников: ${holders}. Выберите роль, на которую их перевести`);
    db.transaction(() => {
      if (holders) {
        // строка в истории каждого переведённого (и отключённого тоже): роль у него сменилась без правки его окна
        const moved = db.prepare('SELECT id,name FROM users WHERE role_id=? ORDER BY id').all(old.id);
        db.prepare('UPDATE users SET role_id=? WHERE role_id=?').run(target.id, old.id);
        for (const user of moved)
          accessEvent('user', user.id, user.name, req.user.id, `${user.name}: ${roleMovedText(old.name, target.name)}`);
      }
      // принятые, истёкшие и отозванные приглашения уходят вместе с ролью (ссылка на неё в invites.role_id);
      // в журнале прав строки о них остаются
      db.prepare('DELETE FROM invites WHERE role_id=?').run(old.id);
      db.prepare('DELETE FROM roles WHERE id=?').run(old.id);
      accessEvent(
        'role',
        old.id,
        old.name,
        req.user.id,
        holders
          ? `Роль «${old.name}» удалена, сотрудники переведены на «${target.name}»: ${holders}`
          : `Роль «${old.name}» удалена`,
      );
    })();
    res.json({ ok: true, moved: holders });
  });

  // история прав роли или сотрудника: последние 20 строк журнала прав, новые сверху. Кому можно —
  // решает политика: роль — с settings.roles, сотрудник — с settings.users и только тот, кого кадровик правит
  app.get('/api/access-history', needAny('settings.roles', 'settings.users'), (req, res) => {
    const type = req.query.type;
    if (type !== 'role' && type !== 'user') return fail(res, 400, 'Проверьте вид записи');
    const id = int(req.query.id);
    // право на вид записи — до поиска самой записи: без него ответ не выдаёт, есть ли роль с этим номером
    if (!can(req, type === 'role' ? 'settings.roles' : 'settings.users')) return fail(res, 403, DENIED);
    const target = type === 'role' ? roleRow(id) : historyUser(id);
    if (!target) return fail(res, 404, 'Не найдено');
    if (!mayReadAccessHistory(req, type, target)) return fail(res, 403, DENIED);
    // чужие воронки кадровика на «назначенных» в строках истории закрыты (как в окне сотрудника, shownPipelines)
    res.json(accessHistory(db, type, target.id, { pipelineNames: historyPipelineNames(req) }));
  });
}
