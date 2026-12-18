// Маршруты: настройки, группы и пользователи
import {
  db,
  required,
  fail,
  value,
  int,
  idExists,
  hashPassword,
  tokenHash,
  sessionToken,
  accessEvent,
} from '../core.js';
import { need, signedIn, personal } from '../access/route-access.js';
import {
  can,
  guestUsersSql,
  isGuest,
  mayAssignRole,
  mayManageUser,
  mayPlaceInGroup,
  mayAssignPipelines,
  roleAssignError,
  roleChangeError,
  visiblePipelineIds,
} from '../access/policy.js';
import { accessUntilOf, accessText } from '../access/guest-access.js';
import { presentAll } from '../access/present.js';
import { guestsEnabled, revokeInvitesOf } from './invites.js';
import { hasCustomSkin } from './skins.js';
export default function registerUsersRoutes(app) {
  const DENIED = 'Нет прав на это действие';
  // права сотрудника задаёт только роль: старые поля формы сервер не принимает
  const OLD_FIELDS = ['role', 'deal_access', 'task_access', 'contact_access', 'company_access', 'permissions'];
  const hasOldFields = body => OLD_FIELDS.some(key => Object.hasOwn(body, key));
  const nowSec = () => Math.floor(Date.now() / 1000);
  // включён: не отключён и срок доступа не вышел
  const ACTIVE = 'u.disabled_at IS NULL AND (u.access_until IS NULL OR u.access_until>@now)';
  // сотрудник с ролью: для политики (mayManageUser) и правила «последний администратор»
  const targetUser = id =>
    id
      ? db
          .prepare(
            `SELECT u.id,u.name,u.email,u.group_id,u.role_id,u.disabled_at,u.access_until,(${ACTIVE}) active,r.name role_name,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u LEFT JOIN roles r ON r.id=u.role_id WHERE u.id=@id`,
          )
          .get({ id, now: nowSec() })
      : undefined;
  const roleRow = id => (id ? db.prepare('SELECT * FROM roles WHERE id=?').get(id) : undefined);
  // включённые администраторы: отключённые и с вышедшим сроком не считаются
  const activeOwners = () =>
    db
      .prepare(`SELECT COUNT(*) n FROM users u JOIN roles r ON r.id=u.role_id WHERE r.kind='owner' AND ${ACTIVE}`)
      .get({ now: nowSec() }).n;
  // человек — последний включённый администратор
  const lastOwner = user => user.kind === 'owner' && user.active === 1 && activeOwners() <= 1;
  const LAST_OWNER = 'Нельзя убрать последнего администратора';
  const groupLabel = id =>
    id ? `«${db.prepare('SELECT name FROM user_groups WHERE id=?').get(id)?.name}»` : 'без отдела';
  // назначенные воронки сотрудника по возрастанию номера
  const pipelinesOf = id =>
    db.prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=? ORDER BY pipeline_id').pluck().all(id);
  // воронки в ответе кадровику: при «только назначенных» у него — только видимые ему (чужие номера не показываются).
  // pipelines_hidden — у сотрудника есть и невидимые кадровику воронки: такой сотрудник не его (mayManageUser),
  // окно сотрудника по этому знаку открывается только для чтения. Сколько их и какие, ответ не выдаёт
  const shownPipelines = (req, ids) => {
    const visible = visiblePipelineIds(req);
    const shown = visible ? ids.filter(id => visible.has(id)) : ids;
    return { pipeline_ids: shown, ...(shown.length < ids.length ? { pipelines_hidden: true } : {}) };
  };
  const userView = (req, id) => {
    const user = db
      .prepare('SELECT id,name,email,group_id,role_id,disabled_at,access_until FROM users WHERE id=?')
      .get(id);
    return { ...user, ...shownPipelines(req, pipelinesOf(id)) };
  };
  const PIPES_ERROR = 'Проверьте воронки';
  const NO_GUEST_PIPES = 'Выберите воронки гостя';
  const TERM_ERROR = 'Проверьте срок доступа';
  const TERM_ONLY_GUEST = 'Срок доступа задаётся только гостю';
  // pipeline_ids из тела: undefined — поле не прислано; { error, status } — отказ; иначе номера без повторов.
  // Кадровик на назначенных воронках выдаёт только свои (403, и на несуществующую тоже — номер не выдаёт, есть ли
  // такая воронка); у остальных несуществующая — 400
  const pipelineInput = (req, body) => {
    if (!Object.hasOwn(body, 'pipeline_ids')) return undefined;
    const raw = body.pipeline_ids;
    if (!Array.isArray(raw) || !raw.every(id => Number.isSafeInteger(id) && id > 0))
      return { status: 400, error: PIPES_ERROR };
    const ids = [...new Set(raw)].sort((a, b) => a - b);
    if (!mayAssignPipelines(req, ids)) return { status: 403, error: DENIED };
    const known = db
      .prepare('SELECT COUNT(*) n FROM pipelines WHERE id IN (SELECT value FROM json_each(?))')
      .get(JSON.stringify(ids)).n;
    if (known !== ids.length) return { status: 400, error: PIPES_ERROR };
    return { ids };
  };
  const pipelineName = id => db.prepare('SELECT name FROM pipelines WHERE id=?').pluck().get(id) ?? `№${id}`;
  // замена набора воронок сотрудника (в транзакции вызывающего). Сотрудника с воронкой вне набора кадровика тот не
  // правит вовсе (mayManageUser), поэтому новый набор целиком заменяет прежний.
  // → строка журнала «воронки: + Продажи, − Выставки» или '' без изменений
  const replacePipelines = (userId, ids) => {
    const before = pipelinesOf(userId);
    const after = ids;
    const added = after.filter(id => !before.includes(id)),
      removed = before.filter(id => !after.includes(id));
    if (!added.length && !removed.length) return '';
    db.prepare('DELETE FROM user_pipelines WHERE user_id=?').run(userId);
    const insert = db.prepare('INSERT INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)');
    for (const id of after) insert.run(userId, id);
    return (
      'воронки: ' +
      [...added.map(id => '+ ' + pipelineName(id)), ...removed.map(id => '− ' + pipelineName(id))].join(', ')
    );
  };
  const journal = (req, user, text) => accessEvent('user', user.id, user.name, req.user.id, `${user.name}: ${text}`);
  // язык и валюта установки: язык — по умолчанию для всех, сотрудник может выбрать свой
  const LANGS = ['ru', 'en', 'sr'],
    CURRENCIES = ['RUB', 'USD', 'EUR', 'RSD'],
    DEFAULT_CURRENCY = { ru: 'RUB', en: 'USD', sr: 'RSD' };
  const setting = key => db.prepare('SELECT value FROM app_settings WHERE key=?').get(key)?.value;
  const putSetting = (key, v) =>
    db
      .prepare('INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, v);
  // «Публичный адрес CRM»: пусто или только http(s)://хост[:порт] — хранится начало адреса
  // (url.origin: схема и хост строчными, порт по умолчанию убран, кириллица — punycode); иначе null. Запрещено всё,
  // что new URL молча поправил бы: обратная косая, «?», «#», «.» и «..» в пути, пустой порт, логин, кавычки в имени
  // хоста. До 200 знаков: адрес идёт в строку подключения агента
  const PUBLIC_URL_MAX = 200;
  const HOSTNAME = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/i;
  const publicUrl = value => {
    if (value === '') return '';
    if (typeof value !== 'string' || value.length > PUBLIC_URL_MAX || /[\s\\?#]/.test(value)) return null;
    const match = /^https?:\/\/([^/@]+)\/?$/i.exec(value);
    if (!match || match[1].endsWith(':')) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
      // длина — у готового адреса: punycode делает кириллицу длиннее введённого
      return HOSTNAME.test(url.hostname) && url.origin.length <= PUBLIC_URL_MAX ? url.origin : null;
    } catch {
      return null;
    }
  };
  const accountSettings = () => {
    const lang = LANGS.includes(setting('lang')) ? setting('lang') : 'ru';
    return {
      name: setting('name') || 'today CRM',
      lang,
      currency: CURRENCIES.includes(setting('currency')) ? setting('currency') : DEFAULT_CURRENCY[lang],
      // приглашения гостей включены (TODAY_CRM_GUESTS=1): без этого кнопки «Пригласить гостя» нет
      guests: guestsEnabled(),
      // адрес, по которому сотрудники открывают CRM: нужен строке подключения агента; не секрет
      public_url: setting('public_url') || '',
    };
  };
  app.get('/api/settings', signedIn, (_req, res) => res.json(accountSettings()));
  app.patch('/api/settings', need('settings.maintenance'), (req, res) => {
    const b = req.body || {};
    if ('name' in b && !required(b.name, 120)) return fail(res, 400, 'Укажите название аккаунта');
    if ('lang' in b && !LANGS.includes(b.lang)) return fail(res, 400, 'Проверьте язык');
    if ('currency' in b && !CURRENCIES.includes(b.currency)) return fail(res, 400, 'Проверьте валюту');
    if ('public_url' in b && publicUrl(b.public_url) === null)
      return fail(res, 400, 'Проверьте адрес CRM: https://crm.example.ru');
    if ('name' in b) putSetting('name', b.name.trim());
    if ('public_url' in b) putSetting('public_url', publicUrl(b.public_url));
    if ('lang' in b) putSetting('lang', b.lang);
    if ('currency' in b) putSetting('currency', b.currency);
    res.json(accountSettings());
  });
  // свой язык сотрудника: '' — как у установки
  app.put('/api/me/lang', personal, (req, res) => {
    const lang = req.body?.lang ?? '';
    if (lang !== '' && !LANGS.includes(lang)) return fail(res, 400, 'Проверьте язык');
    db.prepare('UPDATE users SET lang=? WHERE id=?').run(lang, req.user.id);
    res.json({ lang });
  });
  // своя тема оформления: 'auto', 'light', 'graphite'; '' — человек ещё не выбирал
  app.put('/api/me/theme', personal, (req, res) => {
    const theme = req.body?.theme ?? '';
    if (!['', 'auto', 'light', 'graphite'].includes(theme)) return fail(res, 400, 'Проверьте тему');
    db.prepare('UPDATE users SET theme=? WHERE id=?').run(theme, req.user.id);
    res.json({ theme });
  });
  // скин: наши четыре или свой загруженный ('custom', server/routes/skins.js)
  app.put('/api/me/skin', personal, (req, res) => {
    const skin = req.body?.skin ?? '';
    const ok =
      ['', 'winxp', 'gta6', 'barbie', 'newyear'].includes(skin) || (skin === 'custom' && hasCustomSkin(req.user.id));
    if (!ok) return fail(res, 400, 'Проверьте скин');
    db.prepare('UPDATE users SET skin=? WHERE id=?').run(skin, req.user.id);
    res.json({ skin });
  });
  // «Пинганул» ставит следующий пинг через N рабочих дней
  app.put('/api/me/ping-days', personal, (req, res) => {
    const days = req.body?.days;
    if (!Number.isInteger(days) || days < 1 || days > 30) return fail(res, 400, 'Шаг пинга — от 1 до 30 рабочих дней');
    db.prepare('UPDATE users SET ping_days=? WHERE id=?').run(days, req.user.id);
    res.json({ days });
  });
  // отделы гостю не показываются: состав команды — не его данные
  app.get('/api/user-groups', signedIn, (req, res) =>
    res.json(
      isGuest(req)
        ? []
        : db
            .prepare(
              'SELECT g.id,g.name,COUNT(u.id) members FROM user_groups g LEFT JOIN users u ON u.group_id=g.id GROUP BY g.id ORDER BY g.name COLLATE NOCASE,g.id',
            )
            .all(),
    ),
  );
  app.post('/api/user-groups', need('settings.users'), (req, res) => {
    const name = value(req.body.name, 120);
    if (!required(req.body.name, 120)) return fail(res, 400, 'Укажите название группы');
    if (db.prepare('SELECT id FROM user_groups WHERE lower(name)=lower(?)').get(name))
      return fail(res, 409, 'Такая группа уже есть');
    const r = db.prepare('INSERT INTO user_groups (name) VALUES (?)').run(name);
    res.status(201).json({ id: r.lastInsertRowid, name, members: 0 });
  });
  app.patch('/api/user-groups/:id', need('settings.users'), (req, res) => {
    const id = int(req.params.id),
      name = value(req.body.name, 120);
    if (!idExists('user_groups', id)) return fail(res, 404, 'Группа не найдена');
    if (!required(req.body.name, 120)) return fail(res, 400, 'Укажите название группы');
    if (db.prepare('SELECT id FROM user_groups WHERE lower(name)=lower(?) AND id<>?').get(name, id))
      return fail(res, 409, 'Такая группа уже есть');
    db.prepare('UPDATE user_groups SET name=? WHERE id=?').run(name, id);
    res.json({ id, name });
  });
  // список сотрудников: роль и отключённость видны, чтобы интерфейс показал их.
  // Назначенные воронки — только кадровикам (окно сотрудника)
  app.get('/api/users', signedIn, (req, res) => {
    // гостю — только имена ответственных за сделки его воронок и он сам: без почт, ролей и отделов
    if (isGuest(req)) {
      const people = guestUsersSql(req);
      return res.json(
        presentAll(
          req,
          'user',
          db
            .prepare(`SELECT u.id,u.name FROM users u WHERE u.id IN (${people.sql}) ORDER BY u.name COLLATE NOCASE`)
            .all(people.params),
        ),
      );
    }
    const rows = db
      .prepare(
        'SELECT u.id,u.name,u.email,u.group_id,g.name group_name,u.role_id,r.name role_name,r.kind role_kind,u.disabled_at,u.access_until FROM users u LEFT JOIN user_groups g ON g.id=u.group_id LEFT JOIN roles r ON r.id=u.role_id ORDER BY u.name COLLATE NOCASE',
      )
      .all();
    let pipes = null;
    if (can(req, 'settings.users')) {
      pipes = new Map();
      for (const row of db.prepare('SELECT user_id,pipeline_id FROM user_pipelines ORDER BY user_id,pipeline_id').all())
        (pipes.get(row.user_id) ?? pipes.set(row.user_id, []).get(row.user_id)).push(row.pipeline_id);
    }
    res.json(
      rows.map(user => ({
        ...user,
        ...(pipes ? shownPipelines(req, pipes.get(user.id) ?? []) : {}),
      })),
    );
  });
  // новый сотрудник: имя, почта, пароль, роль, отдел. Роль — не шире своей (политика)
  app.post('/api/users', need('settings.users'), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (hasOldFields(body)) return fail(res, 400, 'Права задаёт роль');
    const { name, email, password } = body,
      group = int(body.group_id),
      role = roleRow(int(body.role_id));
    if (
      !required(name, 120) ||
      !required(email, 254) ||
      !email.includes('@') ||
      typeof password !== 'string' ||
      password.length < 10 ||
      (group && !idExists('user_groups', group))
    )
      return fail(res, 400, 'Проверьте данные сотрудника');
    if (!role) return fail(res, 400, 'Выберите роль сотрудника');
    // гостевая роль — только приглашением, поэтому новый сотрудник всегда без срока
    const roleError = roleAssignError(role);
    if (roleError) return fail(res, 400, roleError);
    if (Object.hasOwn(body, 'access_until')) return fail(res, 400, TERM_ONLY_GUEST);
    if (!mayAssignRole(req, role) || !mayPlaceInGroup(req, group)) return fail(res, 403, DENIED);
    const pipes = pipelineInput(req, body);
    if (pipes?.error) return fail(res, pipes.status, pipes.error);
    try {
      const id = db.transaction(() => {
        const newId = Number(
          db
            .prepare('INSERT INTO users (name,email,password_hash,group_id,role_id) VALUES (?,?,?,?,?)')
            .run(name.trim(), email.trim().toLowerCase(), hashPassword(password), group, role.id).lastInsertRowid,
        );
        const who = { id: newId, name: name.trim() };
        journal(req, who, `добавлен в CRM с ролью «${role.name}»` + (group ? `, отдел ${groupLabel(group)}` : ''));
        const change = pipes ? replacePipelines(newId, pipes.ids) : '';
        if (change) journal(req, who, change);
        return newId;
      })();
      res.status(201).json(userView(req, id));
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return fail(res, 409, 'Email уже используется');
      throw error;
    }
  });
  // администратор задаёт сотруднику новый пароль: все входы сотрудника завершаются;
  // свой пароль через этот путь — без выхода из текущего окна
  app.post('/api/users/:id/password', need('settings.users'), (req, res) => {
    const id = int(req.params.id),
      password = req.body?.password;
    const user = targetUser(id);
    if (!user) return fail(res, 404, 'Сотрудник не найден');
    if (!mayManageUser(req, user)) return fail(res, 403, DENIED);
    if (typeof password !== 'string' || password.length < 10 || password.length > 1024)
      return fail(res, 400, 'Пароль — от 10 знаков');
    const self = id === req.user.id,
      hash = hashPassword(password);
    db.transaction(() => {
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash, id);
      if (self)
        db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(id, tokenHash(sessionToken(req)));
      else db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      // свой пароль этим путём — текущий вход остаётся
      journal(
        req,
        user,
        self ? 'пароль изменён, другие входы завершены' : 'пароль задан администратором, входы завершены',
      );
    })();
    res.json({ ok: true });
  });
  // правка сотрудника: поля, которых нет в теле, остаются прежними
  app.patch('/api/users/:id', need('settings.users'), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (hasOldFields(body)) return fail(res, 400, 'Права задаёт роль');
    const old = targetUser(int(req.params.id));
    if (!old) return fail(res, 404, 'Сотрудник не найден');
    if (!mayManageUser(req, old)) return fail(res, 403, DENIED);
    const name = Object.hasOwn(body, 'name') ? body.name : old.name,
      email = Object.hasOwn(body, 'email') ? body.email : old.email,
      group = Object.hasOwn(body, 'group_id') ? int(body.group_id) : old.group_id;
    if (
      !required(name, 120) ||
      !required(email, 254) ||
      !email.includes('@') ||
      (group && !idExists('user_groups', group))
    )
      return fail(res, 400, 'Проверьте данные сотрудника');
    if (!mayPlaceInGroup(req, group)) return fail(res, 403, DENIED);
    let role = null;
    if (Object.hasOwn(body, 'role_id') && int(body.role_id) !== old.role_id) {
      role = roleRow(int(body.role_id));
      if (!role) return fail(res, 400, 'Выберите роль сотрудника');
      // через границу гостя — 400, гостевую на гостевую — можно
      const roleError = roleChangeError(old, role);
      if (roleError) return fail(res, 400, roleError);
      if (!mayAssignRole(req, role)) return fail(res, 403, DENIED);
      if (role.kind !== 'owner' && lastOwner(old)) return fail(res, 409, LAST_OWNER);
    }
    // граница гостя не пересекается, поэтому вид сотрудника после правки — прежний
    const guest = old.kind === 'guest';
    // срок доступа: только у гостя — у сотрудника, а значит и у последнего администратора, его нет
    let accessUntil;
    if (Object.hasOwn(body, 'access_until')) {
      if (!guest) return fail(res, 400, TERM_ONLY_GUEST);
      accessUntil = accessUntilOf(body.access_until, nowSec());
      if (accessUntil === undefined) return fail(res, 400, TERM_ERROR);
    }
    const pipes = pipelineInput(req, body);
    if (pipes?.error) return fail(res, pipes.status, pipes.error);
    // у гостя хотя бы одна воронка: без воронок он не видит ничего
    if (guest && pipes && !pipes.ids.length) return fail(res, 400, NO_GUEST_PIPES);
    try {
      db.transaction(() => {
        db.prepare('UPDATE users SET name=?,email=?,group_id=? WHERE id=?').run(
          name.trim(),
          email.trim().toLowerCase(),
          group,
          old.id,
        );
        const who = { id: old.id, name: name.trim() };
        if (role) {
          db.prepare('UPDATE users SET role_id=? WHERE id=?').run(role.id, old.id);
          journal(req, who, `роль «${old.role_name ?? '—'}» → «${role.name}»`);
        }
        if ((group ?? null) !== (old.group_id ?? null))
          journal(req, who, `отдел ${groupLabel(old.group_id)} → ${groupLabel(group)}`);
        const change = pipes ? replacePipelines(old.id, pipes.ids) : '';
        if (change) journal(req, who, change);
        if (accessUntil !== undefined && accessUntil !== old.access_until) {
          db.prepare('UPDATE users SET access_until=? WHERE id=?').run(accessUntil, old.id);
          journal(req, who, `доступ: ${accessText(accessUntil)}`);
        }
      })();
      res.json(userView(req, old.id));
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return fail(res, 409, 'Email уже используется');
      throw error;
    }
  });
  // отключение: вход закрыт, сессии удалены, личные ключи и действующие
  // приглашения гостей отозваны.
  // Сделки и задачи остаются на нём
  app.post('/api/users/:id/disable', need('settings.users'), (req, res) => {
    const user = targetUser(int(req.params.id));
    if (!user) return fail(res, 404, 'Сотрудник не найден');
    if (!mayManageUser(req, user)) return fail(res, 403, DENIED);
    if (lastOwner(user)) return fail(res, 409, LAST_OWNER);
    db.transaction(() => {
      if (user.disabled_at == null) {
        db.prepare('UPDATE users SET disabled_at=? WHERE id=?').run(nowSec(), user.id);
        journal(req, user, 'вход отключён');
      }
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      db.prepare('UPDATE api_keys SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=? AND revoked_at IS NULL').run(
        user.id,
      );
      // его действующие приглашения гостей отзываются: ссылка не переживает автора
      revokeInvitesOf(user.id, req.user.id);
    })();
    res.json(userView(req, user.id));
  });
  // личные ключи сотрудника одной кнопкой: кадровик, которому подвластен сотрудник; список чужих
  // ключей он не видит. Общие ключи интеграций (user_id IS NULL) не трогаются
  app.post('/api/users/:id/revoke-keys', need('settings.users'), (req, res) => {
    const user = targetUser(int(req.params.id));
    if (!user) return fail(res, 404, 'Сотрудник не найден');
    if (!mayManageUser(req, user)) return fail(res, 403, DENIED);
    const revoked = db.transaction(() => {
      const { changes } = db
        .prepare('UPDATE api_keys SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=? AND revoked_at IS NULL')
        .run(user.id);
      if (changes) journal(req, user, `личные ключи отозваны: ${changes}`);
      return changes;
    })();
    res.json({ revoked });
  });
  // включение: вход снова открыт; отозванные ключи остаются отозванными
  app.post('/api/users/:id/enable', need('settings.users'), (req, res) => {
    const user = targetUser(int(req.params.id));
    if (!user) return fail(res, 404, 'Сотрудник не найден');
    if (!mayManageUser(req, user)) return fail(res, 403, DENIED);
    if (user.disabled_at != null)
      db.transaction(() => {
        db.prepare('UPDATE users SET disabled_at=NULL WHERE id=?').run(user.id);
        journal(req, user, 'вход включён');
      })();
    res.json(userView(req, user.id));
  });
}
