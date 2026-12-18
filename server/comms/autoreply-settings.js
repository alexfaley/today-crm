// Правила общие для CRM. Как у шаблонов, изменять их можно только из браузера.
import { db, fail, int } from '../core.js';
import { need } from '../access/route-access.js';
import { paging, sendPage } from '../paging.js';
import { MAX_TEXT, enqueue, deliverSoon } from './actions.js';
import { configureAutoReplies, words } from './autoreply.js';

const settings = need('settings.integrations');
const fields = 'id,integration_id,kind,keywords_json,text,enabled,sort_order';
const missing = res => fail(res, 404, 'Правило не найдено');
const invalid = res => fail(res, 400, 'Проверьте аккаунт, условие, текст и порядок автоответа');
const view = ({ keywords_json, enabled, ...row }) => ({
  ...row,
  enabled: !!enabled,
  keywords: JSON.parse(keywords_json),
});

function rule(body) {
  const { integration_id = null, kind, keywords = [], enabled = true, sort_order = 0 } = body;
  const text = typeof body.text === 'string' && body.text.trim();
  if (
    !text ||
    text.length > MAX_TEXT ||
    typeof enabled !== 'boolean' ||
    !Number.isSafeInteger(sort_order) ||
    sort_order < 0
  )
    return null;
  if (
    integration_id !== null &&
    (!Number.isSafeInteger(integration_id) ||
      integration_id <= 0 ||
      !db.prepare("SELECT 1 FROM integration_links WHERE id=? AND kind='messaging'").get(integration_id))
  )
    return null;
  if (
    !['first', 'keywords'].includes(kind) ||
    !Array.isArray(keywords) ||
    keywords.length > 50 ||
    (kind === 'keywords' ? keywords.length === 0 : keywords.length !== 0) ||
    keywords.some(k => typeof k !== 'string' || k.length > 120 || !words(k))
  )
    return null;
  return {
    integration_id,
    kind,
    keywords_json: JSON.stringify(keywords.map(k => k.trim())),
    text,
    enabled: Number(enabled),
    sort_order,
  };
}

export default function registerAutoReplyRoutes(app) {
  configureAutoReplies(db, { enqueue, deliverSoon, maxText: MAX_TEXT });
  app.get('/api/settings/auto-replies', settings, (req, res) => {
    const page = paging(req.query, { max: 50 });
    const rows = db
      .prepare(`SELECT ${fields} FROM autoreply_rules ORDER BY sort_order,id LIMIT @limit OFFSET @offset`)
      .all(page);
    sendPage(res, rows.map(view), db.prepare('SELECT COUNT(*) FROM autoreply_rules').pluck().get(), page);
  });
  app.post('/api/settings/auto-replies', settings, (req, res) => {
    const row = rule(req.body ?? {});
    if (!row) return invalid(res);
    const { lastInsertRowid: id } = db
      .prepare(
        `INSERT INTO autoreply_rules(integration_id,kind,keywords_json,text,enabled,sort_order)
    VALUES (@integration_id,@kind,@keywords_json,@text,@enabled,@sort_order)`,
      )
      .run(row);
    res.status(201).json(view({ id, ...row }));
  });
  app.patch('/api/settings/auto-replies/:id', settings, (req, res) => {
    const id = int(req.params.id);
    const old = db.prepare(`SELECT ${fields} FROM autoreply_rules WHERE id=?`).get(id);
    if (!old) return missing(res);
    const row = rule({ ...view(old), ...req.body });
    if (!row) return invalid(res);
    db.prepare(
      `UPDATE autoreply_rules SET integration_id=@integration_id,kind=@kind,keywords_json=@keywords_json,
      text=@text,enabled=@enabled,sort_order=@sort_order WHERE id=@id`,
    ).run({ id, ...row });
    res.json(view({ id, ...row }));
  });
  app.delete('/api/settings/auto-replies/:id', settings, (req, res) => {
    if (!db.prepare('DELETE FROM autoreply_rules WHERE id=?').run(int(req.params.id)).changes) return missing(res);
    res.json({ ok: true });
  });
}
