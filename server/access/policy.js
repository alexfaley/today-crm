// Политика доступа: единственное место решений «можно / видно».
// Всё решается по роли сотрудника: права из каталога, охват сделок (все / отдел / свои), воронки (все / назначенные).
// Прежние столбцы прав сотрудника (role, *_access, разрешения) здесь не читаются.
// По умолчанию закрыто: нет доступа, чужой код в роли, неизвестный охват — запрет.
import { ALL_RIGHTS, guestAllowed, isRight } from './catalog.js';
import { MESSENGER_FIELD } from '../../src/contact-details.js';
import { LIST_TABS, drillTab } from '../report-tabs.js';

// база задаётся из core.js после createDb: политике нужны отдел и сделки, а core.js сюда не подключить (цикл)
let db = null;
export const usePolicyDb = handle => {
  db = handle;
};

const nowSec = () => Math.floor(Date.now() / 1000);
const DEAL_SCOPES = new Set(['all', 'group', 'own']);
const ALL = new Set(ALL_RIGHTS);

// разобранные права ролей. Ключ — содержимое строки роли, а не только время правки: две правки за одну секунду
// дают тот же updated_at, и верность прав от часов зависеть не должна
const rightsCache = new Map();
const RIGHTS_CACHE_LIMIT = 256;
function parseRights(row, guest) {
  const key = `${row.role_id}:${row.updated_at}:${row.rights_json}:${row.deal_scope}:${row.pipeline_scope}:${row.kind}`;
  const hit = rightsCache.get(key);
  if (hit) return hit;
  let list = [];
  try {
    const parsed = JSON.parse(row.rights_json);
    if (Array.isArray(parsed)) list = parsed;
  } catch {
    // битый JSON — пустой набор прав
  }
  // гостевой роли сервер оставляет только права с признаком «можно гостю», что бы ни лежало в базе
  const rights = new Set(
    list.filter(code => typeof code === 'string' && isRight(code) && (!guest || guestAllowed(code))),
  );
  if (rightsCache.size >= RIGHTS_CACHE_LIMIT) rightsCache.clear();
  rightsCache.set(key, rights);
  return rights;
}

// строка сессии (users + roles) → доступ на время запроса
export function accessFor(row) {
  const owner = row.kind === 'owner';
  const guest = row.kind === 'guest';
  return Object.freeze({
    userId: row.id,
    roleId: row.role_id,
    kind: row.kind,
    // администратор всегда со всеми правами и всей видимостью, что бы ни лежало в строке роли
    rights: owner ? ALL : parseRights(row, guest),
    // гость видит все сделки назначенных воронок, что бы ни лежало в строке роли
    dealScope: owner || guest ? 'all' : DEAL_SCOPES.has(row.deal_scope) ? row.deal_scope : 'own',
    // у гостя воронки всегда «только назначенные»
    pipelineScope: owner || (!guest && row.pipeline_scope === 'all') ? 'all' : 'assigned',
    groupId: row.group_id ?? null,
  });
}

// доступ запроса: его ставит auth. Внутренний запрос без auth ({ user: { id } } — расчёт в потоке, сверка в тестах)
// получает роль этого сотрудника из базы; нет сотрудника, роли или он отключён — доступа нет
const loaded = new WeakMap();
const ROLE_OF_USER =
  'SELECT u.id,u.group_id,u.role_id,r.kind,r.rights_json,r.deal_scope,r.pipeline_scope,r.updated_at FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=? AND u.disabled_at IS NULL AND (u.access_until IS NULL OR u.access_until>?)';
export function accessOf(req) {
  if (!req || typeof req !== 'object') return null;
  if (req.access) return req.access;
  const id = req.user?.id;
  if (!db || !Number.isSafeInteger(id) || id <= 0) return null;
  if (!loaded.has(req)) {
    const row = db.prepare(ROLE_OF_USER).get(id, nowSec());
    loaded.set(req, row ? accessFor(row) : null);
  }
  return loaded.get(req);
}

export const isOwner = req => accessOf(req)?.kind === 'owner';
// гость: справочники и ответы ему урезаются, срок доступа бывает только у него
export const isGuest = req => accessOf(req)?.kind === 'guest';
// запись через маршрут «только вход»: гость меняет только личное — маршруты, объявленные
// personal (язык, тема, пароль, свои отчёты…). Остальная запись signedIn гостю закрыта; сотрудникам — как раньше
export const maySignedWrite = (req, personal) => personal === true || (!!accessOf(req) && !isGuest(req));

// запрос по личному ключу: req.via ставит только вход по ключу (server/core.js). Выпуск ключа и смена
// своего пароля — только из браузера: утёкший ключ не размножается и не перехватывает
// учётную запись. Отозвать свой ключ по ключу можно
export const keyRequest = req => req.via != null;
// намеренный дубль контакта или компании («Всё равно создать»): только
// администратор и только из браузера — по ключу (API, MCP, агент) дубль не заводится никогда
export const mayForceDuplicate = req => isOwner(req) && !keyRequest(req);
// Страница подключения Telegram проверяет владельца и доступ к интеграциям ещё до первого канала.
export const mayConfigureTelegram = req =>
  process.env.TODAY_CRM_TELEGRAM_PORTAL === '1' &&
  !keyRequest(req) &&
  isOwner(req) &&
  can(req, 'settings.integrations');
// «Переезд из ОМА»: переезд пишет во всю базу и заводит сотрудников — только
// владелец CRM и только из браузера. По ключу (API, MCP, агент) все маршруты /api/migration закрыты, чтение тоже
export const mayMigrate = req => isOwner(req) && !keyRequest(req);
export const MIGRATE_DENIED = 'Переезд доступен только владельцу CRM из браузера';
// поле «Только из API» (custom_fields.api_only) пишут общие ключи интеграций; личный ключ сотрудника — нет:
// сотрудник руками его не правит, и его агент тоже. В v4 PATCH такое поле пропускается молча, как
// скрытое от роли
export const mayWriteApiOnly = (req, field) => !field.api_only || !keyRequest(req);
export const BROWSER_ONLY = 'Это действие — только из браузера';
// настройки CRM по ключу только читаются: запись маршрута, в объявлении которого (need или
// needAny) есть хоть одно из этих прав, — только из браузера. Утёкший ключ администратора не заводит сотрудника,
// общий ключ и роль, не меняет чужие пароли и почту. settings.pipelines (воронки, этапы, поля) сюда не входит
const BROWSER_ONLY_RIGHTS = new Set([
  'settings.users',
  'settings.roles',
  'settings.integrations',
  'settings.maintenance',
]);
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const keyMayWrite = (req, codes) =>
  !keyRequest(req) || READ_METHODS.has(req.method) || !codes.some(code => BROWSER_ONLY_RIGHTS.has(code));

// инструмент MCP в tools/list: у роли все права маршрутов инструмента (rights — из их объявлений,
// server/routes/mcp.js), а запись по ключу не упирается в «только из браузера» — те же решения, что у самих маршрутов
// (need → keyMayWrite, keyRule → keyRouteAllowed). Это подсказка агенту: tools/call скрытого инструмента всё равно
// идёт в маршрут и получает его ответ
export const mcpToolAllowed = (req, { rights, write }) =>
  rights.every(code => can(req, code)) && (!write || !rights.some(code => BROWSER_ONLY_RIGHTS.has(code)));

// маршрут /api/v1 и /api/v4: у каждого своё правило { rights } — какие права роли нужны личному
// ключу сверх входа; видимость и скрытие полей решает сам маршрут через функции ниже. Общий ключ интеграции правило
// не проверяет: у него области ключа, как раньше. Правила нет или оно не той формы — закрыто
export function keyRouteAllowed(req, rule) {
  if (!keyRequest(req)) return true;
  const rights = rule && typeof rule === 'object' && Array.isArray(rule.rights) ? rule.rights : null;
  return rights !== null && rights.every(code => can(req, code));
}

// опечатка в коде права — громкая ошибка, а не тихий запрет или допуск
export function can(req, code) {
  if (!isRight(code)) throw new Error('Неизвестное право: ' + code);
  return accessOf(req)?.rights.has(code) === true;
}

// --- защита от повышения прав ---

// ширина видимости: свои < отдела < все; назначенные воронки < все
const DEAL_RANK = { own: 0, group: 1, all: 2 };
const PIPELINE_RANK = { assigned: 0, all: 1 };
const rank = (table, key) => (typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : null);

// роль с такими правами и видимостью не шире роли запроса. Владелец может всё
export function roleWithin(req, rights, dealScope, pipelineScope = 'all') {
  const access = accessOf(req);
  if (!access) return false;
  if (access.kind === 'owner') return true;
  if (!Array.isArray(rights) || !rights.every(code => access.rights.has(code))) return false;
  const deal = rank(DEAL_RANK, dealScope),
    pipeline = rank(PIPELINE_RANK, pipelineScope);
  return (
    deal !== null &&
    pipeline !== null &&
    deal <= DEAL_RANK[access.dealScope] &&
    pipeline <= PIPELINE_RANK[access.pipelineScope]
  );
}

