// Общее для маршрутов: база и её функции, вход и сессии, права, проверка входных данных, история изменений,
// дополнительные поля, теги, колонки списков.
import { parseJsonList } from '../src/json.js';
import { customValueError, fieldOptions, storedOptions } from './field-values.js';
import { maskDetails } from '../src/contact-details.js';
import { createDb, setActor, currentVia } from './db.js';
import { isWriting } from './write-state.js';
import { ALL_RIGHTS } from './access/catalog.js';
import {
  accessFor,
  can,
  dealScopeSql,
  visibleDealTagsSql,
  isOwner,
  seeDeal,
  seeEntity,
  seeTask,
  taskSqlFor,
  entitySqlFor,
  visibilityOf,
  usePolicyDb,
  NOT_GUEST_SQL,
} from './access/policy.js';
import { bearerToken, keyDeadText, liveKey, touchKey } from './access/key-auth.js';
import { createTriggerTables, runEnterTriggers } from './triggers.js';
import { createReportTables } from './reports.js';
import { createUndo } from './undo.js';
import { createDuplicates } from './duplicates.js';
import { containsSearch, createSearchIndex, hasEntityTag, wordsMatch } from './search-index.js';
import { joinName, splitName } from './person-name.js';
import { EMAIL_ERROR, formatPhone, normalizeEmail, placePhone, validEmail } from '../src/phone-mask.js';
import { join, resolve } from 'node:path';
import { fileURLToPath as pathOfUrl } from 'node:url';
import { mkdirSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { hashPassword, verifyPassword } from './password.js';
import { useThreadSecret } from './comms/thread-key.js';
const db = createDb();
usePolicyDb(db);
// секрет ключа разговора мессенджера (server/comms/thread-key.js) создан подготовкой базы, здесь только читается
useThreadSecret(db);
createTriggerTables(db);
createReportTables(db);
const undo = createUndo(db);
const duplicates = createDuplicates(db);
const searchIndex = createSearchIndex(db);
db.function('has_entity_tag', { deterministic: true }, hasEntityTag);
// today CRM: строчные буквы как в браузере (toLocaleLowerCase) — фильтр сделок на сервере (deal-query.js)
db.function('ru_lower', { deterministic: true }, raw => (raw == null ? '' : String(raw).toLocaleLowerCase('ru-RU')));
// ключ сортировки текста как Intl.Collator('ru', { numeric: true, sensitivity: 'base' }) в браузере: без регистра,
// «ё» как «е», числа по величине («2» раньше «10»), порядок групп как в русской сортировке: пробел и знаки, цифры,
// кириллица, латиница, прочие буквы. Знаки — в порядке ICU
const SORT_PUNCT = ' _-,;:!?.\'"()[]{}@*/\\&#%`^+<=>|~$';
db.function('ru_sort_key', { deterministic: true }, raw =>
  String(raw ?? '')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е')
    .replace(/\d+|[\s\S]/gu, ch => {
      if (/^\d/.test(ch)) return '2' + ch.replace(/^0+(?=\d)/, '').padStart(20, '0');
      if (/[а-я]/.test(ch)) return '3' + ch;
      if (/[a-z]/.test(ch)) return '4' + ch;
      if (/\p{L}/u.test(ch)) return '5' + ch;
      const i = SORT_PUNCT.indexOf(ch);
      return '1' + (i < 0 ? '~' + ch : String.fromCharCode(48 + i));
    }),
);
// today CRM: поиск находит и номера в любом написании — «9000000» найдёт «+7 900 000-00-00» (search-index.js)
const searchDigits = value => String(value || '').replace(/\D/g, '');
db.function('contains_search', { deterministic: true }, containsSearch);
// то же для имён по разобранному запросу с вариантами слов и опечатками (searchQuery(...).words в JSON)
db.function('words_match', { deterministic: true }, (raw, json) => {
  const words = parseJsonList(json);
  return words.length && wordsMatch(raw, words) ? 1 : 0;
});
// имя записи, как его видит роль без контактных данных: почта и телефон — «скрыто» (searchNameSql в access/present.js)
db.function('mask_details', { deterministic: true }, value => maskDetails(value) ?? null);
// порядок выдачи при поиске: сначала те, чьё имя начинается с запроса («Ив» — «Иванов» раньше «Сидорова Ивана»)
db.function('starts_search', { deterministic: true }, (raw, wanted) => {
  const query = String(wanted || '')
    .trim()
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е');
  return query &&
    String(raw || '')
      .toLocaleLowerCase('ru-RU')
      .replace(/ё/g, 'е')
      .startsWith(query)
    ? 1
    : 0;
});
const root = resolve(pathOfUrl(new URL('..', import.meta.url)));
const uploadDir = resolve(process.env.UPLOAD_DIR || join(root, 'data', 'uploads'));
mkdirSync(uploadDir, { recursive: true });
function fail(res, code, message) {
  return res.status(code).json({ error: message });
}
function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}
// просроченные сессии не копятся: чистка при запуске и раз в шесть часов
const dropExpiredSessions = () =>
  isWriting() ? 0 : db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now());
