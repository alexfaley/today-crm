// today CRM: ключи API. Ключ показывается один раз при создании; в базе — только его SHA-256 и первые символы
// для узнавания в списке. Права ключа — набор областей (scopes), отзыв — пометка revoked_at.
import { createHash, randomBytes } from 'node:crypto';

// comms:write — ключ подключения звонков и переписки (server/comms/api.js): только события мостика, другие маршруты
// ему закрыты
export const SCOPES = ['leads:write', 'deals:read', 'deals:write', 'crm:read', 'fields:write', 'comms:write'];
export const MAX_ACTIVE_KEYS = 50;
const PREFIX = 'tcrm_';
// ключи, выданные до переименования (ocrm_…), продолжают работать: один такой ключ держит MCP
export const BEARER = /^Bearer ((?:tcrm|ocrm)_[A-Za-z0-9_-]{43})$/;

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const newKeyToken = () => PREFIX + randomBytes(32).toString('base64url');
export const keyPrefix = token => token.slice(0, PREFIX.length + 8);

// больше одного заголовка Authorization (решение контроллера 20): Node берёт первый, прокси — любой; такой запрос
// ключом не считается, а ворота server/index.js отвечают на него 400 до всего
export const manyAuthorization = req => (req.headersDistinct?.authorization?.length ?? 0) > 1;

// ключ из заголовка Authorization или null; user_id и kind — чей ключ и какого вида (общий: user_id NULL)
export function keyFromRequest(db, req) {
  if (manyAuthorization(req)) return null;
  const match = BEARER.exec(req.get('authorization') || '');
  if (!match) return null;
  return (
    db
      .prepare('SELECT id,name,scopes_json,user_id,kind FROM api_keys WHERE token_hash=? AND revoked_at IS NULL')
      .get(sha256(match[1])) || null
  );
}