// действующее содержимое строки роли (как его увидит политика): права в порядке каталога, видимость, воронки.
// У роли владельца — все права и вся видимость, у гостевой — только права «можно гостю» и назначенные воронки
export function roleContent(role) {
  const access = accessFor({
    id: 0,
    role_id: role.id,
    kind: role.kind,
    rights_json: role.rights_json,
    deal_scope: role.deal_scope,
    pipeline_scope: role.pipeline_scope,
    updated_at: role.updated_at,
  });
  return {
    rights: ALL_RIGHTS.filter(code => access.rights.has(code)),
    dealScope: access.dealScope,
    pipelineScope: access.pipelineScope,
  };
}

const roleRowWithin = (req, role) => {
  const content = roleContent(role);
  return roleWithin(req, content.rights, content.dealScope, content.pipelineScope);
};

// править или удалять роль: роль владельца не меняет никто (даже владелец), свою роль — только владелец,
// остальные — только роли не шире своей
export function mayChangeRole(req, role) {
  const access = accessOf(req);
  if (!access || !role || role.kind === 'owner') return false;
  if (access.kind === 'owner') return true;
  return role.id !== access.roleId && roleRowWithin(req, role);
}

// несовместимые сочетания прав и видимости: настройка воронок при «только назначенных воронках» правит чужие
// воронки; общий ключ API и обслуживание видят всю базу — с видимостью не «все» это обход видимости.
// Текст 400 или null. Сервер такую роль не сохраняет и не назначает
export const SCOPE_CONFLICT = 'Это право требует видимости всех сделок и воронок';
export function scopeConflict(rights, dealScope, pipelineScope) {
  const has = code => Array.isArray(rights) && rights.includes(code);
  if (has('settings.pipelines') && pipelineScope !== 'all') return SCOPE_CONFLICT;
  if ((has('settings.integrations') || has('settings.maintenance')) && (dealScope !== 'all' || pipelineScope !== 'all'))
    return SCOPE_CONFLICT;
  return null;
}

// почему роль нельзя назначить сотруднику: нет роли; гость появляется только по приглашению;
// несовместимое сочетание — его текст. null — можно. role — строка роли (rights_json) или её вид в API (rights)
export const GUEST_BY_INVITE = 'Гостя приглашают по ссылке';
export function roleAssignError(role) {
  if (!role) return 'Выберите роль сотрудника';
  if (role.kind === 'guest') return GUEST_BY_INVITE;
  const content = roleContent(role);
  const rights = Array.isArray(role.rights) ? role.rights : content.rights;
  return scopeConflict(rights, content.dealScope, content.pipelineScope);
}
export const roleAssignable = role => !!role && roleAssignError(role) === null;

// смена роли пересекает границу гостя: ровно одна из ролей гостевая. Гость не становится сотрудником и обратно —
// у гостя срок, урезанные справочники и вход по приглашению, у сотрудника их нет
export const guestKindChange = (oldRole, newRole) => (oldRole?.kind === 'guest') !== (newRole?.kind === 'guest');
export const GUEST_KIND_CHANGE = 'Гостя нельзя перевести в сотрудники и обратно';

// почему сотрудника (или сотрудников удаляемой роли) нельзя перевести с роли oldRole на newRole: через границу гостя —
// нельзя; гостевую на гостевую — можно (в гостевой роли несовместимых сочетаний не бывает: права только «можно гостю»,
// воронки назначенные); обычную — как при назначении. null — можно. Ширину роли проверяет mayAssignRole
export function roleChangeError(oldRole, newRole) {
  if (!newRole) return roleAssignError(null);
  if (guestKindChange(oldRole, newRole)) return GUEST_KIND_CHANGE;
  if (newRole.kind === 'guest') return null;
  return roleAssignError(newRole);
}

// назначить роль сотруднику (или перевести на неё сотрудников удаляемой роли): не шире своей.
// Роль администратора назначает только администратор: даже роль со всеми правами не делает других владельцами
export const mayAssignRole = (req, role) => !!role && (role.kind === 'owner' ? isOwner(req) : roleRowWithin(req, role));

// пригласить гостя: роль гостевая и не шире своей, воронки — хотя бы одна и в пределах
// своих. Срок приглашения разбирает guest-access.js
export const mayInviteGuest = (req, role, pipelineIds) =>
  role?.kind === 'guest' &&
  mayAssignRole(req, role) &&
  Array.isArray(pipelineIds) &&
  pipelineIds.length > 0 &&
  mayAssignPipelines(req, pipelineIds);

// видеть и отзывать приглашение: кадровик людей, у которого все воронки приглашения — в пределах его своих.
// Чужое приглашение для него как несуществующее (404)
export const seeInvite = (req, pipelineIds) =>
  can(req, 'settings.users') && Array.isArray(pipelineIds) && mayAssignPipelines(req, pipelineIds);

// отдел — граница кадровых действий. У кого видимость сделок не «все», тот видит сделки своего отдела (или свои);
// заведи он сотрудника в чужом отделе, переведи туда своего или возьми чужой вход — и его видимость шире роли.
// Поэтому такой человек ставит в отдел только свой (без отдела — только если сам без отдела)
const sameGroup = (a, b) => (a ?? null) === (b ?? null);
export function mayPlaceInGroup(req, groupId) {
  const access = accessOf(req);
  if (!access) return false;
  if (access.kind === 'owner' || access.dealScope === 'all') return true;
  return sameGroup(groupId, access.groupId);
}

// назначенные воронки сотрудника: владелец и кто видит все воронки — любые; остальные — только из своих назначенных
// (иначе выданная воронка шире своей видимости). Несуществующая воронка у такого — тоже отказ: ответ не выдаёт,
// есть ли воронка с этим номером
export function mayAssignPipelines(req, ids) {
  const vis = visibilityOf(req);
  if (!vis || !Array.isArray(ids)) return false;
  if (accessOf(req).kind === 'owner' || vis.pipes === null) return true;
  const mine = new Set(JSON.parse(vis.pipes));
  return ids.every(id => mine.has(id));
}
// воронки, которые запрос видит: null — все, иначе набор номеров (назначенные)
export const visiblePipelineIds = req => {
  const vis = visibilityOf(req);
  if (!vis) return new Set();
  return vis.pipes === null ? null : new Set(JSON.parse(vis.pipes));
};

// воронки — тоже граница кадровых действий. У кого воронки «только назначенные», тот управляет только сотрудниками,
// чьи назначенные воронки все в его наборе: иначе сброс пароля и вход сотрудником, смена его роли или перенос
// показали бы чужую воронку. Роль сотрудника на всех воронках шире такой видимости — её отсекает roleRowWithin
function pipelinesWithin(req, userId) {
  const mine = visiblePipelineIds(req);
  if (mine === null) return true;
  const theirs = policyDb().prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=?').pluck().all(userId);
  return theirs.every(id => mine.has(id));
}

// менять сотрудника (данные, роль, пароль, отключение): target — строка сотрудника с его ролью и отделом
// (group_id, kind, rights_json, deal_scope, pipeline_scope). Владелец — всех; остальные — не себя (свои данные —
// через /api/me), не владельцев, только сотрудников с ролью не шире своей, при видимости не «все» — только своего
// отдела, при назначенных воронках — только с воронками из своего набора
export function mayManageUser(req, target) {
  const access = accessOf(req);
  if (!access || !target) return false;
  if (access.kind === 'owner') return true;
  if (target.id === access.userId || target.kind === 'owner') return false;
  if (!mayPlaceInGroup(req, target.group_id)) return false;
  if (!roleRowWithin(req, { ...target, id: target.role_id })) return false;
  return pipelinesWithin(req, target.id);
}

// перевести всех сотрудников роли (удаление роли с move_to) — кадровое действие над каждым из них (и отключёнными):
// при видимости не «все» — все из моего отдела, при назначенных воронках — у всех воронки из моего набора.
// Сама роль уже проверена mayChangeRole (не шире моей)
export function mayMoveRoleHolders(req, roleId) {
  const access = accessOf(req);
  if (!access) return false;
  if (access.kind === 'owner') return true;
  const holders = policyDb().prepare('SELECT id,group_id FROM users WHERE role_id=?').all(roleId);
  return holders.every(user => mayPlaceInGroup(req, user.group_id) && pipelinesWithin(req, user.id));
}

// записи «Журнала действий» о ролях и сотрудниках (вид «Роли и доступ»): только кадровикам — права ролей,
// отключения и переводы между отделами остальным не показываются
export const seeAccessJournal = req => can(req, 'settings.users') || can(req, 'settings.roles');

// история прав одной записи («История роли», «История» в окне сотрудника): роль — кадровику ролей,
// сотрудник — кадровику людей, который этого сотрудника правит (свой отдел, свои воронки; администратора — нет).
// Права на «Журнал действий» не нужно. target — строка сотрудника, как для mayManageUser; для роли не нужна
export function mayReadAccessHistory(req, type, target) {
  if (type === 'role') return can(req, 'settings.roles');
  if (type === 'user') return can(req, 'settings.users') && mayManageUser(req, target);
  return false;
}

