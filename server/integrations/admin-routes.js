// today CRM: «Настройки → Интеграции» — ключи API и адреса вебхуков. Только администратор.
import { randomBytes } from 'node:crypto';
import { MAX_ACTIVE_KEYS, SCOPES, keyPrefix, newKeyToken, sha256 } from './api-keys.js';
import { isAllowedWebhookUrl, MAX_WEBHOOK_URL } from './webhook-url.js';
import { expiresAt, processWebhookQueue } from './webhook-queue.js';
import { setting } from '../env.js';
import { parseJsonList } from '../../src/json.js';
import { need } from '../access/route-access.js';
import { cleanText, fail, positiveId } from './http.js';
import { DAILY_JOIN, dailyBalance } from '../comms/limits.js';
import { LINK_EVENT, visibleChannels, linkInput } from '../comms/links.js';

// call.requested и message.send — действия менеджера для мостика подключения (server/comms/actions.js): уходят только
// вебхуку своего подключения и сразу, вне такта очереди
export const WEBHOOK_EVENTS = ['lead.created', 'deal.created', 'deal.stage_changed', 'call.requested', 'message.send'];
const MAX_WEBHOOKS = 20;
// ключ подключения звонков и переписки: только события мостика (server/comms/api.js)
const LINK_SCOPES = JSON.stringify(['comms:write']);
const newSecret = () => randomBytes(32).toString('hex');
// есть ли у подключения звонки и сообщения — по частичному индексу idx_deal_communications_link (server/db.js)
export const LINK_HAS_COMMS_SQL = 'SELECT 1 FROM deal_communications WHERE integration_id=@link LIMIT 1';
const LINK_HAS_COMMS =
  'У подключения есть звонки и сообщения, его нельзя удалить. Выключите его: снимите «Включено» и сохраните';

// непустой список без повторов, каждый пункт — из разрешённых
const validChoice = (list, allowed) =>
  Array.isArray(list) && list.length > 0 && new Set(list).size === list.length && list.every(v => allowed.includes(v));

// доставка вне тестов идёт сразу; в тестах — только если тест сам включил обработчик очереди
export const webhookWorkerOn = () => process.env.NODE_ENV !== 'test' || setting('WEBHOOK_WORKER') === '1';
const kick = db => {
  if (webhookWorkerOn()) void processWebhookQueue(db).catch(error => console.error('Webhook delivery:', error));
};

