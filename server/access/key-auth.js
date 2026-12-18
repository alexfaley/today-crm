// today CRM: вход по личному ключу. Все решения о ключе — жив ли, чей, какого вида — здесь;
// права ключа — права роли его владельца (server/access/policy.js), ничего сверх.
// Заголовок «Authorization: Bearer …» решает вход — куки в таком запросе не читаются, а неверный ключ отвечает 401
// до любого маршрута. Ключ действует, пока не отозван, сотрудник включён и в сроке, а роль даёт право его вида.
// Отметка использования — не чаще раза в минуту на ключ.
import { USER_WITH_ROLE, ACTIVE_USER } from '../core.js';
import { isWriting } from '../write-state.js';
import { BEARER, keyFromRequest, manyAuthorization, sha256 } from '../integrations/api-keys.js';
import { accessFor } from './policy.js';

export { manyAuthorization };

// ответы о ключе — одни для ворот, входа и открытых маршрутов
export const KEY_DEAD = 'Ключ не действует';
export const SHARED_ONLY = 'Этот ключ — для /api/v1 и /api/v4';
export const OPEN_NO_KEY = 'Этот адрес открывается без ключа';
export const ONE_AUTH = 'Один заголовок Authorization';

// схема Bearer без учёта регистра; другие схемы (Basic от пароля Caddy) входом по ключу не считаются
const BEARER_SCHEME = /^bearer(?:\s|$)/i;

// значение ключа из заголовка; null — заголовка Bearer нет, '' — есть, но не той формы (ворота отвечают 401).
// Два заголовка Authorization — всегда '': Node читает первый, Caddy пропускает по любому,
// поэтому «Basic …» плюс «Bearer …» не должны значить ни вход по паролю, ни вход по ключу
export function bearerToken(req) {
  if (manyAuthorization(req)) return '';
  const header = req.get('authorization') || '';
  if (!BEARER_SCHEME.test(header)) return null;
  return BEARER.exec(header)?.[1] ?? '';
}

// строка api_keys запроса (любого вида, не отозванная) или null — один поиск по token_hash на запрос: её читают
// ворота Bearer (server/index.js), ворота /api/v1 и /api/v4 (server/integrations.js), apiKey и вход по ключу
const requestKeys = new WeakMap();
export function requestKey(db, req) {
  if (!requestKeys.has(req)) requestKeys.set(req, keyFromRequest(db, req));
  return requestKeys.get(req);
}

// запросы готовятся один раз на базу: модуль грузится раньше, чем core.js допишет свои строки SQL (взаимный импорт)
const statements = new WeakMap();
function prepared(db) {
  let s = statements.get(db);
  if (!s) {
    s = {
      user: db.prepare(
        `SELECT ${USER_WITH_ROLE},k.id key_id,k.kind key_kind FROM api_keys k JOIN users u ON u.id=k.user_id JOIN roles r ON r.id=u.role_id WHERE k.token_hash=@hash AND k.revoked_at IS NULL AND ${ACTIVE_USER}`,
      ),
      touch: db.prepare(
        "UPDATE api_keys SET last_used_at=CURRENT_TIMESTAMP WHERE id=? AND (last_used_at IS NULL OR last_used_at < datetime('now','-1 minute'))",
      ),
    };
    statements.set(db, s);
  }
  return s;
}

// сотрудник с ролью и ключом (key_id, key_kind) одним запросом по уникальному token_hash, как сессия; общий ключ,
// отозванный, отключённый сотрудник и вышедший срок не находятся
export const readKeyUser = (db, token) =>
  prepared(db).user.get({ hash: sha256(token), now: Math.floor(Date.now() / 1000) }) || null;

// вид ключа → право роли, без которого ключ спит (не отзывается: вернули право — работает снова)
export const KEY_RIGHT = Object.freeze({ mcp: 'api.mcp', personal: 'api.personal' });
export const keyAlive = (access, kind) => Object.hasOwn(KEY_RIGHT, kind) && access.rights.has(KEY_RIGHT[kind]);

// последнее использование: агент шлёт десятки запросов подряд — пишем не чаще раза в минуту
// пока поток загрузки держит базу (server/write-state.js), отметка пропускается: она не стоит ожидания блокировки
export const touchKey = (db, keyId) => (isWriting() ? undefined : prepared(db).touch.run(keyId));

// живой личный ключ запроса: { row, access } или null (нет Bearer, общий, спящий, отозванный, сотрудник выключен).
// Один поиск на запрос: его читают ворота Bearer (server/index.js) и вход по ключу (auth в server/core.js)
const liveKeys = new WeakMap();
export function liveKey(db, req) {
  if (!liveKeys.has(req)) {
    const token = bearerToken(req);
    const row = token ? readKeyUser(db, token) : null;
    const access = row && accessFor(row);
    liveKeys.set(req, row && keyAlive(access, row.key_kind) ? { row, access } : null);
  }
  return liveKeys.get(req);
}

// /api/mcp — только личный ключ вида mcp. Вход и право роли api.mcp решили
// apiKey и keyRule маршрута; здесь — вид ключа: ключ API — 403, общий ключ интеграции — 401 (до маршрута его не пускают
// ворота Bearer, проверка здесь — на случай, если ворота когда-нибудь расширят). null — пропустить
export const MCP_ONLY = 'Для MCP нужен ключ MCP: Настройки → Ключи';
export function mcpKeyRefusal(req) {
  if (req.via === 'mcp') return null;
  if (req.via === 'api') return { status: 403, error: MCP_ONLY };
  return { status: 401, error: SHARED_ONLY };
}

// почему ключ не пускает в обычный маршрут: общий — для /api/v1 и /api/v4, остальное — «не действует»
export const keyDeadText = (db, req) => (requestKey(db, req)?.user_id === null ? SHARED_ONLY : KEY_DEAD);

// ворота Bearer: null — пропустить, иначе текст 401. Без заголовка Bearer — пропустить.
// /api/v1 и /api/v4 принимают любой неотозванный ключ (общий — как раньше; права решают apiKey и keyRule), в остальные
// адреса /api (в том числе /api/mcp) проходит только живой личный ключ: общий, спящий и выдуманный отвечают 401 до
// маршрута; вид ключа для /api/mcp дальше проверяет mcpKeyRefusal (ключ API — 403)
const KEY_API = /^\/api\/v[14](?:\/|$)/;
export function keyGateRefusal(db, req) {
  const token = bearerToken(req);
  if (token == null) return null;
  if (!token || !requestKey(db, req)) return KEY_DEAD;
  if (KEY_API.test(req.path) || liveKey(db, req)) return null;
  return keyDeadText(db, req);
}

// чья корзина предела частоты у запроса с Bearer: личный ключ — сотрудник ('u:'), все его
// ключи делят одно ведро и один тяжёлый слот (браузер считается по своей сессии и этот слот не делит); общий ключ —
// свой ('k:'); выдуманный — адрес ('ip:'), поток неверных ключей упирается в предел адреса. null — без Bearer: решает
// сам предел (сессия или адрес)
export function rateClient(db, req) {
  if (bearerToken(req) == null) return null;
  const key = requestKey(db, req);
  if (!key) return 'ip:' + req.ip;
  return key.user_id != null ? 'u:' + key.user_id : 'k:' + key.id;
}