// названия воронок, которые читатель истории прав может видеть в её строках («воронки: + Продажи, − Выставки»):
// null — любые (видит все воронки), иначе — названия его видимых воронок. Чужое название access-log.js закрывает
export function historyPipelineNames(req) {
  const ids = visiblePipelineIds(req);
  if (ids === null) return null;
  return new Set(
    policyDb()
      .prepare('SELECT name FROM pipelines WHERE id IN (SELECT value FROM json_each(?))')
      .pluck()
      .all(JSON.stringify([...ids])),
  );
}

// база политики: без неё отдел и назначенные воронки не узнать — громкая ошибка, а не падение на null
const policyDb = () => {
  if (!db) throw new Error('Политике не передана база');
  return db;
};

// подготовленные запросы видимости одной записи (seeDeal, seeLead): ждущие запросы переписки (server/comms/live.js)
// зовут их на каждое событие, и разбор SQL стоил бы дороже самого чтения. Текст зависит только от вида видимости
// (номера — параметрами), поэтому запросов немного; на всякий случай кэш не растёт больше PREPARED_MAX
const PREPARED_MAX = 200;
const preparedCache = { db: null, statements: new Map() };
function prepared(sql) {
  const base = policyDb();
  if (preparedCache.db !== base) Object.assign(preparedCache, { db: base, statements: new Map() });
  let statement = preparedCache.statements.get(sql);
  if (!statement) {
    if (preparedCache.statements.size >= PREPARED_MAX) preparedCache.statements.clear();
    statement = base.prepare(sql);
    preparedCache.statements.set(sql, statement);
  }
  return statement;
}

// отдел: номера всех сотрудников с тем же отделом, включая отключённых и с вышедшим сроком: руководитель видит
// сделки ушедшего и переназначает их. JSON — одним параметром для json_each(@team)
function teamOf(access) {
  const ids = policyDb().prepare('SELECT id FROM users WHERE group_id=? ORDER BY id').pluck().all(access.groupId);
  return JSON.stringify(ids);
}

// назначенные воронки сотрудника (user_pipelines), JSON для json_each(@scopePipes)
function pipesOf(access) {
  const ids = policyDb()
    .prepare('SELECT pipeline_id FROM user_pipelines WHERE user_id=? ORDER BY pipeline_id')
    .pluck()
    .all(access.userId);
  return JSON.stringify(ids);
}

// свои поля контакта и компании, чьё имя — мессенджер (то же правило, что у кнопки «Написать» в браузере). Полей
// десятки, запрос по маленькой таблице — раз на запрос и только у роли без see.contact_details. Без базы (расчёт
// условий SQL в тестах) список не узнать — null: present тогда скрывает все свои поля (закрыто по умолчанию)
const messengerFields = () =>
  db
    ? Object.freeze(
        db
          .prepare("SELECT id,name FROM custom_fields WHERE entity_type IN ('contact','company') ORDER BY id")
          .all()
          .filter(field => MESSENGER_FIELD.test(field.name))
          .map(field => field.id),
      )
    : null;

// охват сделок без чтения базы: «отдел» без отдела — «свои»
const dealsOf = access => (access.dealScope === 'group' && access.groupId == null ? 'own' : access.dealScope);

// видимость запроса — замороженный простой объект: его без изменений получают поток поиска и тяжёлых отчётов
// (structuredClone), сами права они не считают. Считается раз на запрос (по объекту доступа).
//   me — номер сотрудника; deals — 'all' | 'group' | 'own'; team — JSON номеров отдела (при 'group', иначе '[]');
//   pipes — JSON назначенных воронок, null — все; base — «База» (все контакты и компании);
//   see — телефоны и почты, файлы, примечания; hiddenFields — номера своих полей контакта и компании, скрытых от роли
//   (мессенджеры без see.contact_details; null — неизвестно, скрыты все); guest — гость (почты сотрудников ему не
//   отдаются). Что убрать из ответа, решает present.js
const visibilities = new WeakMap();
export function visibilityOf(req) {
  const access = accessOf(req);
  if (!access) return null;
  let vis = visibilities.get(access);
  if (!vis) {
    const deals = dealsOf(access);
    const contactDetails = can(req, 'see.contact_details');
    vis = Object.freeze({
      me: access.userId,
      deals,
      team: deals === 'group' ? teamOf(access) : '[]',
      pipes: access.pipelineScope === 'all' ? null : pipesOf(access),
      base: can(req, 'section.base'),
      see: Object.freeze({
        contactDetails,
        files: can(req, 'see.files'),
        notes: can(req, 'see.notes'),
      }),
      hiddenFields: contactDetails ? Object.freeze([]) : messengerFields(),
      guest: access.kind === 'guest',
    });
    visibilities.set(access, vis);
  }
  return vis;
}

const ALIAS = /^[A-Za-z_]\w*$/;
const checkAlias = (alias, what) => {
  if (typeof alias !== 'string' || !ALIAS.test(alias)) throw new Error(`Неверный псевдоним таблицы ${what}: ${alias}`);
};
const NOTHING = () => ({ sql: '0', params: {} });

// условие SQL «какие сделки видны» по готовой видимости и его параметры (параметры — всё, на что ссылается условие).
// Чистая функция: её зовут и потоки. Владелец — по индексу idx_deals_owner_live, воронки — по idx_deals_stage_live.
// Параметр воронок — @scopePipes: @pipes уже занят фильтрами истории и журнала
export function dealSqlFor(vis, alias = 'd') {
  checkAlias(alias, 'сделок');
  if (!vis) return NOTHING();
  const parts = [];
  const params = {};
  if (vis.deals === 'own') {
    parts.push(`${alias}.owner_id=@me`);
    params.me = vis.me;
  } else if (vis.deals === 'group') {
    parts.push(`${alias}.owner_id IN (SELECT value FROM json_each(@team))`);
    params.team = vis.team;
  } else if (vis.deals !== 'all') return NOTHING();
  // «все воронки» — только явный null; нет ключа или не строка — закрыто (видимость приходит в поток данными)
  if (vis.pipes !== null) {
    if (typeof vis.pipes !== 'string') return NOTHING();
    parts.push(
      `${alias}.stage_id IN (SELECT st.id FROM stages st WHERE st.pipeline_id IN (SELECT value FROM json_each(@scopePipes)))`,
    );
    params.scopePipes = vis.pipes;
  }
  if (!parts.length) return { sql: '1', params };
  return { sql: parts.length === 1 ? parts[0] : `(${parts.join(' AND ')})`, params };
}

export const dealScopeSql = (req, alias = 'd') => dealSqlFor(visibilityOf(req), alias);

// условие SQL «какие воронки видны» (таблица pipelines под псевдонимом alias)
export function pipelineSqlFor(vis, alias = 'p') {
  checkAlias(alias, 'воронок');
  if (!vis) return NOTHING();
  if (vis.pipes === null) return { sql: '1', params: {} };
  if (typeof vis.pipes !== 'string') return NOTHING();
  return { sql: `${alias}.id IN (SELECT value FROM json_each(@scopePipes))`, params: { scopePipes: vis.pipes } };
}
export const pipelineScopeSql = (req, alias = 'p') => pipelineSqlFor(visibilityOf(req), alias);

// воронка и этап: невидимые и несуществующие — одинаково false (номер не выдаёт, что запись есть)
export function seePipeline(req, id) {
  const vis = visibilityOf(req);
  if (!vis || !id) return false;
  const { sql, params } = pipelineSqlFor(vis, 'p');
  return !!policyDb()
    .prepare(`SELECT 1 FROM pipelines p WHERE p.id=@id AND ${sql}`)
    .get({ ...params, id });
}
export function seeStage(req, stageId) {
  const vis = visibilityOf(req);
  if (!vis || !stageId) return false;
  const { sql, params } = pipelineSqlFor(vis, 'p');
  return !!policyDb()
    .prepare(`SELECT 1 FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE s.id=@id AND ${sql}`)
    .get({ ...params, id: stageId });
}

// воронка скрыта от запроса: при «назначенных воронках» — невидимая или несуществующая; при всех воронках — никогда
// (чужой номер там даёт пустой список, как и в API v4)
export const hiddenPipeline = (req, id) => {
  const vis = visibilityOf(req);
  return !vis || (vis.pipes !== null && !seePipeline(req, id));
};

// видит все сделки: видимость «все» и все воронки (то же, что visibilityOf: deals 'all' и pipes null, без чтения базы)
export const seesAllDeals = req => {
  const access = accessOf(req);
  return !!access && dealsOf(access) === 'all' && access.pipelineScope === 'all';
};

// одна сделка: живая и в пределах видимости; withDeleted — и из корзины (отмена удаления)
export function seeDeal(req, id, { withDeleted = false } = {}) {
  if (!id) return false;
  const { sql, params } = dealScopeSql(req, 'd');
  const live = withDeleted ? '' : ' AND d.deleted_at IS NULL';
  return !!prepared(`SELECT 1 FROM deals d WHERE d.id=@id${live} AND ${sql}`).get({ ...params, id });
}

