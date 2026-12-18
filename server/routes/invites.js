// Маршруты: приглашения гостей. Кадровик заводит приглашение
// (роль, воронки, срок), отдаёт ссылку /invite/<токен>, гость открывает её без входа и заводит себе учётку.
// Токен — 32 случайных байта (base64url, 43 знака), в базе только его sha256; ссылка одноразовая и живёт 7 дней.
// Гости включаются настройкой TODAY_CRM_GUESTS=1: без неё все маршруты приглашений отвечают 404.
// Кто может приглашать и чьи приглашения видны — решает политика (mayInviteGuest, seeInvite); здесь — данные и запись.
import { randomBytes } from 'node:crypto';
import {
  db,
  fail,
  int,
  required,
  hashPassword,
  setSession,
  tokenHash,
  accessEvent,
  limitState,
  loginLimit,
  recordLoginFailure,
  readLoginUser,
} from '../core.js';
import { need, open } from '../access/route-access.js';
import { can, mayInviteGuest, seeInvite } from '../access/policy.js';
import { authFail } from '../auth-log.js';
import { accessUntilOf, acceptedUntil, inviteTermText } from '../access/guest-access.js';
import { settingOn } from '../env.js';
import { signInBody } from './auth.js';

// гости включены; читается на каждом запросе — включение не требует перезапуска кода, только окружения
export const guestsEnabled = () => settingOn('GUESTS');

// у роли есть действующие приглашения: такую роль не удалить и не перевести через границу гостя —
// гость получил бы удалённую роль или учётку сотрудника (server/routes/roles.js)
export const roleHasActiveInvites = roleId =>
  !!db
    .prepare(
      'SELECT 1 FROM invites WHERE role_id=@id AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>@now',
    )
    .get({ id: roleId, now: Math.floor(Date.now() / 1000) });

// отключённый кадровик не оставляет после себя живых ссылок: его действующие приглашения отзываются вместе с
// отключением (в транзакции вызывающего, server/routes/users.js); запись в журнал — от того, кто отключил.
export function revokeInvitesOf(userId, actorId) {
  const now = Math.floor(Date.now() / 1000);
  const rows = db
    .prepare(
      'SELECT id,note FROM invites WHERE created_by=@id AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>@now',
    )
    .all({ id: userId, now });
  const revoke = db.prepare('UPDATE invites SET revoked_at=? WHERE id=?');
  for (const row of rows) {
    revoke.run(now, row.id);
    accessEvent('invite', row.id, row.note || 'Приглашение', actorId, 'приглашение отозвано: автор отключён');
  }
  return rows.length;
}

const DAY = 86400;
const INVITE_LIFE = 7 * DAY;
const ACTIVE_LIMIT = 100;
const NOTE_MAX = 120;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DENIED = 'Нет прав на это действие';
const OFF = 'Не найдено';
const DEAD = 'Приглашение не действует';
const NO_INVITE = 'Приглашение не найдено';
const NOT_ACTIVE = 'Приглашение уже не действует';
const PIPES_ERROR = 'Проверьте воронки';
const NO_GUEST_PIPES = 'Выберите воронки гостя';
// действующее приглашение: не принято, не отозвано, не истекло
const ACTIVE = 'accepted_at IS NULL AND revoked_at IS NULL AND expires_at>@now';
// роль приглашения всё ещё гостевая: ссылка не даёт учётку сотрудника, даже если вид роли сменили мимо проверки
const GUEST_ROLE = "role_id IN (SELECT id FROM roles WHERE kind='guest')";
// воронки приглашения удалены, пока ссылка ждала: гость без воронок не видел бы ничего — приглашение не действует
const PIPES_GONE = new Error('Воронки приглашения удалены');

const nowSec = () => Math.floor(Date.now() / 1000);
const statusOf = (row, now) =>
  row.revoked_at != null
    ? 'revoked'
    : row.accepted_at != null
      ? 'accepted'
      : row.expires_at <= now
        ? 'expired'
        : 'active';