export function registerIntegrationAdmin(app, db) {
  // все маршруты раздела — право «Интеграции»
  const only = need('settings.integrations');
  // ключ и вебхук подключения звонков и переписки правятся только в его разделе:
  // в общих списках видно имя подключения, отзыв, удаление и правка — 409
  const LINKED = 'Это ключ или вебхук подключения: меняйте его в разделе «Звонки и переписка»';
  const linkedKey = id => db.prepare('SELECT 1 FROM integration_links WHERE api_key_id=?').get(id);
  const linkedHook = id => db.prepare('SELECT 1 FROM integration_links WHERE webhook_endpoint_id=?').get(id);

  app.get('/api/integrations/keys', only, (_req, res) => {
    const rows = db
      .prepare(
        `SELECT k.id,k.name,k.prefix,k.scopes_json,k.created_at,k.last_used_at,k.revoked_at,l.name link_name
          FROM api_keys k LEFT JOIN integration_links l ON l.api_key_id=k.id
          WHERE k.user_id IS NULL ORDER BY k.id DESC`,
      )
      .all();
    res.json(rows.map(({ scopes_json, ...row }) => ({ ...row, scopes: parseJsonList(scopes_json) })));
  });

  app.post('/api/integrations/keys', only, (req, res) => {
    const name = cleanText(req.body.name, 120),
      scopes = req.body.scopes;
    if (!name || !validChoice(scopes, SCOPES)) return fail(res, 400, 'Проверьте название и права ключа');
    // ключ мостика выпускается только вместе с подключением
    if (scopes.includes('comms:write'))
      return fail(res, 400, 'Ключ для звонков и переписки выпускается в разделе «Звонки и переписка»');
    if (
      db.prepare('SELECT COUNT(*) n FROM api_keys WHERE user_id IS NULL AND revoked_at IS NULL').get().n >=
      MAX_ACTIVE_KEYS
    )
      return fail(res, 400, `Не больше ${MAX_ACTIVE_KEYS} активных ключей`);
    const token = newKeyToken(),
      prefix = keyPrefix(token);
    const { lastInsertRowid: id } = db
      .prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json) VALUES (?,?,?,?)')
      .run(name, sha256(token), prefix, JSON.stringify(scopes));
    res.status(201).json({ id, name, prefix, scopes, token });
  });

  app.delete('/api/integrations/keys/:id', only, (req, res) => {
    if (linkedKey(positiveId(req.params.id))) return fail(res, 409, LINKED);
    const revoked = db
      .prepare('UPDATE api_keys SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND user_id IS NULL AND revoked_at IS NULL')
      .run(positiveId(req.params.id));
    if (!revoked.changes) return fail(res, 404, 'Ключ не найден');
    res.json({ ok: true });
  });

  const findWebhook = id => db.prepare('SELECT * FROM webhook_endpoints WHERE id=?').get(id);

  app.get('/api/integrations/webhooks', only, (_req, res) => {
    const rows = db
      .prepare(
        `SELECT w.id,w.name,w.url,w.events_json,w.active,w.created_at,l.name link_name
          FROM webhook_endpoints w LEFT JOIN integration_links l ON l.webhook_endpoint_id=w.id ORDER BY w.id DESC`,
      )
      .all();
    res.json(rows.map(({ events_json, ...row }) => ({ ...row, events: parseJsonList(events_json) })));
  });

  app.post('/api/integrations/webhooks', only, (req, res) => {
    const name = cleanText(req.body.name, 120),
      url = cleanText(req.body.url, MAX_WEBHOOK_URL),
      events = req.body.events;
    if (!name || !isAllowedWebhookUrl(url) || !validChoice(events, WEBHOOK_EVENTS))
      return fail(res, 400, 'Проверьте адрес и события webhook');
    if (db.prepare('SELECT COUNT(*) n FROM webhook_endpoints').get().n >= MAX_WEBHOOKS)
      return fail(res, 400, `Не больше ${MAX_WEBHOOKS} webhook-адресов`);
    const secret = newSecret();
    const { lastInsertRowid: id } = db
      .prepare('INSERT INTO webhook_endpoints (name,url,secret,events_json) VALUES (?,?,?,?)')
      .run(name, url, secret, JSON.stringify(events));
    res.status(201).json({ id, name, url, events, active: 1, secret });
  });

  // правка: не переданное поле остаётся прежним
  app.patch('/api/integrations/webhooks/:id', only, (req, res) => {
    const id = positiveId(req.params.id),
      old = findWebhook(id);
    if (!old) return fail(res, 404, 'Webhook не найден');
    if (linkedHook(id)) return fail(res, 409, LINKED);
    const body = req.body;
    const name = body.name === undefined ? old.name : cleanText(body.name, 120),
      url = body.url === undefined ? old.url : cleanText(body.url, MAX_WEBHOOK_URL),
      events = body.events === undefined ? parseJsonList(old.events_json) : body.events,
      active = body.active === undefined ? !!old.active : body.active;
    if (!name || !isAllowedWebhookUrl(url) || !validChoice(events, WEBHOOK_EVENTS) || typeof active !== 'boolean')
      return fail(res, 400, 'Проверьте настройки webhook');
    db.prepare('UPDATE webhook_endpoints SET name=?,url=?,events_json=?,active=? WHERE id=?').run(
      name,
      url,
      JSON.stringify(events),
      active ? 1 : 0,
      id,
    );
    res.json({ id, name, url, events, active: active ? 1 : 0 });
  });

  app.delete('/api/integrations/webhooks/:id', only, (req, res) => {
    if (linkedHook(positiveId(req.params.id))) return fail(res, 409, LINKED);
    if (!db.prepare('DELETE FROM webhook_endpoints WHERE id=?').run(positiveId(req.params.id)).changes)
      return fail(res, 404, 'Webhook не найден');
    res.json({ ok: true });
  });

  app.post('/api/integrations/webhooks/:id/rotate-secret', only, (req, res) => {
    const id = positiveId(req.params.id),
      secret = newSecret();
    if (!db.prepare('UPDATE webhook_endpoints SET secret=? WHERE id=?').run(secret, id).changes)
      return fail(res, 404, 'Webhook не найден');
    res.json({ id, secret });
  });

  // проверка адреса: событие test.ping только этому вебхуку
  app.post('/api/integrations/webhooks/:id/test', only, (req, res) => {
    const id = positiveId(req.params.id);
    if (!db.prepare('SELECT id FROM webhook_endpoints WHERE id=? AND active=1').get(id))
      return fail(res, 404, 'Webhook не найден');
    const delivery = db.transaction(() => {
      const { lastInsertRowid: eventId } = db
        .prepare('INSERT INTO webhook_events (event_type,payload_json) VALUES (?,?)')
        .run('test.ping', JSON.stringify({ message: 'today CRM webhook test' }));
      return db.prepare('INSERT INTO webhook_deliveries (endpoint_id,event_id) VALUES (?,?)').run(id, eventId)
        .lastInsertRowid;
    })();
    kick(db);
    res.status(202).json({ delivery_id: delivery });
  });

  // журнал доставок для отладки — последние 50
  app.get('/api/integrations/webhooks/:id/deliveries', only, (req, res) => {
    const id = positiveId(req.params.id);
    const endpoint = db.prepare('SELECT id FROM webhook_endpoints WHERE id=?').get(id);
    if (!endpoint) return fail(res, 404, 'Webhook не найден');
    const deliveries = db
      .prepare(
        'SELECT d.id,d.status,d.attempts,d.response_status,d.last_error,d.delivered_at,e.event_type,e.created_at FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE d.endpoint_id=? ORDER BY d.id DESC LIMIT 50',
      )
      .all(id);
    return res.json(deliveries);
  });

  // «Повторить» у недоставленного: снова в очередь с нуля попыток. Событие со сроком (call.requested) после срока
  // не повторяется: звонок клиенту через час после нажатия никому не нужен
  app.post('/api/integrations/webhooks/:id/deliveries/:deliveryId/retry', only, (req, res) => {
    const payload = db
      .prepare(
        "SELECT e.payload_json FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE d.id=? AND d.endpoint_id=? AND d.status='failed'",
      )
      .pluck()
      .get(positiveId(req.params.deliveryId), positiveId(req.params.id));
    const expires = payload === undefined ? null : expiresAt(payload);
    if (expires !== null && Date.now() >= expires)
      return fail(res, 409, 'Запрос устарел: повторить нельзя, нажмите «Позвонить» в сделке ещё раз');
    const requeued = db
      .prepare(
        "UPDATE webhook_deliveries SET status='pending',attempts=0,next_attempt_at=0,locked_until=NULL,last_error='' WHERE id=? AND endpoint_id=? AND status='failed'",
      )
      .run(positiveId(req.params.deliveryId), positiveId(req.params.id));
    if (!requeued.changes) return fail(res, 404, 'Неуспешная доставка не найдена');
    res.json({ ok: true });
  });

  // --- подключения звонков и переписки ---
  // Подключение — строка integration_links со своим вебхуком (событие вида) и своим общим ключом comms:write. Создание,
  // удаление и новый ключ — одной транзакцией: подключение без ключа или вебхук без подключения не остаются. Ключ
  // и секрет подписи отдаются один раз, в ответе на создание (и на «Выпустить ключ заново»)
  const LINK_SQL = `SELECT l.id,l.name,l.kind,l.channels_json,l.pipeline_id,l.missed_task,l.active,l.created_at,
      l.mailbox,l.mail_personal,l.mail_owner_id,l.mail_inbox,l.daily_limit,d.sent,
      (SELECT json_group_array(user_id) FROM messenger_senders WHERE integration_id=l.id) senders_json,
      l.webhook_endpoint_id,l.api_key_id,w.url,w.active webhook_active,k.prefix key_prefix,k.last_used_at,
      k.revoked_at key_revoked_at
    FROM integration_links l
    ${DAILY_JOIN}
    LEFT JOIN webhook_endpoints w ON w.id=l.webhook_endpoint_id
    LEFT JOIN api_keys k ON k.id=l.api_key_id`;
  // у подключения почты: mailbox, personal (личный ящик), owner_id (чей), inbox_unknown (заявка
  // с незнакомого адреса)
  const linkView = ({
    channels_json,
    senders_json,
    daily_limit,
    sent,
    mail_personal,
    mail_owner_id,
    mail_inbox,
    ...row
  }) => ({
    ...row,
    url: row.url ?? '',
    channels: visibleChannels({ channels_json, active: row.active }),
    ...(row.kind === 'messaging' && {
      sender_ids: parseJsonList(senders_json),
      daily_limit,
      remaining: null,
      ...dailyBalance({ daily_limit, sent }),
    }),
    mailbox: row.mailbox ?? '',
    personal: !!mail_personal,
    owner_id: mail_owner_id ?? null,
    inbox_unknown: !!mail_inbox,
  });
  const saveSenders = (id, senders) => {
    if (!senders) return;
    db.prepare('DELETE FROM messenger_senders WHERE integration_id=?').run(id);
    db.prepare('INSERT INTO messenger_senders (integration_id,user_id) SELECT ?,value FROM json_each(?)').run(
      id,
      JSON.stringify(senders),
    );
  };
  const findLink = id => db.prepare(`${LINK_SQL} WHERE l.id=?`).get(id);
  const bodyOf = req => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
  const insertHook = (name, url, kind, secret) =>
    db
      .prepare('INSERT INTO webhook_endpoints (name,url,secret,events_json) VALUES (?,?,?,?)')
      .run(name, url, secret, JSON.stringify([LINK_EVENT[kind]])).lastInsertRowid;
  const insertKey = (name, token) =>
    db
      .prepare('INSERT INTO api_keys (name,token_hash,prefix,scopes_json) VALUES (?,?,?,?)')
      .run(name, sha256(token), keyPrefix(token), LINK_SCOPES).lastInsertRowid;
  const revokeKey = id =>
    db.prepare('UPDATE api_keys SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND revoked_at IS NULL').run(id);

  app.get('/api/integrations/links', only, (_req, res) => {
    res.json(db.prepare(`${LINK_SQL} ORDER BY l.id`).all().map(linkView));
  });

  app.post('/api/integrations/links', only, (req, res) => {
    const input = linkInput(db, bodyOf(req));
    if (input.error) return fail(res, 400, input.error);
    const link = input.value;
    if (db.prepare('SELECT COUNT(*) n FROM webhook_endpoints').get().n >= MAX_WEBHOOKS)
      return fail(res, 400, `Не больше ${MAX_WEBHOOKS} webhook-адресов`);
    if (
      db.prepare('SELECT COUNT(*) n FROM api_keys WHERE user_id IS NULL AND revoked_at IS NULL').get().n >=
      MAX_ACTIVE_KEYS
    )
      return fail(res, 400, `Не больше ${MAX_ACTIVE_KEYS} активных ключей`);
    const token = newKeyToken(),
      secret = newSecret();
    const id = db.transaction(() => {
      const hookId = insertHook(link.name, link.url, link.kind, secret);
      const keyId = insertKey(link.name, token);
      const linkId = db
        .prepare(
          'INSERT INTO integration_links (name,kind,channels_json,pipeline_id,missed_task,webhook_endpoint_id,api_key_id,active,mailbox,mail_personal,mail_owner_id,mail_inbox,daily_limit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          link.name,
          link.kind,
          JSON.stringify(link.channels),
          link.pipeline_id,
          link.missed_task ? 1 : 0,
          hookId,
          keyId,
          link.active ? 1 : 0,
          link.mailbox,
          link.mail_personal ? 1 : 0,
          link.mail_owner_id,
          link.mail_inbox ? 1 : 0,
          link.daily_limit,
        ).lastInsertRowid;
      saveSenders(linkId, link.sender_ids);
      return linkId;
    })();
    res.status(201).json({ ...linkView(findLink(id)), token, secret });
  });

  // правка: название, каналы, адрес мостика (он же адрес вебхука подключения), воронка, галочки. Вебхук подключения
  // удалили в списке вебхуков — новый адрес заводит новый, его секрет отдаётся в ответе один раз
  app.patch('/api/integrations/links/:id', only, (req, res) => {
    const old = findLink(positiveId(req.params.id));
    if (!old) return fail(res, 404, 'Подключение не найдено');
    const input = linkInput(db, bodyOf(req), old);
    if (input.error) return fail(res, 400, input.error);
    const link = input.value;
    const body = bodyOf(req);
    // вебхука нет (удалён мимо раздела): новый заводится только по переданному адресу и в пределе адресов
    if (old.webhook_endpoint_id == null) {
      if (body.url === undefined) return fail(res, 400, 'Вебхука подключения нет: укажите адрес мостика');
      if (db.prepare('SELECT COUNT(*) n FROM webhook_endpoints').get().n >= MAX_WEBHOOKS)
        return fail(res, 400, `Не больше ${MAX_WEBHOOKS} webhook-адресов`);
    }
    let secret = null;
    db.transaction(() => {
      let hookId = old.webhook_endpoint_id;
      if (hookId == null) {
        secret = newSecret();
        hookId = insertHook(link.name, link.url, link.kind, secret);
      } else db.prepare('UPDATE webhook_endpoints SET name=?,url=? WHERE id=?').run(link.name, link.url, hookId);
      // «Включено» у подключения включает и выключает его вебхук (решение контроллера); новый вебхук — как подключение
      if (body.active !== undefined || secret)
        db.prepare('UPDATE webhook_endpoints SET active=? WHERE id=?').run(link.active ? 1 : 0, hookId);
      if (old.api_key_id != null) db.prepare('UPDATE api_keys SET name=? WHERE id=?').run(link.name, old.api_key_id);
      db.prepare(
        'UPDATE integration_links SET name=?,channels_json=?,pipeline_id=?,missed_task=?,active=?,webhook_endpoint_id=?,mailbox=?,mail_personal=?,mail_owner_id=?,mail_inbox=?,daily_limit=? WHERE id=?',
      ).run(
        link.name,
        JSON.stringify(link.channels),
        link.pipeline_id,
        link.missed_task ? 1 : 0,
        link.active ? 1 : 0,
        hookId,
        link.mailbox,
        link.mail_personal ? 1 : 0,
        link.mail_owner_id,
        link.mail_inbox ? 1 : 0,
        link.daily_limit,
        old.id,
      );
      saveSenders(old.id, link.sender_ids);
    })();
    const view = linkView(findLink(old.id));
    res.json(secret ? { ...view, secret } : view);
  });

  // удаление: подключение, его вебхук (с журналом доставок) и ключ. Звонки и сообщения остаются в лентах сделок,
  // integration_id у них станет пустым (ON DELETE SET NULL). Ключ отзывается: строка остаётся в списке ключей
  // подключение со звонками и сообщениями не удаляется (финальная проверка, M1): удаление переписало бы каждую его
  // строку в основном потоке (integration_id ... ON DELETE SET NULL), а разговоры пропали бы из окна чата. Его выключают
  app.delete('/api/integrations/links/:id', only, (req, res) => {
    const old = findLink(positiveId(req.params.id));
    if (!old) return fail(res, 404, 'Подключение не найдено');
    if (db.prepare(LINK_HAS_COMMS_SQL).get({ link: old.id })) return fail(res, 409, LINK_HAS_COMMS);
    db.transaction(() => {
      db.prepare('DELETE FROM integration_links WHERE id=?').run(old.id);
      if (old.webhook_endpoint_id != null)
        db.prepare('DELETE FROM webhook_endpoints WHERE id=?').run(old.webhook_endpoint_id);
      if (old.api_key_id != null) revokeKey(old.api_key_id);
    })();
    res.json({ ok: true });
  });

  // «Выпустить ключ заново»: новый ключ comms:write, прежний отозван сразу; новый показывается один раз
  app.post('/api/integrations/links/:id/rotate-key', only, (req, res) => {
    const old = findLink(positiveId(req.params.id));
    if (!old) return fail(res, 404, 'Подключение не найдено');
    const token = newKeyToken();
    db.transaction(() => {
      const keyId = insertKey(old.name, token);
      if (old.api_key_id != null) revokeKey(old.api_key_id);
      db.prepare('UPDATE integration_links SET api_key_id=? WHERE id=?').run(keyId, old.id);
    })();
    res.json({ id: old.id, key_prefix: keyPrefix(token), token });
  });
}