// --- справочники гостя: только то, что относится к его воронкам ---

// номера сотрудников, которых гость видит в справочнике: ответственные живых сделок его воронок и он сам.
// Запрос номеров для `u.id IN (${sql})`; сделки — по idx_deals_stage_live (этап, удаление, ответственный — без чтения
// строк сделок)
export function guestUsersSql(req) {
  const vis = visibilityOf(req);
  if (!vis) return { sql: 'SELECT NULL WHERE 0', params: {} };
  const deal = dealSqlFor(vis, 'd');
  return {
    sql: `SELECT d.owner_id FROM deals d WHERE d.deleted_at IS NULL AND ${deal.sql} UNION SELECT @me`,
    params: { ...deal.params, me: vis.me },
  };
}

// теги видимых сделок для любой роли: запрос строк d.tags (список тегов, их цвета, «Ваши цвета» в палитре). Тег
// чужой сделки — чужие данные. У гостя и при назначенных воронках сделки — по idx_deals_stage_live
export function visibleDealTagsSql(req) {
  const deal = dealScopeSql(req, 'd');
  return {
    sql: `SELECT d.tags FROM deals d WHERE d.deleted_at IS NULL AND d.tags<>'' AND ${deal.sql}`,
    params: deal.params,
  };
}

// свои поля, которые видит гость: поля сделки — все, как у сотрудника; поля контакта
// и компании — все, кроме скрытых от роли (hiddenFields; null — скрыты все). null — не гость, справочник целиком.
// Иначе проверка строки поля { id, entity_type }
export function guestFieldFilter(req) {
  if (!isGuest(req)) return null;
  const vis = visibilityOf(req);
  const hidden = Array.isArray(vis?.hiddenFields) ? new Set(vis.hiddenFields) : null;
  return field => field?.entity_type === 'deal' || (hidden !== null && !hidden.has(field?.id));
}

// видимость пришла данными (поток, structuredClone): форма проверяется, чужое — закрыто, как в dealSqlFor
export const visValid = vis =>
  !!vis &&
  typeof vis === 'object' &&
  Number.isSafeInteger(vis.me) &&
  DEAL_SCOPES.has(vis.deals) &&
  (vis.deals !== 'group' || typeof vis.team === 'string') &&
  (vis.pipes === null || typeof vis.pipes === 'string');

// «ответственный в пределах охвата»: свои — я, отдел — сотрудник отдела; null — без условия (охват «все»)
const ownerSql = (vis, column) =>
  vis.deals === 'own'
    ? { sql: `${column}=@me`, params: { me: vis.me } }
    : vis.deals === 'group'
      ? { sql: `${column} IN (SELECT value FROM json_each(@team))`, params: { team: vis.team } }
      : null;

// условие SQL «какие задачи видны»: назначенные мне, при «отделе» — сотрудникам отдела, и задачи видимых живых
// сделок; «все» и все воронки — все. Без see.notes (примечания, задачи, история) — только назначенные мне.
// Гость ответственным не бывает (mayAssignOwner), и ветки «назначенные мне» у него нет вовсе: задачи он видит только
// через сделки своих воронок, без see.notes — никаких (защита на случай правки базы).
// Сделка задачи — коррелированный подзапрос по первичному ключу: в списке задач сделки план — SEARCH по idx_tasks_deal
export function taskSqlFor(vis, alias = 't') {
  checkAlias(alias, 'задач');
  if (!visValid(vis)) return NOTHING();
  // гостю без see.notes — пустой набор номеров: план идёт по первичному ключу, а не перебором таблицы (условие «0»)
  if (vis.see?.notes !== true)
    return vis.guest === false
      ? { sql: `${alias}.owner_id=@me`, params: { me: vis.me } }
      : { sql: `${alias}.id IN (SELECT NULL WHERE 0)`, params: {} };
  const deal = dealSqlFor(vis, `${alias}_d`);
  if (deal.sql === '0') return NOTHING();
  if (deal.sql === '1') return { sql: '1', params: {} };
  const d = `${alias}_d`;
  const viaDeal = `EXISTS(SELECT 1 FROM deals ${d} WHERE ${d}.id=${alias}.deal_id AND ${d}.deleted_at IS NULL AND ${deal.sql})`;
  if (vis.guest !== false) return { sql: viaDeal, params: deal.params };
  const owner = ownerSql(vis, `${alias}.owner_id`) ?? { sql: `${alias}.owner_id=@me`, params: { me: vis.me } };
  return {
    sql: `(${owner.sql} OR ${viaDeal})`,
    params: { ...owner.params, ...deal.params },
  };
}
export const taskScopeSql = (req, alias = 't') => taskSqlFor(visibilityOf(req), alias);

// то же множество задач для списков и счётчиков: «мои» и «по моей сделке» собираются от индексов (задачи по владельцу
// idx_tasks_owner_live, задачи видимых сделок — от сделок по idx_deals_owner_live и idx_tasks_deal), а не проверкой
// каждой строки таблицы (SCAN tasks: 95 мс на 77 000 задач). Для отдела — тот же набор по сотрудникам отдела.
// Видимость «все сделки» с назначенными воронками, «все» и без примечаний — как у taskSqlFor. Проверка одной задачи
// (seeTask) и список задач сделки остаются строчными (taskSqlFor): там план идёт от номера записи
export function taskListSqlFor(vis, alias = 't') {
  checkAlias(alias, 'задач');
  const row = taskSqlFor(vis, alias);
  if (!visValid(vis) || vis.see?.notes !== true || vis.deals === 'all' || row.sql === '0' || row.sql === '1')
    return row;
  const owner = ownerSql(vis, 'lst_o.owner_id');
  const deal = dealSqlFor(vis, 'lst_d');
  if (!owner || deal.sql === '0') return row;
  return {
    sql: `${alias}.id IN (SELECT lst_o.id FROM tasks lst_o WHERE ${owner.sql} UNION SELECT lst_dt.id FROM deals lst_d CROSS JOIN tasks lst_dt ON lst_dt.deal_id=lst_d.id WHERE lst_d.deleted_at IS NULL AND ${deal.sql})`,
    params: { ...owner.params, ...deal.params },
  };
}
export const taskListSql = (req, alias = 't') => taskListSqlFor(visibilityOf(req), alias);

// условие SQL «какие контакты (компании) видны» — для соединений и проверки одной записи. С «Базой» — все; без неё —
// свои (ответственный я) и связанные с видимой живой сделкой: контакт — основной контакт сделки (idx_deals_contact_live)
// или в её контактах (idx_deal_contacts_contact), компания — компания сделки (idx_deals_company_live).
// Удаление самой записи условие не проверяет: живая она или в корзине — решает место вызова.
// Внутренние псевдонимы ${alias}_d, ${alias}_dc, ${alias}_d2: в одном запросе уживаются условия разных таблиц
const ENTITY_TABLES = { contact: 'contacts', company: 'companies' };
const entityTable = kind => {
  if (typeof kind !== 'string' || !Object.hasOwn(ENTITY_TABLES, kind))
    throw new Error('Неизвестный тип записи: ' + kind);
  return ENTITY_TABLES[kind];
};
export function entitySqlFor(vis, kind, alias) {
  entityTable(kind);
  checkAlias(alias, kind === 'contact' ? 'контактов' : 'компаний');
  if (!visValid(vis)) return NOTHING();
  if (vis.base === true) return { sql: '1', params: {} };
  const a = alias,
    d = `${a}_d`,
    dc = `${a}_dc`,
    d2 = `${a}_d2`;
  const deal = dealSqlFor(vis, d),
    deal2 = dealSqlFor(vis, d2);
  // гость — только через сделки своих воронок: ветки «ответственный — я» у него нет (как в taskSqlFor)
  const parts = [
    ...(vis.guest === false ? [`${a}.owner_id=@me`] : []),
    kind === 'contact'
      ? `EXISTS(SELECT 1 FROM deals ${d} INDEXED BY idx_deals_contact_live WHERE ${d}.contact_id=${a}.id AND ${d}.deleted_at IS NULL AND ${deal.sql})`
      : `EXISTS(SELECT 1 FROM deals ${d} INDEXED BY idx_deals_company_live WHERE ${d}.company_id=${a}.id AND ${d}.deleted_at IS NULL AND ${deal.sql})`,
  ];
  if (kind === 'contact')
    parts.push(
      // сначала связи этого контакта, потом их сделки по номеру: иначе SQLite шёл от сделок по индексу владельца и на
      // каждую строку перебирал все мои сделки (поиск по телефону у «свои без Базы» — 30 с на 200 000 сделок)
      `EXISTS(SELECT 1 FROM deal_contacts ${dc} INDEXED BY idx_deal_contacts_contact CROSS JOIN deals ${d2} ON ${d2}.id=${dc}.deal_id WHERE ${dc}.contact_id=${a}.id AND ${d2}.deleted_at IS NULL AND ${deal2.sql})`,
    );
  return { sql: `(${parts.join(' OR ')})`, params: { ...deal.params, me: vis.me } };
}
export const entityScopeSql = (req, kind, alias) => entitySqlFor(visibilityOf(req), kind, alias);

