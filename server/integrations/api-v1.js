// today CRM: открытый API v1 — заявки во «Входящие», воронки и сделки. Доступ по ключу API с нужной областью.
// Личный ключ сотрудника — от имени владельца: правило keyRule у каждого маршрута (смена этапа —
// deals.edit, заявка — deals.create), видимость сделок, этапов и воронок; чужое — как несуществующее
import { sha256 } from './api-keys.js';
import { cleanText, fail, positiveId } from './http.js';
import { insertInboxLead, leadFields } from './inbox-lead.js';
import { dealScopeSql, keyRequest, pipelineScopeSql, seePipeline, seeStage } from '../access/policy.js';
import { presentAll } from '../access/present.js';
import { keyRule } from '../access/route-access.js';
import { registerCommsApi } from '../comms/api.js';

const DEAL_FIELDS = `SELECT d.id,d.name,d.stage_id,s.pipeline_id,s.kind stage_kind,d.owner_id,d.contact_id,d.company_id,d.price,d.source,d.tags,d.description,d.loss_reason,d.created_at,d.updated_at
  FROM deals d
  JOIN stages s ON s.id=d.stage_id
  WHERE d.deleted_at IS NULL`;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._~-]{1,128}$/;

export function registerApiV1(app, db, { requireKey, event, runStageAutomation }) {
  const READ = keyRule({ rights: [] });
  // воронки, видимые читателю (при назначенных — назначенные), и этапы только этих воронок: этапы чужих воронок
  // не читаются вовсе (тот же отбор pipelineScopeSql)
  app.get('/api/v1/pipelines', requireKey('deals:read'), READ, (req, res) => {
    const seen = pipelineScopeSql(req, 'p');
    const pipelines = db
      .prepare(`SELECT p.id,p.name,p.sort_order FROM pipelines p WHERE ${seen.sql} ORDER BY p.sort_order,p.id`)
      .all(seen.params);
    const stages = db
      .prepare(
        `SELECT s.id,s.pipeline_id,s.name,s.kind,s.sort_order FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE ${seen.sql} ORDER BY s.pipeline_id,s.sort_order,s.id`,
      )
      .all(seen.params);
    res.json({ items: pipelines.map(p => ({ ...p, stages: stages.filter(stage => stage.pipeline_id === p.id) })) });
  });

  // сделки по курсору: after — последний полученный id, limit — до 100
  app.get('/api/v1/deals', requireKey('deals:read'), READ, (req, res) => {
    const after = req.query.after == null ? 0 : Number(req.query.after),
      limit = req.query.limit == null ? 50 : Number(req.query.limit);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      return fail(res, 400, 'Проверьте пагинацию');
    const seen = dealScopeSql(req, 'd');
    const rows = db
      .prepare(`${DEAL_FIELDS} AND ${seen.sql} AND d.id>? ORDER BY d.id LIMIT ?`)
      .all(after, limit + 1, seen.params);
    const more = rows.length > limit;
    res.json({ items: presentAll(req, 'deal', rows.slice(0, limit)), next_after: more ? rows[limit - 1].id : null });
  });

  app.get('/api/v1/deals/:id', requireKey('deals:read'), READ, (req, res) => {
    const seen = dealScopeSql(req, 'd');
    const deal = db.prepare(`${DEAL_FIELDS} AND ${seen.sql} AND d.id=?`).get(positiveId(req.params.id), seen.params);
    if (!deal) return fail(res, 404, 'Сделка не найдена');
    res.json(presentAll(req, 'deal', [deal])[0]);
  });

  // этап сделки; закрытие «не реализовано» — только с причиной
  app.patch('/api/v1/deals/:id/stage', requireKey('deals:write'), keyRule({ rights: ['deals.edit'] }), (req, res) => {
    const id = positiveId(req.params.id);
    const seen = dealScopeSql(req, 'd');
    const deal = db
      .prepare(
        `SELECT d.id,d.stage_id,d.owner_id,s.pipeline_id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.id=? AND d.deleted_at IS NULL AND ${seen.sql}`,
      )
      .get(id, seen.params);
    if (!deal) return fail(res, 404, 'Сделка не найдена');
    const stage = db
      .prepare('SELECT id,pipeline_id,kind,name FROM stages WHERE id=?')
      .get(positiveId(req.body.stage_id));
    if (!stage || stage.pipeline_id !== deal.pipeline_id || !seeStage(req, stage.id))
      return fail(res, 400, 'Выберите этап этой воронки');
    if (deal.stage_id === stage.id) return res.json({ id, stage_id: stage.id, unchanged: true });
    const reason = cleanText(req.body.loss_reason, 120);
    const isLost = stage.kind === 'lost';
    if (isLost && !reason) return fail(res, 400, 'Укажите причину отказа');
    const moveDeal = db.transaction(() => {
      db.prepare('UPDATE deals SET stage_id=?,loss_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(
        stage.id,
        isLost ? reason : '',
        id,
      );
      // личный ключ: автор — владелец, строка с пометкой «через MCP»/«через API»; общий ключ — «Система», как прежде
      if (keyRequest(req)) {
        event(id, req.user.id, `Этап изменён: ${stage.name}`, req.via);
        runStageAutomation(id, stage.id, deal.owner_id, req.user.id);
      } else {
        event(id, null, `Этап изменён через API: ${stage.name}`);
        runStageAutomation(id, stage.id, deal.owner_id, null);
      }
    });
    moveDeal();
    return res.json({ id, stage_id: stage.id });
  });

  // заявка во «Входящие». Принимаем любую, как пришла: проверяется только воронка.
  // Idempotency-Key: тот же ключ с теми же данными — та же заявка (200), с другими данными — 409
  app.post('/api/v1/leads', requireKey('leads:write'), keyRule({ rights: ['deals.create'] }), (req, res) => {
    const lead = leadFields(req.body || {}, `API: ${req.apiKey.name}`);
    if (!db.prepare('SELECT id FROM pipelines WHERE id=?').get(lead.pipeline_id) || !seePipeline(req, lead.pipeline_id))
      return fail(res, 400, 'Проверьте данные заявки');
    const idempotency = req.get('idempotency-key');
    if (idempotency && !IDEMPOTENCY_KEY.test(idempotency)) return fail(res, 400, 'Неверный Idempotency-Key');
    const fingerprint = sha256(JSON.stringify(lead));
    const outcome = db.transaction(() => {
      if (idempotency) {
        const seen = db
          .prepare('SELECT lead_id,request_hash FROM api_idempotency WHERE api_key_id=? AND idempotency_key=?')
          .get(req.apiKey.id, idempotency);
        if (seen) return { id: seen.lead_id, repeated: true, conflict: seen.request_hash !== fingerprint };
      }
      const id = insertInboxLead(db, lead);
      if (idempotency)
        db.prepare(
          'INSERT INTO api_idempotency (api_key_id,idempotency_key,request_hash,lead_id) VALUES (?,?,?,?)',
        ).run(req.apiKey.id, idempotency, fingerprint, id);
      return { id, repeated: false, conflict: false };
    })();
    if (outcome.conflict) return fail(res, 409, 'Idempotency-Key уже использован с другими данными');
    res.status(outcome.repeated ? 200 : 201).json({ id: outcome.id, status: 'pending', repeated: outcome.repeated });
  });

  // звонки и сообщения от мостика подключения (ключ comms:write)
  registerCommsApi(app, db, { requireKey, event });
}