dropExpiredSessions();
setInterval(dropExpiredSessions, 6 * 3600e3).unref();
const loginFailures = new Map();
const loginWindowMs = 900_000; // окно подсчёта неудачных входов: 15 минут
const loginLimit = 20;
const loginKey = tokenHash;
// состояние предела по готовому ключу. Ключ входа — sha256 почты (64 знака hex), поэтому ключи других дверей пишутся
// с «:» («invite:<адрес>», server/routes/invites.js): никакая почта во входе не попадёт в чужой счётчик
const limitState = key => {
  const state = loginFailures.get(key);
  if (state && state.until > Date.now()) return { key, state };
  loginFailures.delete(key);
  return { key, state: null };
};
const loginState = email => limitState(loginKey(email));
const recordLoginFailure = (key, state) => {
  if (loginFailures.size >= 10000) {
    for (const [entry, item] of loginFailures) if (item.until <= Date.now()) loginFailures.delete(entry);
    if (loginFailures.size >= 10000) loginFailures.delete(loginFailures.keys().next().value);
  }
  const next = { count: (state?.count || 0) + 1, until: state?.until || Date.now() + loginWindowMs };
  loginFailures.set(key, next);
  return next;
};
// кука сессии; прежнее имя opencrm_session ещё читается, чтобы после переименования никого не разлогинило.
// В запросе с заголовком Bearer куки не читаются: вход решает ключ, выход и смена пароля по ключу
// чужую сессию из куки не трогают. '' — сессии нет
const SESSION_COOKIE = 'today_session';
const sessionToken = req =>
  bearerToken(req) != null ? '' : cookies(req)[SESSION_COOKIE] || cookies(req).opencrm_session || '';
const cookies = req =>
  Object.fromEntries(
    (req.headers.cookie || '')
      .split(';')
      .map(part => part.trim().split('=').map(decodeURIComponent))
      .filter(([k, v]) => k && v),
  );