// номера видимых контактов (компаний) — для списков: место вызова пишет `${alias}.id IN (${sql})`. null — с «Базой»
// (видны все, условие не нужно). То же множество, что entitySqlFor, но от свойств к записям: свои — по
// idx_contacts_owner_live / idx_companies_owner_live, связанные — от видимых сделок (их индексы владельца и этапов).
// При видимости «все сделки» без «Базы» связанные собираются из всех живых сделок — такой список дорогой
const EMPTY_IDS = () => ({ sql: 'SELECT NULL WHERE 0', params: {} });
export function entityIdsSqlFor(vis, kind) {
  const table = entityTable(kind);
  if (!visValid(vis)) return EMPTY_IDS();
  if (vis.base === true) return null;
  const deal = dealSqlFor(vis, 'vis_d'),
    deal2 = dealSqlFor(vis, 'vis_d2');
  const parts = [
    ...(vis.guest === false ? [`SELECT vis_e.id FROM ${table} vis_e WHERE vis_e.owner_id=@me`] : []),
    kind === 'contact'
      ? `SELECT vis_d.contact_id FROM deals vis_d WHERE vis_d.contact_id IS NOT NULL AND vis_d.deleted_at IS NULL AND ${deal.sql}`
      : `SELECT vis_d.company_id FROM deals vis_d WHERE vis_d.company_id IS NOT NULL AND vis_d.deleted_at IS NULL AND ${deal.sql}`,
  ];
  // сначала видимые сделки, потом их контакты по первичному ключу deal_contacts (deal_id, contact_id)
  if (kind === 'contact')
    parts.push(
      `SELECT vis_dc.contact_id FROM deals vis_d2 CROSS JOIN deal_contacts vis_dc ON vis_dc.deal_id=vis_d2.id WHERE vis_d2.deleted_at IS NULL AND ${deal2.sql}`,
    );
  return { sql: parts.join(' UNION '), params: { ...deal.params, me: vis.me } };
}
export const entityIdsSql = (req, kind) => entityIdsSqlFor(visibilityOf(req), kind);

// условие для списков контактов и компаний (таблица под псевдонимом alias). При видимости «все сделки и воронки»
// без «Базы» набор номеров собирается из всех сделок базы (на 200 000 сделок — 200 мс на открытие списка), поэтому
// там условие считается на строку (entitySqlFor, по индексам сделок записи); при остальных охватах — по набору
// номеров (entityIdsSqlFor): он мал, а строка за строкой пришлось бы пройти по всей таблице
export function entityListSqlFor(vis, kind, alias) {
  entityTable(kind);
  checkAlias(alias, kind === 'contact' ? 'контактов' : 'компаний');
  if (!visValid(vis)) return NOTHING();
  if (vis.base === true) return { sql: '1', params: {} };
  if (vis.deals === 'all' && vis.pipes === null) return entitySqlFor(vis, kind, alias);
  const ids = entityIdsSqlFor(vis, kind);
  return { sql: `${alias}.id IN (${ids.sql})`, params: ids.params };
}
export const entityListSql = (req, kind, alias) => entityListSqlFor(visibilityOf(req), kind, alias);

// номера видимых живых контактов (компаний) по возрастанию — для выгрузки пачками: набор считается один раз на всю
// выгрузку, а не заново в каждой пачке (у «отдел без Базы» на 200 000 сделок — 43 000 номеров за 50 мс). null — там,
// где entityListSqlFor проверяет строку или видно всё (с «Базой», «все сделки и воронки»): место вызова берёт entityListSql
export function visibleEntityIds(req, kind) {
  const table = entityTable(kind);
  const vis = visibilityOf(req);
  if (!visValid(vis) || vis.base === true || (vis.deals === 'all' && vis.pipes === null)) return null;
  const ids = entityIdsSqlFor(vis, kind);
  return policyDb()
    .prepare(`SELECT e.id FROM ${table} e WHERE e.deleted_at IS NULL AND e.id IN (${ids.sql}) ORDER BY e.id`)
    .pluck()
    .all(ids.params);
}

// какие из номеров ids живых контактов (компаний) видны — набор номеров, одним запросом по первичному ключу (номера —
// параметром json_each). Для связей в готовых карточках: номер невидимой записи рядом с видимой отдаётся пустым
export function seenEntityIds(req, kind, ids) {
  const table = entityTable(kind);
  const wanted = [...new Set(ids.map(Number).filter(validId))];
  const vis = visibilityOf(req);
  if (!wanted.length || !vis) return new Set();
  const { sql, params } = entitySqlFor(vis, kind, 'e');
  return new Set(
    policyDb()
      .prepare(
        `SELECT e.id FROM ${table} e WHERE e.id IN (SELECT value FROM json_each(@seenIds)) AND e.deleted_at IS NULL AND ${sql}`,
      )
      .pluck()
      .all({ ...params, seenIds: JSON.stringify(wanted) }),
  );
}

// условие SQL «какие заявки „Входящих“ видны»: воронка заявки — в назначенных (если воронки назначенные);
// ждущие разбора видны всем, разобранные — при «все» всем, при «отдел» — разобранные сотрудником отдела, при «свои» — мной
export function leadSqlFor(vis, alias = 'l') {
  checkAlias(alias, 'заявок');
  if (!visValid(vis)) return NOTHING();
  const parts = [];
  const params = {};
  if (vis.pipes !== null) {
    parts.push(`${alias}.pipeline_id IN (SELECT value FROM json_each(@scopePipes))`);
    params.scopePipes = vis.pipes;
  }
  const owner = ownerSql(vis, `${alias}.resolved_by`);
  if (owner) {
    parts.push(`(${alias}.status='pending' OR ${owner.sql})`);
    Object.assign(params, owner.params);
  }
  if (!parts.length) return { sql: '1', params };
  return { sql: parts.length === 1 ? parts[0] : `(${parts.join(' AND ')})`, params };
}
export const leadScopeSql = (req, alias = 'l') => leadSqlFor(visibilityOf(req), alias);

const validId = id => Number.isSafeInteger(id) && id > 0;

// одна задача (task — строка с номером). Удаление задачи не проверяется: места вызова сами берут живую или из корзины
function seeTaskId(req, id, withDeleted) {
  if (!validId(id)) return false;
  const vis = visibilityOf(req);
  if (!vis) return false;
  const { sql, params } = taskSqlFor(vis, 't');
  const live = withDeleted ? '' : ' AND t.deleted_at IS NULL';
  return !!policyDb()
    .prepare(`SELECT 1 FROM tasks t WHERE t.id=@id${live} AND ${sql}`)
    .get({ ...params, id });
}
export const seeTask = (req, task) => !!task && seeTaskId(req, task.id, true);

// задачи по номерам (отмена действия): каждая из тех, что ещё есть, видна, и видны её сделка, контакт и компания —
// живые или из корзины. Номеров, которых уже нет, проверка не касается. Одним запросом: массовая постановка ставит
// до 10 000 задач, по задаче за раз отмена шла бы в разы дольше
export function seeTasks(req, ids) {
  if (!Array.isArray(ids) || !ids.every(validId)) return false;
  if (!ids.length) return true;
  const vis = visibilityOf(req);
  if (!vis) return false;
  const task = taskSqlFor(vis, 'ut'),
    deal = dealSqlFor(vis, 'ut_dl'),
    contact = entitySqlFor(vis, 'contact', 'ut_c'),
    company = entitySqlFor(vis, 'company', 'ut_co');
  const seen = `${task.sql}
    AND (ut.deal_id IS NULL OR EXISTS(SELECT 1 FROM deals ut_dl WHERE ut_dl.id=ut.deal_id AND ${deal.sql}))
    AND (ut.contact_id IS NULL OR EXISTS(SELECT 1 FROM contacts ut_c WHERE ut_c.id=ut.contact_id AND ${contact.sql}))
    AND (ut.company_id IS NULL OR EXISTS(SELECT 1 FROM companies ut_co WHERE ut_co.id=ut.company_id AND ${company.sql}))`;
  return !policyDb()
    .prepare(`SELECT 1 FROM tasks ut WHERE ut.id IN (SELECT value FROM json_each(@ids)) AND NOT (${seen}) LIMIT 1`)
    .get({ ...task.params, ...deal.params, ...contact.params, ...company.params, ids: JSON.stringify(ids) });
}

// контакт или компания: живая (withDeleted — и из корзины, для отмены удаления) и в пределах видимости
export function seeEntity(req, type, id, { withDeleted = false } = {}) {
  const table = entityTable(type);
  if (!validId(id)) return false;
  const vis = visibilityOf(req);
  if (!vis) return false;
  const { sql, params } = entitySqlFor(vis, type, 'e');
  const live = withDeleted ? '' : ' AND e.deleted_at IS NULL';
  return !!policyDb()
    .prepare(`SELECT 1 FROM ${table} e WHERE e.id=@id${live} AND ${sql}`)
    .get({ ...params, id });
}