export default function registerInvitesRoutes(app) {
  const roleRow = id => (id ? db.prepare('SELECT * FROM roles WHERE id=?').get(id) : undefined);
  const accountName = () => db.prepare("SELECT value FROM app_settings WHERE key='name'").pluck().get() || 'today CRM';

  app.post('/api/invites', need('settings.users'), (req, res) => {
    if (!guestsEnabled()) return fail(res, 404, OFF);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const role = roleRow(int(body.role_id));
    if (role?.kind !== 'guest') return fail(res, 400, 'Выберите гостевую роль');
    const raw = body.pipeline_ids;
    if (!Array.isArray(raw) || !raw.length) return fail(res, 400, NO_GUEST_PIPES);
    if (!raw.every(id => Number.isSafeInteger(id) && id > 0)) return fail(res, 400, PIPES_ERROR);
    const ids = [...new Set(raw)].sort((a, b) => a - b);
    // роль не шире своей, воронки в пределах своих; несуществующая у кадровика на назначенных — тоже 403
    if (!mayInviteGuest(req, role, ids)) return fail(res, 403, DENIED);
    const pipes = db
      .prepare('SELECT id,name FROM pipelines WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id')
      .all(JSON.stringify(ids));
    if (pipes.length !== ids.length) return fail(res, 400, PIPES_ERROR);
    const now = nowSec();
    const until = accessUntilOf(body.access, now);
    if (until === undefined) return fail(res, 400, 'Проверьте срок доступа');
    const note = body.note ?? '';
    if (typeof note !== 'string' || note.trim().length > NOTE_MAX)
      return fail(res, 400, `Для кого приглашение — до ${NOTE_MAX} знаков`);
    const label = note.trim();
    // доступ «до даты» кончается раньше недели — ссылка живёт не дольше него: принятая после даты дала бы гостя
    // с уже вышедшим сроком
    const expires = typeof body.access.until === 'string' ? Math.min(now + INVITE_LIFE, until) : now + INVITE_LIFE;
    const token = randomBytes(32).toString('base64url');
    const text =
      `приглашение${label ? ` для «${label}»` : ''}: роль «${role.name}», ` +
      `воронки ${pipes.map(p => `«${p.name}»`).join(', ')}, ${inviteTermText(body.access, now)}`;
    const id = db.transaction(() => {
      const active = db.prepare(`SELECT COUNT(*) FROM invites WHERE ${ACTIVE}`).pluck().get({ now });
      if (active >= ACTIVE_LIMIT) return null;
      const newId = Number(
        db
          .prepare(
            `INSERT INTO invites (token_hash,role_id,pipeline_ids_json,access_json,note,created_by,created_at,expires_at)
             VALUES (?,?,?,?,?,?,?,?)`,
          )
          .run(
            tokenHash(token),
            role.id,
            JSON.stringify(ids),
            JSON.stringify(body.access),
            label,
            req.user.id,
            now,
            expires,
          ).lastInsertRowid,
      );
      accessEvent('invite', newId, label || 'Приглашение', req.user.id, text);
      return newId;
    })();
    if (id == null) return fail(res, 400, `Не больше ${ACTIVE_LIMIT} действующих приглашений`);
    // токен показывается один раз: дальше в базе только его хеш
    res.status(201).json({ id, token, path: `/invite/${token}`, expires_at: expires });
  });

  // приглашения, которые кадровик видит, новые сверху; токена в ответе нет
  app.get('/api/invites', need('settings.users'), (req, res) => {
    if (!guestsEnabled()) return fail(res, 404, OFF);
    const now = nowSec();
    const names = new Map(
      db
        .prepare('SELECT id,name FROM pipelines')
        .all()
        .map(p => [p.id, p.name]),
    );
    const rows = db
      .prepare(
        `SELECT i.id,i.note,i.role_id,r.name role_name,i.pipeline_ids_json,i.access_json,i.created_at,i.expires_at,
           i.accepted_at,i.revoked_at,i.user_id,u.name user_name,a.name author_name
         FROM invites i JOIN roles r ON r.id=i.role_id LEFT JOIN users u ON u.id=i.user_id
           LEFT JOIN users a ON a.id=i.created_by
         ORDER BY i.created_at DESC,i.id DESC`,
      )
      .all();
    const out = [];
    for (const row of rows) {
      const ids = JSON.parse(row.pipeline_ids_json);
      if (!seeInvite(req, ids)) continue;
      out.push({
        id: row.id,
        note: row.note,
        role_id: row.role_id,
        role_name: row.role_name,
        // удалённая после приглашения воронка не показывается
        pipelines: ids.filter(pid => names.has(pid)).map(pid => ({ id: pid, name: names.get(pid) })),
        access: JSON.parse(row.access_json),
        status: statusOf(row, now),
        created_at: row.created_at,
        expires_at: row.expires_at,
        accepted_at: row.accepted_at,
        user_id: row.user_id,
        user_name: row.user_name,
        author_name: row.author_name,
      });
    }
    res.json(out);
  });

  // отзыв действующего приглашения: ссылка перестаёт открываться
  app.delete('/api/invites/:id', need('settings.users'), (req, res) => {
    if (!guestsEnabled()) return fail(res, 404, OFF);
    const row = db.prepare('SELECT id,note,pipeline_ids_json FROM invites WHERE id=?').get(int(req.params.id) ?? 0);
    if (!row || !seeInvite(req, JSON.parse(row.pipeline_ids_json))) return fail(res, 404, NO_INVITE);
    const now = nowSec();
    const revoked = db.transaction(() => {
      const changed = db
        .prepare(`UPDATE invites SET revoked_at=@now WHERE id=@id AND ${ACTIVE}`)
        .run({ now, id: row.id });
      if (changed.changes !== 1) return false;
      accessEvent('invite', row.id, row.note || 'Приглашение', req.user.id, 'приглашение отозвано');
      return true;
    })();
    if (!revoked) return fail(res, 409, NOT_ACTIVE);
    res.json({ ok: true });
  });

  // общее начало двух маршрутов без входа: гости включены, токен по форме и действующее приглашение, его автор всё
  // ещё может так пригласить. Нет такого, принято, истекло, отозвано — один ответ.
  // Пределы попыток (на боевом у всех посетителей один адрес — шлюз Docker, поэтому общий
  // счётчик по адресу запирал бы приглашения для всех):
  //   - неверный токен считается по адресу (invite:<адрес>) и запирает только дальнейшие ответы на неверные токены:
  //     шум случайными токенами не мешает гостю с настоящей ссылкой (подобрать 43 случайных знака нельзя, предел лишь
  //     срезает шум);
  //   - запрос с живым токеном считается по самому приглашению (invite-id:<номер>): занятая почта (409), автор, который
  //     больше не может так пригласить. Перебор почт по одной ссылке упирается в её предел.
  // Каждая засчитанная неудача — строка auth_fail для fail2ban (server/auth-log.js).
  // → строка приглашения или null (ответ уже отправлен)
  const ipKey = req => `invite:${req.ip}`;
  const inviteKey = id => `invite-id:${id}`;
  const tooMany = (res, state) => {
    res.set('Retry-After', String(Math.ceil((state.until - Date.now()) / 1000)));
    fail(res, 429, 'Слишком много попыток. Повторите позже');
  };
  // неудача по живому приглашению: счётчик приглашения и строка журнала входов
  const inviteFailure = (req, id) => {
    const key = inviteKey(id);
    recordLoginFailure(key, limitState(key).state);
    authFail(req, 'invite');
  };
  // автор приглашения всё ещё может так пригласить: включён, срок не вышел, право «Пользователи» и та же роль и
  // воронки в пределах его своих (mayInviteGuest). Удалённые после приглашения воронки не в счёт — их пропустит и
  // принятие.
  const authorStillMay = row => {
    const author = { user: { id: row.created_by } };
    const role = roleRow(row.role_id);
    const ids = db
      .prepare('SELECT id FROM pipelines WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id')
      .pluck()
      .all(row.pipeline_ids_json);
    return can(author, 'settings.users') && (ids.length === 0 || mayInviteGuest(author, role, ids));
  };
  const liveInvite = (req, res) => {
    if (!guestsEnabled()) {
      fail(res, 404, OFF);
      return null;
    }
    const token = req.params.token;
    const row = TOKEN.test(token)
      ? db
          .prepare(
            `SELECT i.id,i.pipeline_ids_json,i.access_json,i.role_id,i.created_by,a.name author_name
             FROM invites i LEFT JOIN users a ON a.id=i.created_by
             WHERE i.token_hash=@hash AND ${ACTIVE} AND i.${GUEST_ROLE}`,
          )
          .get({ hash: tokenHash(token), now: nowSec() })
      : undefined;
    if (!row) {
      const { key, state } = limitState(ipKey(req));
      if (state?.count >= loginLimit) {
        tooMany(res, state);
        return null;
      }
      recordLoginFailure(key, state);
      authFail(req, 'invite');
      fail(res, 404, DEAD);
      return null;
    }
    const { state } = limitState(inviteKey(row.id));
    if (state?.count >= loginLimit) {
      tooMany(res, state);
      return null;
    }
    if (!authorStillMay(row)) {
      inviteFailure(req, row.id);
      fail(res, 404, DEAD);
      return null;
    }
    return row;
  };

  // страница приглашения: только название CRM — ни роли, ни воронок, ни кадровика до принятия
  app.get('/api/invite/:token', open('приглашение гостя'), (req, res) => {
    if (!liveInvite(req, res)) return;
    res.json({ account: accountName() });
  });

  // принятие: учётка гостя с ролью, воронками и сроком приглашения, вход сразу (ответ — как у входа)
  app.post('/api/invite/:token', open('приглашение гостя'), (req, res) => {
    const invite = liveInvite(req, res);
    if (!invite) return;
    const { name, email, password } = req.body && typeof req.body === 'object' ? req.body : {};
    if (
      !required(name, 120) ||
      !required(email, 254) ||
      !email.includes('@') ||
      typeof password !== 'string' ||
      password.length < 10 ||
      password.length > 1024
    )
      return fail(res, 400, 'Укажите имя, email и пароль от 10 символов');
    const who = name.trim(),
      mail = email.trim().toLowerCase();
    // хеш пароля медленный (scrypt) — до транзакции, чтобы не держать запись базы
    const hash = hashPassword(password);
    let userId;
    try {
      userId = db.transaction(() => {
        const now = nowSec();
        // одноразовость: принять можно, только если приглашение всё ещё действует и роль гостевая — ровно одна строка
        const taken = db
          .prepare(
            `UPDATE invites SET accepted_at=@now
             WHERE id=@id AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>@now AND ${GUEST_ROLE}`,
          )
          .run({ now, id: invite.id });
        if (taken.changes !== 1) return null;
        const id = Number(
          db
            .prepare('INSERT INTO users (name,email,password_hash,role_id,access_until) VALUES (?,?,?,?,?)')
            .run(who, mail, hash, invite.role_id, acceptedUntil(JSON.parse(invite.access_json), now)).lastInsertRowid,
        );
        const pipes = db
          .prepare(
            'INSERT INTO user_pipelines (user_id,pipeline_id) SELECT ?,id FROM pipelines WHERE id IN (SELECT value FROM json_each(?))',
          )
          .run(id, invite.pipeline_ids_json);
        if (!pipes.changes) throw PIPES_GONE;
        db.prepare('UPDATE invites SET user_id=? WHERE id=?').run(id, invite.id);
        // запись о принятии пишет сам гость
        accessEvent('user', id, who, id, `${who}: принял приглашение от «${invite.author_name ?? '—'}»`);
        return id;
      })();
    } catch (error) {
      // занятая почта: транзакция откатилась целиком, приглашение действует дальше. Ответ выдаёт, есть ли такая
      // почта в CRM, — считается попыткой по этому приглашению: подбор почт упирается в его предел
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        inviteFailure(req, invite.id);
        return fail(res, 409, 'Email уже используется');
      }
      if (error === PIPES_GONE) return fail(res, 404, DEAD);
      throw error;
    }
    if (userId == null) return fail(res, 404, DEAD);
    setSession(res, userId);
    res.status(201).json(signInBody(readLoginUser(mail)));
  });
}
