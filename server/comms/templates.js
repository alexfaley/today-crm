// Шаблоны общие для всех подключений. Подстановки делает окно чата в черновике,
// поэтому клиенту здесь ничего не отправляется и сведения о сделке не нужны.
import { db, fail, int } from '../core.js';
import { need } from '../access/route-access.js';
import { COMMS_BROWSER_ONLY, mayContactClient } from '../access/policy.js';
import { paging, sendPage } from '../paging.js';
import { MAX_TEXT } from './actions.js';

const settings = need('settings.integrations');
const invalid = res => fail(res, 400, 'Проверьте название, текст и порядок шаблона');
const missing = res => fail(res, 404, 'Шаблон не найден');
function template(body) {
  const name = typeof body?.name === 'string' && body.name.trim();
  const text = typeof body?.text === 'string' && body.text.trim();
  const order = body?.sort_order === undefined ? 0 : body.sort_order;
  if (!name || name.length > 120 || !text || text.length > MAX_TEXT || !Number.isSafeInteger(order) || order < 0)
    return null;
  return { name, text, sort_order: order };
}
function list(req, res) {
  const page = paging(req.query, { max: 50 });
  const items = db
    .prepare(
      `SELECT id,name,text,sort_order FROM message_templates
    ORDER BY sort_order,id LIMIT @limit OFFSET @offset`,
    )
    .all(page);
  sendPage(res, items, db.prepare('SELECT COUNT(*) FROM message_templates').pluck().get(), page);
}

export default function registerTemplateRoutes(app) {
  // У сотрудника с правом настройки может не быть права переписки.
  app.get('/api/message-templates', need('deals.edit', 'see.notes'), (req, res) => {
    if (!mayContactClient(req)) return fail(res, 403, COMMS_BROWSER_ONLY);
    list(req, res);
  });
  app.get('/api/settings/message-templates', settings, list);
  app.post('/api/settings/message-templates', settings, (req, res) => {
    const row = template(req.body);
    if (!row) return invalid(res);
    const result = db
      .prepare('INSERT INTO message_templates(name,text,sort_order) VALUES (@name,@text,@sort_order)')
      .run(row);
    res.status(201).json({ id: Number(result.lastInsertRowid), ...row });
  });
  app.patch('/api/settings/message-templates/:id', settings, (req, res) => {
    const id = int(req.params.id);
    const old = db.prepare('SELECT name,text,sort_order FROM message_templates WHERE id=?').get(id);
    if (!old) return missing(res);
    const row = template({ ...old, ...req.body });
    if (!row) return invalid(res);
    db.prepare('UPDATE message_templates SET name=@name,text=@text,sort_order=@sort_order WHERE id=@id').run({
      id,
      ...row,
    });
    res.json({ id, ...row });
  });
  app.delete('/api/settings/message-templates/:id', settings, (req, res) => {
    if (!db.prepare('DELETE FROM message_templates WHERE id=?').run(int(req.params.id)).changes) return missing(res);
    res.json({ ok: true });
  });
}