// заявка «Входящих» (lead — строка с номером) — то же условие, что у списка заявок
export function seeLead(req, lead) {
  if (!lead || !validId(lead.id)) return false;
  const vis = visibilityOf(req);
  if (!vis) return false;
  const { sql, params } = leadSqlFor(vis, 'l');
  return !!prepared(`SELECT 1 FROM inbox_leads l WHERE l.id=@id AND ${sql}`).get({ ...params, id: lead.id });
}

// одна запись любого вида: невидимая и несуществующая — одинаково false; withDeleted — и из корзины
export function seeRecord(req, type, id, { withDeleted = false } = {}) {
  if (type === 'deal') return seeDeal(req, id, { withDeleted });
  if (type === 'task') return seeTaskId(req, id, withDeleted);
  return seeEntity(req, type, id, { withDeleted });
}

// запись звонка и вложения сервиса у строки ленты (deal_communications: deal_id, inbox_lead_id).
// Видна сделка или заявка «Входящих» (заявка — с разделом «Входящие», как её список),
// сама переписка (see.notes: без него строки в ленте нет) и контактные данные (see.contact_details: в записи и
// вложениях сервиса — голос и документы собеседника, как телефон); вложение (what 'file') — ещё и see.files.
// Иначе — как несуществующая запись (404)
export function seeCommunicationMedia(req, row, what) {
  if (!row || !can(req, 'see.contact_details') || !can(req, 'see.notes')) return false;
  if (what === 'file' && !can(req, 'see.files')) return false;
  if (row.deal_id) return seeDeal(req, row.deal_id);
  if (row.inbox_lead_id) return can(req, 'section.inbox') && seeLead(req, { id: row.inbox_lead_id });
  return false;
}

// строки переписки в списке (list_communications по контакту и за период):
// видна сама переписка (see.notes) и живая сделка строки или заявка «Входящих» (с разделом «Входящие», как её список) —
// то же, что у записи звонка и события (seeCommunicationMedia, commsEventFor). Сделка и заявка — подзапросы по первичному
// ключу: список идёт по индексу контакта или времени. Псевдонимы ${alias}_d и ${alias}_l внутри условия
export function commsSqlFor(vis, inbox, alias = 'c') {
  checkAlias(alias, 'переписки');
  if (!visValid(vis) || vis.see?.notes !== true) return NOTHING();
  const d = `${alias}_d`,
    l = `${alias}_l`;
  const deal = dealSqlFor(vis, d);
  const parts = [
    `(${alias}.deal_id IS NOT NULL AND EXISTS(SELECT 1 FROM deals ${d} WHERE ${d}.id=${alias}.deal_id AND ${d}.deleted_at IS NULL AND ${deal.sql}))`,
  ];
  const params = { ...deal.params };
  if (inbox === true) {
    const lead = leadSqlFor(vis, l);
    parts.push(
      `(${alias}.inbox_lead_id IS NOT NULL AND EXISTS(SELECT 1 FROM inbox_leads ${l} WHERE ${l}.id=${alias}.inbox_lead_id AND ${lead.sql}))`,
    );
    Object.assign(params, lead.params);
  }
  return { sql: `(${parts.join(' OR ')})`, params };
}
export const commsScopeSql = (req, alias = 'c') => commsSqlFor(visibilityOf(req), can(req, 'section.inbox'), alias);
// переписку (звонки, сообщения, письма) видит роль с see.notes: без него строк нет, запрос не нужен
export const seeCommunications = req => can(req, 'see.notes');
// переписка одной заявки «Входящих» по номеру: раздел «Входящие» и сама заявка видна (как GET /api/inbox/:id/communications)
export const seeInboxComms = (req, id) => can(req, 'section.inbox') && seeLead(req, { id });

// событие переписки ждущему запросу (server/comms/live.js): видна сама
// переписка (see.notes) и сделка события или заявка «Входящих» (с разделом «Входящие», как её список). Ответ — событие
// для этого сотрудника или null. Событие переноса заявки в сделку (moved) несёт обе; достаточно видеть одну, номер
// другой, невидимой, в ответе пустой
export function seeChatRoom(req, id) {
  if (!validId(id) || !can(req, 'section.inbox') || !seeCommunications(req)) return false;
  const pipeline = prepared('SELECT pipeline_id FROM chat_rooms WHERE id=?').get(id)?.pipeline_id;
  return !!pipeline && seePipeline(req, pipeline);
}
export function commsEventFor(req, event) {
  if (!event || !can(req, 'see.notes')) return null;
  const deal = !!event.deal_id && seeDeal(req, event.deal_id);
  const lead = !!event.inbox_lead_id && can(req, 'section.inbox') && seeLead(req, { id: event.inbox_lead_id });
  if (!deal && !lead && !seeChatRoom(req, event.chat_id)) return null;
  return { ...event, deal_id: deal ? event.deal_id : null, inbox_lead_id: lead ? event.inbox_lead_id : null };
}

// события подключения звонков и переписки (/api/v1/calls, /api/v1/messages и файлы письма) пишет только общий ключ
// интеграции: личный ключ сотрудника проходит вход, но подключения у него нет — 403 (условие
// стоит в SQL server/comms/api.js)
export const keyFeedsComms = key => key != null && key.user_id == null;
// «Позвонить» и «Написать»: номер или собеседника руками задаёт только
// тот, кто видит контактные данные. Без see.contact_details получатель — контакт сделки или собеседник сообщения, на
// которое отвечают: иначе ответами 400 и 201 перебором узнавался бы скрытый номер контакта
export const mayAddressPeer = req => can(req, 'see.contact_details');
// звонок и сообщение клиенту от имени сотрудника — только из браузера: личный ключ
// и ключ MCP с deals.edit клиенту не звонят и не пишут, утёкший ключ не рассылает сообщения от имени компании
export const COMMS_BROWSER_ONLY = 'Звонить и писать клиенту можно только из браузера';
export const mayContactClient = req => !keyRequest(req);
// кнопки «Позвонить» и «Написать» в /api/me: тому, кто может ими воспользоваться, — право deals.edit
// и вход из браузера, как у самих действий (server/comms/actions.js)
export const mayStartComms = req => can(req, 'deals.edit') && mayContactClient(req);
// сообщение и письмо клиенту («Написать», «Повторить») пишет тот, кто видит переписку (see.notes), как окно чата
// в браузере (canOpenChat, src/access.js): иначе сообщение уходило бы, а ответ 201 был пустым — строку роль не видит
// (финальная проверка, M8). «Позвонить» в ленту ничего не пишет и see.notes не требует
export const maySendMessage = req => can(req, 'see.notes');
// «прочитано» в окне чата: переписку отмечает тот, кто её видит (see.notes) в видимой сделке (слой
// видимости /api/deals/:id); счётчик новых общий на сделку — отметка гасит его у всех. Гостю запись закрыта объявлением
export const mayMarkCommsSeen = req => can(req, 'see.notes');
// файлы сделки к сообщению клиенту: загружать файлы и видеть их (файл уходит наружу, отправитель должен его видеть)
export const mayAttachDealFiles = req => can(req, 'files.upload') && can(req, 'see.files');
// ящик, с которого сотрудник отправляет письмо: общий ящик подключения — любой, кто может писать
// (mayStartComms), личный ящик — только его хозяин. Ящик личный, а хозяина нет (сотрудника удалили) — никто
export const mayUseMailbox = (userId, link) =>
  !!link && (!link.mail_personal || (link.mail_owner_id != null && link.mail_owner_id === userId));

// Писать с аккаунта (алиас l) может любой сотрудник с правом отправки, пока список пуст.
// Чтение переписки определяется видимостью сделки. Оба поиска идут по первичному ключу.
export const MAY_USE_MESSENGER_SQL = `(NOT EXISTS (SELECT 1 FROM messenger_senders WHERE integration_id=l.id)
  OR EXISTS (SELECT 1 FROM messenger_senders WHERE integration_id=l.id AND user_id=@user))`;

// --- кого можно назначить ---

// гость ответственным не бывает нигде: ни сделки, ни задачи, ни контакта и компании.
// Условие на строку users под псевдонимом u: роль не гостевая (без роли — не гость)
export const NOT_GUEST_SQL = "NOT EXISTS(SELECT 1 FROM roles ng_r WHERE ng_r.id=u.role_id AND ng_r.kind='guest')";

// включённый сотрудник, которого можно поставить ответственным: не отключён, срок доступа не вышел, не гость
const ENABLED_USER = `SELECT u.group_id FROM users u WHERE u.id=? AND u.disabled_at IS NULL AND (u.access_until IS NULL OR u.access_until>?) AND ${NOT_GUEST_SQL}`;
const enabledUser = id => (validId(id) ? policyDb().prepare(ENABLED_USER).get(id, nowSec()) : undefined);