const setSession = (res, userId) => {
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)').run(
    tokenHash(token),
    userId,
    Date.now() + 30 * 864e5,
  );
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${process.env.NODE_ENV === 'production' && process.env.COOKIE_SECURE === '1' ? '; Secure' : ''}`,
  );
};
// сотрудник с ролью одним запросом; без роли, отключённый и с вышедшим сроком доступа не находится.
// expires_at сессии — миллисекунды, access_until — секунды unix
const USER_WITH_ROLE =
  'u.id,u.name,u.email,u.group_id,u.lang,u.theme,u.skin,u.ping_days,u.access_until,u.role_id,r.name role_name,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at';
const ACTIVE_USER = 'u.disabled_at IS NULL AND (u.access_until IS NULL OR u.access_until>@now)';
const sessionUser = db.prepare(
  `SELECT ${USER_WITH_ROLE} FROM sessions s JOIN users u ON u.id=s.user_id JOIN roles r ON r.id=u.role_id WHERE s.token_hash=@token AND s.expires_at>@ms AND ${ACTIVE_USER}`,
);
// при входе отключённость и отсутствие роли проверяются после пароля: ответ и время те же, что при неверном пароле.
// Роль по старым столбцам на ходу не назначается: без роли входа нет
const loginUser = db.prepare(
  `SELECT u.password_hash,(${ACTIVE_USER}) active,${USER_WITH_ROLE} FROM users u LEFT JOIN roles r ON r.id=u.role_id WHERE u.email=@email`,
);
const nowSec = () => Math.floor(Date.now() / 1000);
// назначенные воронки сотрудника (только у роли на назначенных воронках — один поиск по первичному ключу)
const assignedPipelines = db
  .prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=? ORDER BY pipeline_id')
  .pluck();
const readSessionUser = token => sessionUser.get({ token: tokenHash(token), ms: Date.now(), now: nowSec() });
const readLoginUser = email => loginUser.get({ email, now: nowSec() });
// req.user для маршрутов и браузера (/api/me, ответ входа). Прежних полей role, *_access, permissions нет
const userView = (row, access) => ({
  id: row.id,
  name: row.name,
  email: row.email,
  // роль и права для браузера: он сверяет коды, а не имя роли
  rights: ALL_RIGHTS.filter(code => access.rights.has(code)),
  role_id: row.role_id,
  role_name: row.role_name,
  role_kind: access.kind,
  // видимость для браузера (кого предлагать ответственным, «Сравнение»): охват сделок и воронки; pipeline_ids —
  // назначенные воронки, null — все воронки. Решает всё равно сервер
  deal_scope: access.dealScope,
  pipeline_scope: access.pipelineScope,
  pipeline_ids: access.pipelineScope === 'all' ? null : assignedPipelines.all(row.id),
  group_id: row.group_id,
  // срок доступа (unix-секунды) или null — без срока; бывает только у гостя
  access_until: row.access_until ?? null,
  lang: row.lang,
  theme: row.theme,
  skin: row.skin,
  ping_days: row.ping_days,
});
// вход по личному ключу: те же req.access и req.user, что у сессии владельца ключа, и
// источник req.via для журнала. Общий ключ интеграции здесь не входит, спящий ключ — как недействующий.
// Жив ли ключ, решает liveKey (server/access/key-auth.js) — тот же ответ, что у ворот Bearer
const keyAuth = (req, res, next) => {
  const live = liveKey(db, req);
  if (!live) return fail(res, 401, keyDeadText(db, req));
  const { row, access } = live;
  touchKey(db, row.key_id);
  req.access = access;
  req.user = userView(row, access);
  req.via = row.key_kind === 'mcp' ? 'mcp' : 'api';
  setActor(row.id, req.via);
  next();
};
const auth = (req, res, next) => {
  if (bearerToken(req) != null) return keyAuth(req, res, next);
  const token = sessionToken(req);
  const row = token && readSessionUser(token);
  if (!row) return fail(res, 401, 'Нужен вход в систему');
  req.access = accessFor(row);
  req.user = userView(row, req.access);
  setActor(row.id);
  next();
};
const required = (text, max = 255) => {
  if (typeof text !== 'string') return false;
  const length = text.trim().length;
  return length > 0 && length <= max;
};
const value = (v, max = 1000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = v => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
// телефоны и почта контакта (src/phone-mask.js): российский номер — по маске,
// почта — без пробелов и строчными; неверную почту сохранить нельзя (EMAIL_ERROR)
const phoneValue = v => formatPhone(value(v, 80)).slice(0, 80);
const emailValue = v => normalizeEmail(value(v, 254));
// «Почта 3» хранит одну почту или список через «, » (четвёртая и следующие почты при склейке и загрузке)
const emailListValue = v =>
  String(v ?? '')
    .split(/[\s,;]+/)
    .map(normalizeEmail)
    .filter(Boolean)
    .join(', ')
    .slice(0, 500);
const validEmailList = v =>
  emailListValue(v) === '' ||
  emailListValue(v)
    .split(', ')
    .every(part => validEmail(part));
// номер из одного поля «Телефон» (новая сделка, заявка, CSV): городской — в «Рабочий», мобильный и прочее — в «Мобильный»
const placedPhone = v => placePhone(value(v, 80));
// имя контакта: обязательно хотя бы одно поле контакта — имя, телефон, почта, компания, должность,
// своё поле; без имени контакт называется первым заполненным из них. '' — не заполнено ничего
const CONTACT_EMPTY = 'Заполните хотя бы одно поле контакта';
// поле «Только из API»: интерфейс и массовые действия его не меняют
const API_ONLY_FIELD = 'Это поле заполняется только через API';
// имя и фамилия контакта из запроса: first_name/last_name — как прислали; только name — раскладывает
// словарь имён (server/person-name.js). → { name, first_name, last_name } или null, если имени нет совсем
const personName = body => {
  const hasParts = body && ('first_name' in body || 'last_name' in body);
  if (hasParts) {
    const first = value(body.first_name, 120),
      last = value(body.last_name, 120);
    const name = joinName(first, last);
    return name ? { name, first_name: first, last_name: last } : null;
  }
  const full = value(body?.name, 255).replace(/\s+/g, ' ');
  if (!full) return null;
  // строка целиком остаётся как записали, имя и фамилия — отдельно
  const { first, last } = splitName(full);
  return { name: full, first_name: first, last_name: last };
};
// та же раскладка для строки (заявки, импорт, быстрое создание сделки)
const nameParts = full => {
  const text = String(full ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  const { first, last } = splitName(text);
  return { name: text, first_name: first, last_name: last };
};
const contactName = (name, ...rest) =>
  [name, ...rest]
    .map(v => String(v ?? '').trim())
    .find(Boolean)
    ?.slice(0, 255) || '';
// компания с тем же названием без учёта регистра (кириллица тоже: lower() в SQLite знает только латиницу)
const companyByName = name =>
  db.prepare('SELECT id,name FROM companies WHERE deleted_at IS NULL AND ru_lower(name)=? ORDER BY id LIMIT 1').get(
    String(name ?? '')
      .trim()
      .toLocaleLowerCase('ru-RU'),
  );
// бюджет сделки (price): целые рубли от нуля
const priceValue = v => (Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null);
const lossReason = v => (typeof v === 'string' && v.trim().length <= 120 ? v.trim() : null);
// today CRM: закрыть сделку как нереализованную без причины нельзя — нигде.
const NO_REASON = 'Без причины';
const realReason = v => !!v && v !== NO_REASON;
const LOSS_REASON_REQUIRED = 'Укажите причину отказа';
const DELETE_REASON_REQUIRED = 'Укажите причину закрытия: без неё сделку не удалить';
const stageKind = stageId => db.prepare('SELECT kind FROM stages WHERE id=?').get(stageId)?.kind;
const idExists = (table, id) =>
  id &&
  db
    .prepare(
      `SELECT id FROM ${table} WHERE id=?${['contacts', 'companies'].includes(table) ? ' AND deleted_at IS NULL' : ''}`,
    )
    .get(id);
// ответственный или исполнитель, которого можно поставить: сотрудник есть, не отключён, срок доступа не вышел и он
// не гость. keep — тот, кто уже стоит в записи: при правке без смены ответственного он остаётся, даже если отключён.
// Гость не остаётся и как keep: ответственным он не бывает нигде
const activeUserExists = (id, keep = null) =>
  !!id &&
  (id === keep
    ? !!db.prepare(`SELECT 1 FROM users u WHERE u.id=? AND ${NOT_GUEST_SQL}`).get(id)
    : !!db
        .prepare(
          `SELECT 1 FROM users u WHERE u.id=? AND u.disabled_at IS NULL AND (u.access_until IS NULL OR u.access_until>?) AND ${NOT_GUEST_SQL}`,
        )
        .get(id, nowSec()));
const entityAllowed = (req, type, id) => seeEntity(req, type, id);
const linkedEntityAllowed = (req, contactId, companyId) =>
  (!contactId || entityAllowed(req, 'contact', contactId)) && (!companyId || entityAllowed(req, 'company', companyId));
const liveDeal = dealId => db.prepare('SELECT id,owner_id FROM deals WHERE id=? AND deleted_at IS NULL').get(dealId);
const dealAllowed = (req, id) => seeDeal(req, id);
const taskAllowed = (req, task) => seeTask(req, task);
// сделка, контакт и компания задачи живые (не в корзине), без проверки видимости: своя задача на невидимой сделке
// или контакте видна и правится; задача на записи из корзины не правится никем, как раньше
const taskLinksLive = task =>
  (!task.deal_id || !!liveDeal(task.deal_id)) &&
  (!task.contact_id || !!idExists('contacts', task.contact_id)) &&
  (!task.company_id || !!idExists('companies', task.company_id));
const taskSchedule = input => {
  const raw = input.due_at,
    duration = Number(input.duration_minutes ?? 0),
    allDay =
      input.all_day === true || input.all_day === 1
        ? 1
        : input.all_day === false || input.all_day === 0 || input.all_day == null
          ? 0
          : null;
  if (
    allDay === null ||
    !Number.isInteger(duration) ||
    duration < 0 ||
    duration > 1440 ||
    (raw != null && raw !== '' && (typeof raw !== 'string' || raw.length > 40 || !Number.isFinite(Date.parse(raw)))) ||
    (allDay && (!raw || raw === '')) ||
    (duration > 0 && (!raw || raw === ''))
  )
    return null;
  return {
    due_at: raw && raw !== '' ? new Date(raw).toISOString() : null,
    duration_minutes: allDay ? 0 : duration,
    all_day: allDay,
  };
};
// today CRM: файлы задачи — до 10 вложений той же сделки, контакта или компании
const attachmentIdsFor = (raw, deal, contact, company) => {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > 10) return null;
  const ids = [...new Set(raw.map(Number))];
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1)) return null;
  const [type, entity] = deal
    ? ['deal', deal]
    : contact
      ? ['contact', contact]
      : company
        ? ['company', company]
        : [null, null];
  if (ids.length && !type) return null;
  for (const id of ids)
    if (!db.prepare('SELECT 1 FROM attachments WHERE id=? AND entity_type=? AND entity_id=?').get(id, type, entity))
      return null;
  return ids;
};
// файлы записи (задачи, примечания, коммуникации): id вложений той же сделки, контакта или компании
const withAttachments = rows =>
  rows.map(row => {
    const ids = parseJsonList(row.attachments_json);
    const files = ids.length
      ? db
          .prepare(
            `SELECT id,filename,byte_size,mime_type FROM attachments WHERE id IN (${ids.map(() => '?').join(',')})`,
          )
          .all(...ids)
      : [];
    return { ...row, attachments: files };
  });
// via — источник действия. Без него берётся источник текущего запроса (currentVia): это верно в
// синхронном обработчике. После await другой запрос успевает переставить источник, поэтому такой обработчик
// передаёт req.via сам (server/routes/files.js). Запись без автора («Система») источника не имеет
const source = (userId, via) => (userId == null ? null : via);
const event = (dealId, userId, text, via = currentVia()) =>
  db
    .prepare('INSERT INTO activity (deal_id,user_id,event,via) VALUES (?,?,?,?)')
    .run(dealId, userId, text, source(userId, via));
const entityEvent = (type, id, userId, text, via = currentVia()) =>
  db
    .prepare('INSERT INTO entity_activity (entity_type,entity_id,user_id,event,via) VALUES (?,?,?,?,?)')
    .run(type, id, userId, text, source(userId, via));
// изменения ролей и сотрудников в «Журнал действий» (server/journal.js, вид «Роли и доступ»)
const accessEvent = (type, id, name, userId, text, via = currentVia()) =>
  db
    .prepare('INSERT INTO access_activity (target_type,target_id,target_name,user_id,event,via) VALUES (?,?,?,?,?,?)')
    .run(type, id, name, userId, text, source(userId, via));
const entityFieldLabels = {
  name: 'Название',
  owner_id: 'Ответственный',
  company_id: 'Компания',
  position: 'Должность',
  website: 'Сайт',
  address: 'Адрес',
  phone: 'Телефон',
  work_phone: 'Рабочий телефон',
  email: 'Email',
  email2: 'Почта 2',
  email3: 'Почта 3',
  tags: 'Теги',
  notes: 'Примечание',
};
// имя связанной записи в тексте истории (решение контроллера 17): запись, которой автор правки после неё не видит
// (по политике, вместе с корзиной), пишется «скрытая запись» — текст хранится один для всех читателей. req — запрос
// автора; без него (система, триггеры) — имя, как раньше
const HIDDEN_RECORD = 'скрытая запись';
const linkedName = (req, kind, id, name) =>
  req && !seeEntity(req, kind, Number(id), { withDeleted: true }) ? HIDDEN_RECORD : name;
// поле-ссылка → таблица, из которой берётся имя, и вид записи для проверки видимости
const REFERENCE_FIELDS = {
  owner_id: { table: 'users', kind: null },
  company_id: { table: 'companies', kind: 'company' },
  contact_id: { table: 'contacts', kind: 'contact' },
};
const entityFieldValue = (field, raw, req = null) => {
  if (raw === null || raw === undefined || raw === '') return '—';
  const reference = REFERENCE_FIELDS[field];
  if (reference) {
    const name = db.prepare(`SELECT name FROM ${reference.table} WHERE id=?`).get(raw)?.name;
    if (!name) return '—';
    return reference.kind ? linkedName(req, reference.kind, raw, name) : name;
  }
  return String(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 160);
};
// req — запрос автора правки (имена связанных записей — по его видимости после правки); без него — имена как есть
const logEntityChanges = (type, id, userId, old, saved, req = null) => {
  for (const [field, common] of Object.entries(entityFieldLabels)) {
    if (!(field in saved)) continue;
    if (`${old[field] ?? ''}` === `${saved[field] ?? ''}`) continue;
    // у контакта два телефона: phone — «Мобильный»
    const label = type === 'contact' && field === 'phone' ? 'Мобильный телефон' : common;
    entityEvent(
      type,
      id,
      userId,
      `Поле «${label}»: ${entityFieldValue(field, old[field], req)} → ${entityFieldValue(field, saved[field], req)}`,
    );
  }
};
const dealFieldLabels = {
  name: 'Название',
  owner_id: 'Ответственный',
  price: 'Бюджет',
  contact_id: 'Контакт',
  company_id: 'Компания',
  source: 'Источник',
  tags: 'Теги',
  description: 'Описание',
};
const dealFieldValue = (field, raw, req) =>
  field === 'price'
    ? `${new Intl.NumberFormat('ru-RU').format(Number(raw) || 0)} ₽`
    : entityFieldValue(field, raw, req);
const DEAL_LINK_FIELDS = new Set(['owner_id', 'contact_id', 'company_id']);
// значение поля для сравнения до и после правки: ссылки — числом, остальное — строкой
const comparableDealValue = (field, row) =>
  DEAL_LINK_FIELDS.has(field) ? Number(row[field]) || 0 : String(row[field] ?? '');
const logDealChanges = (id, userId, old, saved, req = null) => {
  for (const [field, label] of Object.entries(dealFieldLabels)) {
    if (comparableDealValue(field, old) === comparableDealValue(field, saved)) continue;
    const was = dealFieldValue(field, old[field], req);
    const became = dealFieldValue(field, saved[field], req);
    event(id, userId, `Поле «${label}»: ${was} → ${became}`);
  }
};
const parseTags = input => {
  const unique = new Map();
  for (const raw of input.split(',')) {
    const tag = raw.trim(),
      key = tag.toLocaleLowerCase('ru');
    if (tag && !unique.has(key)) unique.set(key, tag);
  }
  return [...unique.values()];
};
// today CRM: все триггеры этапа «при переходе или создании» (server/triggers.js)
const runStageAutomation = (dealId, stageId, ownerId, userId) =>
  runEnterTriggers(db, dealId, stageId, userId || ownerId || null, { event });
const customTables = Object.freeze({ deal: 'deals', contact: 'contacts', company: 'companies' });
const customFieldsFor = (type, id) =>
  db
    .prepare(
      "SELECT f.*,COALESCE(v.value,'') value FROM custom_fields f LEFT JOIN custom_field_values v ON v.field_id=f.id AND v.entity_id=? WHERE f.entity_type=? ORDER BY f.sort_order,f.id",
    )
    .all(id, type);
const attachmentsFor = (type, id) =>
  db
    .prepare(
      'SELECT a.id,a.filename,a.mime_type,a.byte_size,a.created_at,u.name author FROM attachments a LEFT JOIN users u ON u.id=a.user_id WHERE a.entity_type=? AND a.entity_id=? ORDER BY a.id DESC',
    )
    .all(type, id);
// контакты карточки: видимость контакта и его компании — по политике (контакт видимой сделки виден и без «Базы»);
// у невидимой компании контакта нет ни названия, ни номера (company_id — из соединения, co.id)
const dealContactsFor = (req, id) => {
  const vis = visibilityOf(req),
    contact = entitySqlFor(vis, 'contact', 'c'),
    company = entitySqlFor(vis, 'company', 'co');
  return db
    .prepare(
      `SELECT c.id,c.name,c.first_name,c.last_name,c.position,c.phone,c.work_phone,c.email,c.email2,c.email3,co.id company_id,co.name company_name FROM deal_contacts dc JOIN contacts c ON c.id=dc.contact_id AND c.deleted_at IS NULL AND ${contact.sql} LEFT JOIN companies co ON co.id=c.company_id AND co.deleted_at IS NULL AND ${company.sql} WHERE dc.deal_id=@deal ORDER BY (c.id=(SELECT contact_id FROM deals WHERE id=@deal)) DESC,dc.created_at,c.id`,
    )
    .all({ ...contact.params, ...company.params, deal: id });
};
const dealCardCustomIds = () =>
  db
    .prepare("SELECT id FROM custom_fields WHERE entity_type='deal'")
    .all()
    .map(row => row.id);
const dealFilterKeys = [
  'preset',
  'name',
  'owner',
  'source',
  'tag',
  'stageIds',
  'priceFrom',
  'priceTo',
  'createdFrom',
  'createdTo',
];
// today CRM: новые условия фильтра сделок. Раньше их не было в проверке, и сохранить фильтр было нельзя (400).
const dealFilterListKeys = ['owners', 'tags', 'sources', 'createdBy', 'updatedBy'];
// pipelineIds — фильтр «Воронки» в «Все сделки»
const dealFilterExtraKeys = ['dateField', 'tasks', 'fields', 'pipelineIds', ...dealFilterListKeys];
const shortList = (list, max = 200) =>
  Array.isArray(list) && list.length <= max && list.every(item => typeof item === 'string' && item.length <= 255);
const DEAL_PRESETS = ['', 'open', 'mine', 'won', 'lost', 'noTasks', 'overdue'];
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
function validDealFilter(input) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some(key => !dealFilterKeys.includes(key) && !dealFilterExtraKeys.includes(key))
  )
    return false;
  const isShortText = key => typeof input[key] === 'string' && input[key].length <= 255;
  if (dealFilterKeys.some(key => key !== 'stageIds' && !isShortText(key))) return false;
  if (!DEAL_PRESETS.includes(input.preset)) return false;
  if (!Array.isArray(input.stageIds) || input.stageIds.length > 100 || input.stageIds.some(id => !int(id)))
    return false;
  if (
    input.pipelineIds !== undefined &&
    (!Array.isArray(input.pipelineIds) || input.pipelineIds.length > 200 || input.pipelineIds.some(id => !int(id)))
  )
    return false;
  if (input.owner && !int(input.owner)) return false;
  if (
    ['priceFrom', 'priceTo'].some(
      key => input[key] !== '' && (priceValue(input[key]) === null || Number(input[key]) > 1e12),
    )
  )
    return false;
  if (input.dateField !== undefined && !['created', 'updated'].includes(input.dateField)) return false;
  if (input.tasks !== undefined && !['', 'none', 'open', 'overdue'].includes(input.tasks)) return false;
  if (dealFilterListKeys.some(key => input[key] !== undefined && !shortList(input[key]))) return false;
  if (input.fields !== undefined) {
    const f = input.fields;
    if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
    const entries = Object.entries(f);
    if (
      entries.length > 100 ||
      entries.some(([id, v]) => !int(id) || !((typeof v === 'string' && v.length <= 255) || shortList(v, 100)))
    )
      return false;
  }
  return ['createdFrom', 'createdTo'].every(key => input[key] === '' || DATE_ONLY.test(input[key]));
}
// today CRM: причины отказа. Список видят все (для выбора), правят и видят число сделок — с settings.pipelines.
const lossReasonRows = withUsage => {
  const rows = db.prepare('SELECT id,name,position,hidden FROM loss_reasons ORDER BY position,id').all();
  if (!withUsage) return rows;
  const counts = new Map(
    db
      .prepare(
        "SELECT loss_reason name,COUNT(*) total FROM deals WHERE deleted_at IS NULL AND loss_reason<>'' GROUP BY loss_reason COLLATE NOCASE",
      )
      .all()
      .map(row => [row.name.toLocaleLowerCase('ru-RU'), row.total]),
  );
  return rows.map(row => ({ ...row, deals: counts.get(row.name.toLocaleLowerCase('ru-RU')) || 0 }));
};
const reasonTaken = (name, exceptId = 0) =>
  db
    .prepare('SELECT id,name FROM loss_reasons WHERE id<>?')
    .all(exceptId)
    .some(row => row.name.toLocaleLowerCase('ru-RU') === name.toLocaleLowerCase('ru-RU'));
const reasonName = v => {
  const name = value(v, 120);
  return name && name !== NO_REASON && !name.includes('\n') ? name : '';
};
// today CRM: управление тегами сделок — список с числами, переименование (и слияние), удаление во всех сделках.
// Теги лежат строкой через запятую в deals.tags; сравнение без учёта регистра. Дата изменения сделок не трогается.
const splitTags = raw =>
  String(raw || '')
    .split(',')
    .map(tag => tag.trim())
    .filter(Boolean);
const tagKey = tag => tag.toLocaleLowerCase('ru-RU');
// теги видимых человеку сделок (охват роли — visibleDealTagsSql): тег чужой сделки — тоже чужие данные
const dealTagCounts = req => {
  const counts = new Map();
  const tags = visibleDealTagsSql(req);
  for (const row of db.prepare(tags.sql).all(tags.params)) {
    const seen = new Set();
    for (const tag of splitTags(row.tags)) {
      const key = tagKey(tag);
      if (seen.has(key)) continue;
      seen.add(key);
      const item = counts.get(key) || { name: tag, count: 0 };
      item.count++;
      counts.set(key, item);
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'));
};
// переименование и удаление тега меняет тег только в видимых сделках (охват роли — dealScopeSql)
const rewriteDealTags = (from, to, req) => {
  const key = tagKey(from),
    userId = req.user.id,
    scope = dealScopeSql(req, 'd');
  let changed = 0;
  const rows = db
    .prepare(`SELECT d.id,d.tags FROM deals d WHERE d.tags<>'' AND ${scope.sql}`)
    .all(scope.params)
    .filter(row => splitTags(row.tags).some(tag => tagKey(tag) === key));
  const update = db.prepare('UPDATE deals SET tags=? WHERE id=?');
  const renameInRows = db.transaction(() => {
    rows.forEach(row => {
      const next = [];
      for (const tag of splitTags(row.tags)) {
        const value = tagKey(tag) === key ? to : tag;
        if (value && !next.some(item => tagKey(item) === tagKey(value))) next.push(value);
      }
      update.run(next.join(', ').slice(0, 1000), row.id);
      event(row.id, userId, to ? `Тег «${from}» переименован в «${to}»` : `Тег «${from}» удалён`);
      changed += 1;
    });
  });
  renameInRows();
  return changed;
};
// тег остался хотя бы в одной сделке (в невидимых тоже): общий цвет тега тогда не трогаем
const tagLeft = tag => {
  const key = tagKey(tag);
  return db
    .prepare("SELECT tags FROM deals WHERE tags<>''")
    .all()
    .some(row => splitTags(row.tags).some(item => tagKey(item) === key));
};
const defaultDealColumns = ['name', 'contact', 'company', 'stage', 'price'];
const validDealColumn = key =>
  [
    'name',
    'contact',
    'company',
    'stage',
    'loss_reason',
    'price',
    'owner',
    'source',
    'tags',
    'created',
    'updated',
    'pipeline',
  ].includes(key) ||
  (/^field:[1-9]\d*$/.test(key) &&
    !!int(key.slice(6)) &&
    !!db.prepare("SELECT id FROM custom_fields WHERE id=? AND entity_type='deal'").get(Number(key.slice(6))));
const entityColumnDefaults = {
  contact: ['name', 'company', 'owner', 'phone', 'email'],
  company: ['name', 'owner', 'phone', 'email'],
  all: ['name', 'company', 'owner', 'phone', 'email'],
};
const validEntityColumn = (kind, key) =>
  ['name', 'company', 'position', 'owner', 'phone', 'email', 'website', 'tags', 'created'].includes(key) ||
  (/^field:[1-9]\d*$/.test(key) &&
    !!db
      .prepare(
        "SELECT id FROM custom_fields WHERE id=? AND entity_type IN ('contact','company') AND (?='all' OR entity_type=?)",
      )
      .get(Number(key.slice(6)), kind, kind));
// today CRM: порядок полей в карточке сделки — администратор перетаскивает их; один порядок для всех.
// Ключи: стандартные поля (price, source, tags, description) и свои поля сделки (field:ID). Свои поля получают тот же sort_order.
const DEAL_STD_FIELDS = ['price', 'source', 'tags', 'description'];
// поля, которые всегда на виду (не под «ещё»), но стоят в общем порядке: ответственный, компания,
// должность основного контакта, контакт
const DEAL_FIXED_FIELDS = ['owner', 'company', 'position', 'contact'];
const readDealFieldOrder = () =>
  parseJsonList(db.prepare("SELECT value FROM app_settings WHERE key='deal_field_order'").get()?.value).filter(
    k => typeof k === 'string',
  );
// today CRM: просмотр картинки без скачивания — только PNG и JPEG, пересохранённые сервером (server/image-clean.js,
//), с запретом скриптов. GIF, WebP, SVG и прочее — только скачать
const viewableImage = /^image\/(png|jpeg)$/;
const publicFormRates = /** @type {Map<string, number[]>} */ (new Map());
// счётчик отправок форм не растёт бесконечно: раз в минуту убираем адреса без свежих отправок
setInterval(() => {
  const now = Date.now();
  for (const [key, times] of publicFormRates) if (!times.some(t => now - t < 60000)) publicFormRates.delete(key);
}, 60000).unref();
// условия видимости карточки: задачи сделки — по политике. Основной контакт, связанные контакты и компания самой
// сделки видны через неё (правило entitySqlFor: «запись видимой сделки»), поэтому отдельного условия не нужно —
// dealSelect зовут только для сделок, уже отобранных охватом (dealScopeSql). Условие на каждую строку списка
// стоило бы дорого (EXISTS по сделкам контакта и компании: на 200 000 сделок +60 мс на страницу без «Базы»).
// dealSelect(req) идёт с dealSelectParams(req) в одном запросе
const dealSelectScope = req => ({ task: taskSqlFor(visibilityOf(req), 't') });
const dealSelectParams = req => dealSelectScope(req).task.params;
const dealSelect = req => {
  const scope = dealSelectScope(req);
  return `SELECT d.*,s.name stage_name,s.color stage_color,s.pipeline_id,s.kind,p.name pipeline_name,u.name owner_name,c.name contact_name,co.name company_name,co.phone company_phone,co.email company_email,co.website company_website,co.address company_address,
  (SELECT group_concat(linked.name,' ') FROM deal_contacts dc JOIN contacts linked ON linked.id=dc.contact_id AND linked.deleted_at IS NULL WHERE dc.deal_id=d.id) contact_names,
  (SELECT COUNT(*) FROM deal_contacts dc JOIN contacts linked ON linked.id=dc.contact_id AND linked.deleted_at IS NULL WHERE dc.deal_id=d.id) contact_count,
  (SELECT json_group_object(cv.field_id,cv.value) FROM custom_field_values cv JOIN custom_fields cf ON cf.id=cv.field_id AND cf.entity_type='deal' WHERE cv.entity_id=d.id) custom_values,
  (SELECT m.kind FROM deal_communications m WHERE m.deal_id=d.id ORDER BY m.id DESC LIMIT 1) last_communication_kind,
  (SELECT substr(COALESCE(NULLIF(m.subject,''),m.body),1,160) FROM deal_communications m WHERE m.deal_id=d.id ORDER BY m.id DESC LIMIT 1) last_communication_text,
  (SELECT COUNT(*) FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL AND ${scope.task.sql}) open_tasks_count,
  (SELECT COUNT(*) FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL AND datetime(t.due_at)<datetime('now') AND ${scope.task.sql}) overdue_tasks_count,
  (SELECT MIN(t.due_at) FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL AND t.due_at IS NOT NULL AND ${scope.task.sql}) next_task_at,
  (SELECT MIN(t.due_at) FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL AND datetime(t.due_at)>=datetime('now') AND ${scope.task.sql}) upcoming_task_at
  FROM deals d JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id LEFT JOIN users u ON u.id=d.owner_id LEFT JOIN contacts c ON c.id=d.contact_id AND c.deleted_at IS NULL LEFT JOIN companies co ON co.id=d.company_id AND co.deleted_at IS NULL`;
};
const entityCsv = {
  contacts: {
    table: 'contacts',
    fields: [
      'id',
      'name',
      'first_name',
      'last_name',
      'company_name',
      'position',
      'phone',
      'work_phone',
      'email',
      'email2',
      'email3',
      'notes',
      'tags',
      'owner_name',
      'created_at',
    ],
    aliases: {
      name: ['name', 'имя', 'имя контакта', 'контакт'],
      first_name: ['first_name'],
      last_name: ['last_name', 'фамилия'],
      company: ['company_name', 'компания'],
      position: ['position', 'должность'],
      phone: ['phone', 'телефон', 'мобильный', 'мобильный телефон'],
      work_phone: ['work_phone', 'рабочий', 'рабочий телефон'],
      email: ['email', 'почта', 'e-mail'],
      email2: ['email2', 'почта 2', 'e-mail 2'],
      email3: ['email3', 'почта 3', 'e-mail 3'],
      notes: ['notes', 'примечание', 'описание'],
      tags: ['tags', 'теги'],
      owner: ['owner_name', 'ответственный'],
    },
  },
  companies: {
    table: 'companies',
    fields: [
      'id',
      'name',
      'website',
      'phone',
      'email',
      'email2',
      'email3',
      'notes',
      'tags',
      'owner_name',
      'created_at',
    ],
    aliases: {
      name: ['name', 'название', 'название компании', 'компания'],
      website: ['website', 'сайт'],
      phone: ['phone', 'телефон'],
      email: ['email', 'почта', 'e-mail'],
      email2: ['email2', 'почта 2', 'e-mail 2'],
      email3: ['email3', 'почта 3', 'e-mail 3'],
      notes: ['notes', 'примечание', 'описание'],
      tags: ['tags', 'теги'],
      owner: ['owner_name', 'ответственный'],
    },
  },
};

// откат слияния дублей той же кнопкой «Отменить», что и у остальных действий; права — как у отката из истории
// (POST /api/merges/:id/undo): изменять и удалять записи, главная запись видна
undo.register(
  'merge',
  ({ id }, userId) => duplicates.undoMerge(id, userId, entityEvent),
  ({ id }, req) => {
    const merge = db.prepare('SELECT kind,target_id FROM entity_merges WHERE id=?').get(id);
    return (
      !!merge && can(req, 'contacts.edit') && can(req, 'contacts.delete') && seeEntity(req, merge.kind, merge.target_id)
    );
  },
);
export {
  db,
  USER_WITH_ROLE,
  ACTIVE_USER,
  accessEvent,
  searchIndex,
  searchDigits,
  root,
  uploadDir,
  fail,
  hashPassword,
  verifyPassword,
  tokenHash,
  dropExpiredSessions,
  loginFailures,
  loginWindowMs,
  loginLimit,
  loginKey,
  loginState,
  limitState,
  recordLoginFailure,
  cookies,
  SESSION_COOKIE,
  sessionToken,
  setSession,
  auth,
  readLoginUser,
  userView,
  accessFor,
  can,
  isOwner,
  required,
  value,
  int,
  phoneValue,
  emailValue,
  emailListValue,
  validEmailList,
  placedPhone,
  contactName,
  CONTACT_EMPTY,
  API_ONLY_FIELD,
  companyByName,
  validEmail,
  EMAIL_ERROR,
  priceValue,
  lossReason,
  NO_REASON,
  realReason,
  LOSS_REASON_REQUIRED,
  DELETE_REASON_REQUIRED,
  personName,
  nameParts,
  stageKind,
  idExists,
  activeUserExists,
  entityAllowed,
  linkedEntityAllowed,
  liveDeal,
  dealAllowed,
  taskAllowed,
  taskLinksLive,
  taskSchedule,
  attachmentIdsFor,
  withAttachments,
  event,
  entityEvent,
  entityFieldLabels,
  entityFieldValue,
  linkedName,
  logEntityChanges,
  dealFieldLabels,
  dealFieldValue,
  logDealChanges,
  parseTags,
  runStageAutomation,
  undo,
  duplicates,
  customTables,
  fieldOptions,
  storedOptions,
  customValueError,
  customFieldsFor,
  attachmentsFor,
  dealContactsFor,
  dealCardCustomIds,
  dealFilterKeys,
  dealFilterListKeys,
  dealFilterExtraKeys,
  shortList,
  validDealFilter,
  lossReasonRows,
  reasonTaken,
  reasonName,
  splitTags,
  tagKey,
  dealTagCounts,
  rewriteDealTags,
  tagLeft,
  defaultDealColumns,
  validDealColumn,
  entityColumnDefaults,
  validEntityColumn,
  DEAL_STD_FIELDS,
  DEAL_FIXED_FIELDS,
  readDealFieldOrder,
  viewableImage,
  publicFormRates,
  dealSelect,
  dealSelectParams,
  entityCsv,
};
