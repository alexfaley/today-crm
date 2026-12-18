// Маршруты: «Отменить» последнее действие (server/undo.js)
import { db, fail, undo, event, entityEvent } from '../core.js';
import { signedIn } from '../access/route-access.js';
export default function registerUndoRoutes(app) {
  app.post('/api/undo/:token', signedIn, (req, res) => {
    if (!/^[0-9a-f]{32}$/.test(req.params.token)) return fail(res, 400, 'Неверная отметка действия');
    const result = db.transaction(() => {
      const done = undo.apply(req.params.token, req);
      if (!done || done.denied) return done;
      for (const dealId of done.dealIds) event(dealId, req.user.id, `Отменено: ${done.label}`);
      for (const { kind, id } of done.entities) entityEvent(kind, id, req.user.id, `Отменено: ${done.label}`);
      return done;
    })();
    if (result?.denied) return fail(res, 403, 'Нет прав на это действие');
    if (!result) return fail(res, 410, 'Отменить уже нельзя: прошло больше 15 минут или действие уже отменено');
    res.json({ ok: true, label: result.label, restored: result.restored, skipped: result.skipped });
  });
}