// ответственный сделки или задачи: включённый сотрудник (не гость) и в пределах охвата — все: любой, отдел: из моего отдела
// (отключённого в отделе видно, назначить нельзя), свои: я
export function mayAssignOwner(req, ownerId) {
  const access = accessOf(req);
  if (!access || !validId(ownerId)) return false;
  const deals = dealsOf(access);
  if (deals === 'own' && ownerId !== access.userId) return false;
  const user = enabledUser(ownerId);
  if (!user) return false;
  return deals !== 'group' || sameGroup(user.group_id, access.groupId);
}
export const ownerDeniedText = req => {
  const access = accessOf(req);
  return access && dealsOf(access) !== 'own'
    ? 'Можно назначать только сотрудникам своего отдела'
    : 'Можно назначать только себе';
};

// снять ответственного со сделки (оставить без ответственного): только при охвате «все», иначе сделка выйдет из видимости
export const mayClearOwner = req => {
  const access = accessOf(req);
  return !!access && dealsOf(access) === 'all';
};

// исполнитель задачи, поставленной массовым действием: при охвате «все» любой (включённость проверяет вызывающий),
// иначе я сам или тот, кого можно назначить ответственным
export function mayAssignTask(req, userId) {
  const access = accessOf(req);
  if (!access) return false;
  if (dealsOf(access) === 'all') return true;
  return userId === access.userId || mayAssignOwner(req, userId);
}
export const taskDeniedText = req => {
  const access = accessOf(req);
  return access && dealsOf(access) === 'own' ? 'Можно назначать задачи только себе' : ownerDeniedText(req);
};

// ответственный контакта и компании: с «Базой» — любой включённый (не гость), без неё — только я (иначе запись уйдёт
// из видимости; гостю запись закрыта раньше, по праву)
export function mayOwnEntity(req, ownerId) {
  const access = accessOf(req);
  if (!access || !validId(ownerId)) return false;
  if (!can(req, 'section.base')) return ownerId === access.userId;
  return !!enabledUser(ownerId);
}

// ответственный контакта или компании при записи: тот, кто уже стоит в записи (keep), остаётся; снять (null) — только
// с «Базой», иначе запись выйдет из видимости; назначить — mayOwnEntity
export function mayPlaceEntityOwner(req, ownerId, keep = undefined) {
  if (ownerId === keep) return true;
  if (ownerId === null) return can(req, 'section.base');
  return mayOwnEntity(req, ownerId);
}
export const entityOwnerDeniedText = () => 'Можно назначать только себе';

// сотрудник в списках и отчётах: все — любой, отдел — из моего отдела (включая отключённых), свои — я
export function mayViewPerson(req, userId) {
  const access = accessOf(req);
  if (!access || !validId(userId)) return false;
  const deals = dealsOf(access);
  if (deals === 'all') return true;
  if (deals === 'own') return userId === access.userId;
  const row = policyDb().prepare('SELECT group_id FROM users WHERE id=?').get(userId);
  return !!row && sameGroup(row.group_id, access.groupId);
}

// срок и исполнителя задачи меняют только администратор и сам исполнитель (решение владельца):
// руководителю отдела перенос задач коллег не открыт
export function mayRescheduleTask(req, task) {
  const me = accessOf(req)?.userId;
  return isOwner(req) || (validId(me) && task?.owner_id === me);
}

// --- отчёты и журнал ---

// вкладки отчёта: вкладка — своё право; без вкладки ответ целиком, нужны все три права
const TAB_RIGHT = { ceo: 'reports.ceo', rop: 'reports.rop', control: 'reports.control' };
export function reportTabAllowed(req, tab) {
  if (tab == null) return Object.values(TAB_RIGHT).every(code => can(req, code));
  return Object.hasOwn(TAB_RIGHT, tab) && can(req, TAB_RIGHT[tab]);
}
// цифра за карточкой: ctl.* — «Контроль менеджера», остальные — «Директору» или «Руководителю продаж»
export const mayDrill = (req, key) =>
  drillTab(key) === 'control' ? can(req, 'reports.control') : can(req, 'reports.ceo') || can(req, 'reports.rop');
// страница длинного списка: «Контроль» — reports.control, брошенные и сделки причины отказа — reports.rop
export const mayReadReportList = (req, list) => Object.hasOwn(LIST_TABS, list) && can(req, TAB_RIGHT[LIST_TABS[list]]);

// история сделок и связанные с ней блоки отчётов («Мой день»: изменения за сутки, сделки без задач) — только с правом
// see.notes. Условие SQL '1' / '0' по готовой видимости: его зовёт и поток отчёта
export const historySqlFor = vis => ({ sql: visValid(vis) && vis.see?.notes === true ? '1' : '0', params: {} });

// люди в пределах видимости: null — любой (охват «все»), иначе номера (свои — я, отдел — сотрудники отдела)
const peopleOf = vis => (vis.deals === 'all' ? null : vis.deals === 'own' ? [vis.me] : JSON.parse(vis.team));

// запрошенные люди ∩ видимые; пусто — все видимые
const narrowPeople = (asked, people) => {
  if (!people) return asked;
  const picked = asked.filter(id => people.includes(id));
  return picked.length ? picked : people;
};

// границы отчёта: воронки и ответственные — пересечение запрошенного с видимым. null — хоть одна воронка
// не видна или не существует (маршрут отвечает 400 «Выберите воронку», как на несуществующую). Люди: все — как
// запрошено, отдел — запрошенные ∩ отдел (пусто — весь отдел), свои — я. people — кого вообще можно показать
// (null — любого): «Сравнение» по нему отбрасывает строки без запроса
export function reportBounds(req, { pipelineIds, ownerIds }) {
  const vis = visibilityOf(req);
  if (!visValid(vis) || !Array.isArray(pipelineIds) || !pipelineIds.length) return null;
  if (!pipelineIds.every(id => validId(id) && seePipeline(req, id))) return null;
  const people = peopleOf(vis);
  // видимых людей нет — отчёта нет (пустой список отчёт понял бы как «все»)
  if (people && !people.length) return null;
  const asked = Array.isArray(ownerIds) ? ownerIds.filter(validId) : [];
  // отмечены все видимые воронки — в «Моём дне» видны и задачи без сделки (на контакте, компании)
  const { sql, params } = pipelineSqlFor(vis, 'p');
  const chosen = new Set(pipelineIds.map(Number));
  const allPipelines = policyDb()
    .prepare(`SELECT p.id FROM pipelines p WHERE ${sql}`)
    .all(params)
    .every(p => chosen.has(p.id));
  return { pipelineIds, ownerIds: narrowPeople(asked, people), people, allPipelines };
}

// «Журнал действий»: userIds — чьи действия видны (null — всех: свои — я, отдел — сотрудники отдела); where —
// условие над псевдонимом j объединения журнала (server/journal.js): строки сделок — о видимых сделках (при
// назначенных воронках — только их сделки), контактов и компаний — о видимых записях, ролей, сотрудников и приглашений
// гостей — только кадровикам (seeAccessJournal; приглашения при назначенных воронках — только в его воронки, как
// seeInvite: в строке приглашения названия воронок). Номера отдела, воронок — параметрами. pipelineNames —
// у кадровика на назначенных воронках: названия его видимых воронок (historyPipelineNames, списком — уходит в поток
// данными); чужие названия в строках сотрудников журнал закрывает, как история прав
const ACCESS_TYPES = "'role','user','invite'";
export function journalScope(req) {
  const vis = visibilityOf(req);
  const nothing = { userIds: [], where: '0', params: {} };
  if (!visValid(vis)) return nothing;
  const userIds = peopleOf(vis);
  if (userIds && !userIds.length) return nothing;
  const accessRows = seeAccessJournal(req);
  // видит всё — условие не нужно (без лишней проверки на каждой строке журнала)
  if (vis.deals === 'all' && vis.pipes === null && vis.base === true)
    return { userIds, where: accessRows ? '1' : `j.entity_type NOT IN (${ACCESS_TYPES})`, params: {} };
  const params = {};
  const deal = dealSqlFor(vis, 'jv_d');
  if (deal.sql === '0') return nothing;
  Object.assign(params, deal.params);
  const parts = [
    deal.sql === '1'
      ? "j.entity_type='deal'"
      : `(j.entity_type='deal' AND j.entity_id IN (SELECT jv_d.id FROM deals jv_d WHERE ${deal.sql}))`,
  ];
  for (const [kind, alias] of [
    ['contact', 'jv_c'],
    ['company', 'jv_co'],
  ]) {
    if (vis.base === true) parts.push(`j.entity_type='${kind}'`);
    else if (vis.deals === 'all' && vis.pipes === null) {
      // все сделки без «Базы»: набор номеров собрал бы связи всех сделок базы — проверка строки по индексам записи
      const one = entitySqlFor(vis, kind, alias);
      Object.assign(params, one.params);
      parts.push(
        `(j.entity_type='${kind}' AND EXISTS(SELECT 1 FROM ${entityTable(kind)} ${alias} WHERE ${alias}.id=j.entity_id AND ${one.sql}))`,
      );
    } else {
      const ids = entityIdsSqlFor(vis, kind);
      Object.assign(params, ids.params);
      parts.push(`(j.entity_type='${kind}' AND j.entity_id IN (${ids.sql}))`);
    }
  }
  const scope = { userIds, where: `(${parts.join(' OR ')})`, params };
  if (!accessRows) return scope;
  const accessParts = ["j.entity_type IN ('role','user')"];
  if (vis.pipes === null) accessParts.push("j.entity_type='invite'");
  else {
    // приглашение, у которого нет воронки вне моих; удалённое вместе с ролью — не показывается (закрыто по умолчанию)
    accessParts.push(`(j.entity_type='invite' AND EXISTS(SELECT 1 FROM invites ji WHERE ji.id=j.entity_id AND NOT EXISTS(
      SELECT 1 FROM json_each(ji.pipeline_ids_json) jp WHERE jp.value NOT IN (SELECT value FROM json_each(@scopePipes)))))`);
    params.scopePipes = vis.pipes;
  }
  scope.where = `(${[...parts, ...accessParts].join(' OR ')})`;
  const names = vis.pipes === null ? null : historyPipelineNames(req);
  if (names) scope.pipelineNames = [...names];
  return scope;
}

