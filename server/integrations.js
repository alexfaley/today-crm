// today CRM: интеграции — ключи API, открытый API v1 и v4 (формат amo), вебхуки. Части лежат в server/integrations/:
// api-keys.js — ключи; api-v1.js — открытый API; admin-routes.js — «Настройки → Интеграции»; webhook-url.js — куда
// можно слать вебхуки; webhook-queue.js — очередь доставки с подписью и повторами.
import { registerApiV4 } from './api-v4.js';
import { isWriting } from './write-state.js';
import { registerApiV4Write } from './api-v4-write.js';
import { requestKey } from './access/key-auth.js';
import { registerApiV1 } from './integrations/api-v1.js';
import { registerIntegrationAdmin, webhookWorkerOn } from './integrations/admin-routes.js';
import { processWebhookQueue } from './integrations/webhook-queue.js';
import { fail } from './integrations/http.js';
import { apiKey } from './access/route-access.js';
import { setting } from './env.js';
export { processWebhookQueue };

export function registerIntegrations(app, db, { event, runStageAutomation }) {
  registerIntegrationAdmin(app, db);
  // Без действующего ключа весь /api/v1 и /api/v4 отвечает 401, в том числе на несуществующие адреса
  // (требование проверки безопасности: API открыт мимо пароля Caddy). Ключ — общий или личный (
  // права проверяет каждый маршрут: apiKey (область общего ключа, вход владельца личного) и его keyRule.
  app.use(['/api/v1', '/api/v4'], (req, res, next) =>
    requestKey(db, req) ? next() : fail(res, 401, 'Нужен действующий ключ API'),
  );
  registerApiV4(app, db, apiKey('crm:read'));
  registerApiV4Write(app, apiKey('fields:write'));
  registerApiV1(app, db, { requireKey: apiKey, event, runStageAutomation });
  // TODAY_CRM_WEBHOOK_TICK=0 — без такта (только тесты немедленной доставки, tests/comms-actions.test.js: такт не должен
  // доставить событие вместо deliverNow)
  if (webhookWorkerOn() && setting('WEBHOOK_TICK') !== '0') startWebhookTicker(db);
}

// очередь вебхуков: первая пачка через секунду после запуска, дальше каждые 5 секунд; пока поток загрузки держит базу,
// такт пропускается (server/write-state.js)
const startWebhookTicker = db => {
  const tick = () => {
    if (!isWriting()) processWebhookQueue(db).catch(error => console.error('Webhook delivery:', error));
  };
  setTimeout(tick, 1000).unref();
  setInterval(tick, 5000).unref();
};
