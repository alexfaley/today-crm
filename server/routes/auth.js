// Маршруты: вход, первая настройка, текущий пользователь
import {
  db,
  fail,
  required,
  hashPassword,
  setSession,
  value,
  loginState,
  loginLimit,
  verifyPassword,
  recordLoginFailure,
  loginFailures,
  readLoginUser,
  userView,
  accessFor,
  tokenHash,
  sessionToken,
  SESSION_COOKIE,
} from '../core.js';
import { open, signedIn, personal } from '../access/route-access.js';
import { ownerRoleId } from '../access/migrate.js';
import { authFail } from '../auth-log.js';
import { BROWSER_ONLY, keyRequest, mayConfigureTelegram, mayStartComms, seeCommunications } from '../access/policy.js';
import { NO_COMMS, commsButtons, hasMessengers } from '../comms/links.js';
// тело ответа на вход (строка readLoginUser): то же отдаёт принятие приглашения гостя (server/routes/invites.js)
export function signInBody(u) {
  const access = accessFor(u);
  const user = userView(u, access);
  return {
    ...user,
    // те же кнопки звонков и переписки, что в /api/me: экран после входа не ждёт перезагрузки (вход — всегда браузер)
    comms: mayStartComms({ access }) ? commsButtons(db, u.id) : NO_COMMS,
    chats: seeCommunications({ access }) && hasMessengers(db),
    ...(mayConfigureTelegram({ access }) && { telegram_portal: true }),
    lang: user.lang || '',
    theme: user.theme || '',
    skin: user.skin || '',
    ping_days: user.ping_days || 3,
  };
}
export default function registerAuthRoutes(app) {
  app.get('/api/status', open('вход'), (_req, res) =>
    res.json({ setup: db.prepare('SELECT COUNT(*) n FROM users').get().n === 0 }),
  );
  app.post('/api/setup', open('вход'), (req, res) => {
    // первая настройка после того, как аккаунт создан, — чужая попытка: строка для fail2ban (server/auth-log.js)
    if (db.prepare('SELECT COUNT(*) n FROM users').get().n) {
      authFail(req, 'setup');
      return fail(res, 409, 'Аккаунт уже создан');
    }
    const { name, email, password } = req.body;
    if (
      !required(name, 120) ||
      !required(email, 254) ||
      !email.includes('@') ||
      typeof password !== 'string' ||
      password.length < 10
    ) {
      authFail(req, 'setup');
      return fail(res, 400, 'Укажите имя, email и пароль от 10 символов');
    }
    const result = db
      .prepare('INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,?)')
      .run(name.trim(), email.trim().toLowerCase(), hashPassword(password), ownerRoleId(db));
    setSession(res, result.lastInsertRowid);
    // тот же ответ, что у входа: экран сразу знает права владельца (без него меню настроек до перезагрузки было
    // как у сотрудника — без «Переезда из ОМА», ролей и обслуживания)
    res.json(signInBody(readLoginUser(email.trim().toLowerCase())));
  });
  app.post('/api/login', open('вход'), (req, res) => {
    const email = value(req.body?.email, 254).toLowerCase(),
      { key, state } = loginState(email);
    if (state?.count >= loginLimit) {
      res.set('Retry-After', String(Math.ceil((state.until - Date.now()) / 1000)));
      return fail(res, 429, 'Слишком много попыток входа. Повторите позже');
    }
    const u = readLoginUser(email);
    // отключённый, с вышедшим сроком или без роли получает тот же ответ, что при неверном пароле
    if (
      !u ||
      typeof req.body?.password !== 'string' ||
      req.body.password.length > 1024 ||
      !verifyPassword(req.body.password, u.password_hash) ||
      !u.active ||
      u.kind == null
    ) {
      recordLoginFailure(key, state);
      // строка для fail2ban: адрес и место, без почты (server/auth-log.js)
      authFail(req, 'login');
      return fail(res, 401, 'Неверный email или пароль');
    }
    loginFailures.delete(key);
    setSession(res, u.id);
    res.json(signInBody(u));
  });
  app.post('/api/logout', personal, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(sessionToken(req)));
    res.setHeader(
      'Set-Cookie',
      [SESSION_COOKIE, 'opencrm_session'].map(name => `${name}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`),
    );
    res.json({ ok: true });
  });
  // comms — какие кнопки звонков и переписки показывать: { call, channels: [{ code, title }], mail: [{ id,
  // name, mailbox }] } (mail — ящики, с которых сотрудник может отправить письмо)
  app.get('/api/me', signedIn, (req, res) =>
    res.json({
      ...req.user,
      comms: mayStartComms(req) ? commsButtons(db, req.user.id) : NO_COMMS,
      // раздел «Диалоги»: видна переписка и подключён мессенджер
      chats: seeCommunications(req) && hasMessengers(db),
      ...(mayConfigureTelegram(req) && { telegram_portal: true }),
    }),
  );
  // смена своего пароля: старый + новый; остальные входы этого человека завершаются, текущий остаётся.
  // Неверный старый пароль считается как неудачный вход: перебор упрётся в тот же предел попыток
  app.post('/api/me/password', personal, (req, res) => {
    // только из браузера: ключ не перехватывает учётную запись
    if (keyRequest(req)) return fail(res, 403, BROWSER_ONLY);
    const current = req.body?.current,
      next = req.body?.next;
    const { key, state } = loginState(req.user.email);
    if (state?.count >= loginLimit) {
      res.set('Retry-After', String(Math.ceil((state.until - Date.now()) / 1000)));
      return fail(res, 429, 'Слишком много попыток. Повторите позже');
    }
    const u = db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.user.id);
    if (typeof current !== 'string' || current.length > 1024 || !verifyPassword(current, u.password_hash)) {
      recordLoginFailure(key, state);
      return fail(res, 400, 'Старый пароль не подходит');
    }
    if (typeof next !== 'string' || next.length < 10 || next.length > 1024)
      return fail(res, 400, 'Новый пароль — от 10 знаков');
    if (next === current) return fail(res, 400, 'Новый пароль совпадает со старым');
    loginFailures.delete(key);
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(next), req.user.id);
    db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(req.user.id, tokenHash(sessionToken(req)));
    res.json({ ok: true });
  });
  // время в CRM: вкладка шлёт отметку раз в минуту, пока открыта и человек в ней что-то делал (src/presence.js)
  app.post('/api/me/presence', personal, (req, res) => {
    const minute = new Date().toISOString().slice(0, 16).replace('T', ' ');
    db.prepare('INSERT OR IGNORE INTO user_presence (user_id,minute) VALUES (?,?)').run(req.user.id, minute);
    res.status(204).end();
  });
}