// служебный доступ «Интеграция» с полной видимостью: дверь API для отчётов (/api/v4) читает всё, как раньше.
// Ключи сотрудников и их видимость — задача про ключи
export const INTEGRATION_ACCESS = accessFor({ id: 0, role_id: null, kind: 'owner', group_id: null });
// видимость этого доступа — вся (для расчётов API v4 и тестов: функции отчётов без видимости ничего не показывают)
export const INTEGRATION_VISIBILITY = visibilityOf({ access: INTEGRATION_ACCESS });

// --- допуск загрузки таблиц через агента ---

const GRANT_OWNERS_LIMIT = 500;
const ENABLED_USERS = `SELECT u.id,u.email,u.group_id FROM users u WHERE u.disabled_at IS NULL AND (u.access_until IS NULL OR u.access_until>?) AND ${NOT_GUEST_SQL} ORDER BY u.id LIMIT ${GRANT_OWNERS_LIMIT + 1}`;

// «допуск»: всё, что поток загрузки должен знать о правах сотрудника, простыми данными (уходит в поток через
// postMessage, structuredClone). Поток права не считает: он только применяет допуск. null — загрузка запрещена
// (нет deals.import, гость, нет доступа): маршрут отвечает 403. Решения берутся из функций этого файла:
//  - права действий: dealsImport, contactsImport, dealsEdit, contactsEdit, contactsCreate, pipelinesAdmin,
//    contactDetails (телефоны, почты и поля-мессенджеры: без see.contact_details загрузка их не трогает, иначе
//    «тот же человек» по телефону и счётчик «уже было» выдали бы скрытое);
//  - vis — видимость (visibilityOf): сделки, контакты, компании и воронки ищутся только среди видимых;
//    pipelineIds — видимые воронки, null — все;
//  - assignableOwners — кого можно назначить ответственным сделки (mayAssignOwner), entityOwners — ответственным
//    контакта и компании (mayOwnEntity); не больше 500 человек, лишние в списке не появляются;
//  - apiOnlyFields — «Только из API», личный ключ их не пишет; hiddenFields — поля контакта и компании, скрытые от роли:
//    загрузка отвечает о них как о несуществующих.
export function importGrant(req) {
  const access = accessOf(req);
  const vis = visibilityOf(req);
  if (!access || !vis || access.kind === 'guest' || !can(req, 'deals.import')) return null;
  const now = nowSec();
  const users = policyDb().prepare(ENABLED_USERS).all(now);
  const deals = vis.deals;
  const assignable = users.filter(
    user => deals === 'all' || (deals === 'own' ? user.id === access.userId : sameGroup(user.group_id, access.groupId)),
  );
  const entityOwners = can(req, 'section.base') ? users : users.filter(user => user.id === access.userId);
  const trim = list =>
    list.slice(0, GRANT_OWNERS_LIMIT).map(user => ({ id: user.id, email: String(user.email).toLowerCase() }));
  const fields = policyDb().prepare('SELECT id,entity_type,api_only FROM custom_fields').all();
  const hidden = Array.isArray(vis.hiddenFields) ? new Set(vis.hiddenFields) : null;
  // поля «Только из API»: личный ключ их не пишет; скрытые от роли поля контакта и компании (мессенджеры; список
  // неизвестен — скрыты все): для загрузки их нет, она отвечает о них как о несуществующих
  const apiOnly = fields.filter(f => keyRequest(req) && f.api_only === 1).map(f => f.id);
  const hiddenIds = fields
    .filter(f => f.entity_type !== 'deal' && (hidden === null || hidden.has(f.id)))
    .map(f => f.id);
  const pipes = vis.pipes === null ? null : JSON.parse(vis.pipes);
  return deepFreezeGrant({
    userId: access.userId,
    via: keyRequest(req) ? req.via : null,
    dealsImport: true,
    contactsImport: can(req, 'contacts.import'),
    dealsEdit: can(req, 'deals.edit'),
    contactsEdit: can(req, 'contacts.edit'),
    contactsCreate: can(req, 'contacts.create'),
    pipelinesAdmin: can(req, 'settings.pipelines'),
    contactDetails: can(req, 'see.contact_details'),
    vis: structuredClone(vis),
    pipelineIds: pipes,
    assignableOwners: trim(assignable),
    entityOwners: trim(entityOwners).map(user => user.id),
    apiOnlyFields: apiOnly,
    hiddenFields: hiddenIds,
  });
}
function deepFreezeGrant(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreezeGrant(inner);
  }
  return value;
}

// --- копирование сделок и воронок (server/deal-copy.js) ---

// «Копировать» в меню воронки — только администратор (владелец CRM), из браузера и по его ключу (агент); права
// settings.pipelines и deals.create объявлены у маршрута
export const mayCopyPipeline = req => isOwner(req);
export const COPY_PIPELINE_DENIED = 'Копировать воронку может только администратор';
// кто из ответственных копии воронки не увидит своих сделок в ней: роль с «только назначенными воронками» (гость —
// всегда), которой копию не назначат: галочка «открыть тем же сотрудникам» снята или исходная ему не назначена.
// Администратор и «все воронки» видят любую. Отключённых не считаем: их сделки получает копирующий (copyGrant)
export function copyHiddenOwners(ownerIds, sourcePipelineId, assign) {
  return policyDb()
    .prepare(
      `SELECT u.id,u.name FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id IN (SELECT value FROM json_each(@ids)) AND u.disabled_at IS NULL AND r.kind<>'owner' AND (r.kind='guest' OR r.pipeline_scope<>'all') AND NOT (@assign AND EXISTS (SELECT 1 FROM user_pipelines up WHERE up.user_id=u.id AND up.pipeline_id=@src)) ORDER BY u.name COLLATE NOCASE`,
    )
    .all({
      ids: JSON.stringify(ownerIds.filter(id => id != null).map(Number)),
      assign: assign ? 1 : 0,
      src: sourcePipelineId,
    });
}
// массовое «Копировать в»: кто создаёт сделки и видит этап назначения (исходные сделки маршрут берёт только видимые)
export const mayCopyDealsTo = (req, stageId) => can(req, 'deals.create') && seeStage(req, stageId);

// допуск копирования — данными для потока записи (server/copy-worker.js), как importGrant:
//  - actor, via — автор копий и источник действия (ключ: «через MCP» или «через API»);
//  - ownerId — один ответственный на все копии (его маршрут проверил mayAssignOwner); иначе owners — «как в исходной»:
//    { "номер исходного": ответственный копии } по всем ответственным исходных (sourceOwners). Исходного, которого
//    роль назначить не может (отключён, вне охвата), заменяет сам копирующий; «без ответственного» остаётся только
//    при охвате «все» (mayClearOwner), иначе тоже копирующий. fallbackOwner — на случай ответственного, сменившегося
//    между сбором карты и записью;
//  - fieldIds — свои поля сделки, которые роль может писать: «Только из API» по личному ключу не копируются
//    (mayWriteApiOnly), остальные копируются все;
//  - lossReason — причина отказа копии (только при копировании на этап «не реализовано»).
export function copyGrant(req, { ownerId = null, sourceOwners = [], lossReason = '' } = {}) {
  const access = accessOf(req);
  if (!access) return null;
  const me = access.userId;
  const owners = {};
  if (ownerId == null)
    for (const owner of new Set(sourceOwners))
      owners[String(owner ?? 'null')] =
        owner == null ? (mayClearOwner(req) ? null : me) : mayAssignOwner(req, owner) ? owner : me;
  const fields = policyDb().prepare("SELECT id,api_only FROM custom_fields WHERE entity_type='deal'").all();
  return deepFreezeGrant({
    actor: me,
    via: keyRequest(req) ? req.via : null,
    ownerId: ownerId ?? null,
    owners,
    fallbackOwner: me,
    fieldIds: fields.filter(field => mayWriteApiOnly(req, field)).map(field => field.id),
    lossReason,
  });
}
