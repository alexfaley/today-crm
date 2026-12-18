// Маршруты: личные ключи MCP и API сотрудника. Ключ показывается один раз при выпуске;
// в базе — sha256 и первые символы. Свои ключи видит и отзывает только сам сотрудник, действующих не больше 5.
// Значение ключа не попадает в журнал, список и ошибки.
import { db, fail, accessEvent } from '../core.js';
import { needAny, signedIn } from '../access/route-access.js';
import { BROWSER_ONLY, can, keyRequest } from '../access/policy.js';
import { keyPrefix, newKeyToken, sha256 } from '../integrations/api-keys.js';
import { cleanText, positiveId } from '../integrations/http.js';

const DENIED = 'Нет прав на это действие';
export const MAX_PERSONAL_KEYS = 5;
// вид ключа → право, нужное для выпуска, и подпись в журнале
const KINDS = {
  mcp: { right: 'api.mcp', label: 'MCP' },
  personal: { right: 'api.personal', label: 'API' },
};
const own = needAny('api.mcp', 'api.personal');

export default function registerMeKeysRoutes(app) {
  // запись журнала сотрудника о своём ключе: «Имя: ключ MCP «Ноутбук» выпущен» (как строки кадровика)
  const journal = (req, text) =>
    accessEvent('user', req.user.id, req.user.name, req.user.id, `${req.user.name}: ${text}`);

  app.get('/api/me/keys', own, (req, res) => {
    res.json(
      db
        .prepare(
          'SELECT id,kind,name,prefix,created_at,last_used_at,revoked_at FROM api_keys WHERE user_id=? ORDER BY id DESC',
        )
        .all(req.user.id),
    );
  });

  app.post('/api/me/keys', own, (req, res) => {
    if (keyRequest(req)) return fail(res, 403, BROWSER_ONLY);
    const kind = typeof req.body.kind === 'string' && Object.hasOwn(KINDS, req.body.kind) ? req.body.kind : null;
    const name = cleanText(req.body.name, 121);
    if (!kind || !name || name.length > 120) return fail(res, 400, 'Проверьте название ключа');
    if (!can(req, KINDS[kind].right)) return fail(res, 403, DENIED);
    const token = newKeyToken();
    const prefix = keyPrefix(token);
    const id = db.transaction(() => {
      const active = db
        .prepare('SELECT COUNT(*) FROM api_keys WHERE user_id=? AND revoked_at IS NULL')
        .pluck()
        .get(req.user.id);
      if (active >= MAX_PERSONAL_KEYS) return null;
      const { lastInsertRowid } = db
        .prepare("INSERT INTO api_keys (name,token_hash,prefix,scopes_json,user_id,kind) VALUES (?,?,?,'[]',?,?)")
        .run(name, sha256(token), prefix, req.user.id, kind);
      journal(req, `ключ ${KINDS[kind].label} «${name}» выпущен`);
      return Number(lastInsertRowid);
    })();
    if (id == null) return fail(res, 400, `Не больше ${MAX_PERSONAL_KEYS} действующих ключей`);
    res.status(201).json({ id, kind, name, prefix, token });
  });

  // свой ключ отзывается и без права api.*: роль могла его потерять, а утёкший ключ владелец обязан суметь убить
  app.delete('/api/me/keys/:id', signedIn, (req, res) => {
    const id = positiveId(req.params.id);
    const key = db
      .prepare('SELECT id,kind,name FROM api_keys WHERE id=? AND user_id=? AND revoked_at IS NULL')
      .get(id, req.user.id);
    if (!key) return fail(res, 404, 'Ключ не найден');
    db.transaction(() => {
      db.prepare('UPDATE api_keys SET revoked_at=CURRENT_TIMESTAMP WHERE id=?').run(key.id);
      journal(req, `ключ ${KINDS[key.kind]?.label ?? 'API'} «${key.name}» отозван`);
    })();
    res.json({ ok: true });
  });
}
