// Загрузка таблиц через агента: маршруты планов. Агент сам читает таблицу своим коннектором и
// присылает строки кусками (до 500, тело до 900 КБ); «план» ничего не пишет, «применить» пишет одной транзакцией в
// потоке записи (server/import-pool.js). Все маршруты — deals.import (рубильник функции), точное решение по действиям —
// допуск importGrant (server/access/policy.js) внутри движков. Чужой план и несуществующий — один ответ 404; невидимое
// сотруднику в сводках и ошибках не называется.
import { db, fail } from '../core.js';
import { need } from '../access/route-access.js';
import { importGrant } from '../access/policy.js';
import { importPool } from '../import-runtime.js';
import { ImportBusyError, ImportFailedError, USER_BUSY_TEXT, UserBusyError } from '../import-pool.js';
import { LIMITS, PlanError, addRows, createPlan, deletePlan, getPlan, setStatus } from '../import/plans.js';
import { parseSettings } from '../import/settings.js';
import { helpText } from '../import/help.js';

const MAX_BODY = 900 * 1024;
const WAIT_COMPUTE_MS = () => Number(process.env.IMPORT_WAIT_COMPUTE_MS) || 20_000;
const WAIT_APPLY_MS = () => Number(process.env.IMPORT_WAIT_APPLY_MS) || 40_000;
const NO_PLAN = 'План не найден';
const DENIED = 'Нет прав на это действие';
const BUSY = 'Сервер занят загрузками, повторите через минуту';

const NEXT = {
  collecting: 'Пришлите остальные строки (import_preview с plan_id и rows) и завершите отправку: done: true',
  computing: 'План считается, вызовите import_preview с этим plan_id ещё раз через несколько секунд',
  ready: 'План готов. Проверьте сводку и образцы, потом вызовите import_apply с этим plan_id',
  blocked: 'В плане есть ошибки, применить его нельзя. Исправьте настройки или таблицу и постройте новый план',
  applying: 'Применение идёт, вызовите import_apply с этим plan_id ещё раз через несколько секунд',
  applied: 'Загрузка применена',
  failed: 'Расчёт не удался. Постройте новый план, при повторе пришлите меньше строк',
};

// план для ответа: статус, сводка, образцы, проблемы, результат
function view(plan) {
  const stored = plan.summary_json ? JSON.parse(plan.summary_json) : null;
  const result = plan.result_json ? JSON.parse(plan.result_json) : null;
  const out = {
    plan_id: plan.id,
    kind: plan.kind,
    status: plan.status,
    rows: plan.rows_count,
    expires_at: Math.floor(plan.expires_at / 1000),
    next: NEXT[plan.status],
  };
  if (stored) {
    out.summary = stored.summary;
    out.samples = stored.samples;
    out.problems = stored.problems;
    out.problems_total = stored.problemTotal;
    out.warnings = stored.warnings;
  }
  if (result) {
    out.summary = result.summary;
    out.warnings = result.warnings;
    out.samples = result.samples;
    out.result = { applied: true, applied_at: Math.floor(plan.applied_at / 1000), summary: result.summary };
  }
  return out;
}

// ждать расчёт не дольше ms: true — расчёт закончился (хорошо или плохо, итог в статусе плана), false — ещё идёт.
// Таймер снимается сразу: иначе минута ожидания держала бы процесс и память
function waitFor(promise, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    promise.then(
      () => (clearTimeout(timer), resolve(true)),
      () => (clearTimeout(timer), resolve(true)),
    );
  });
}

export default function registerImportPlansRoutes(app) {
  const reply = (res, status, plan) => res.status(status).json(view(plan));
  const fresh = (id, userId) => getPlan(db, id, userId);
  const guard =
    (res, handler) =>
    async (req, ...rest) => {
      try {
        return await handler(req, res, ...rest);
      } catch (error) {
        if (error instanceof PlanError) return fail(res, error.status, error.message);
        // второй расчёт того же сотрудника: повторять через минуту нечего, нужно дождаться первого (409)
        if (error instanceof UserBusyError) return fail(res, 409, error.message);
        if (error instanceof ImportBusyError) {
          res.set('Retry-After', '10');
          return fail(res, 503, error.message);
        }
        // расчёт не удался (предел времени, падение потока): тот же запрос повторять бессмысленно, 409 с текстом
        if (error instanceof ImportFailedError) return fail(res, 409, error.message);
        throw error;
      }
    };

  // тело: только известные поля, не больше 900 КБ
  const bodyOf = (req, res, allowed) => {
    if (Number(req.headers['content-length']) > MAX_BODY) {
      fail(res, 400, 'Тело запроса больше 900 КБ: пришлите меньше строк (разумно 100–200 за вызов)');
      return null;
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      fail(res, 400, 'Нужно тело JSON');
      return null;
    }
    const extra = Object.keys(body).filter(key => !allowed.includes(key));
    if (extra.length) {
      fail(res, 400, `Лишние поля: ${extra.join(', ')}. Допустимые: ${allowed.join(', ')}`);
      return null;
    }
    return body;
  };

  // расчёт плана в потоке: ждём результат до срока, иначе 202 «считается»
  async function compute(req, res, plan, grant) {
    if (importPool.busyUser(req.user.id)) throw new UserBusyError(USER_BUSY_TEXT);
    if (importPool.full()) throw new ImportBusyError(BUSY);
    const columns = JSON.parse(plan.columns_json);
    const job = {
      kind: plan.kind,
      planId: plan.id,
      settings: JSON.parse(plan.settings_json),
      grant,
      columns,
      rowsCount: plan.rows_count,
      apply: false,
      // только тесты: подержать расчёт, чтобы проверить ответ «считается» и второй расчёт того же сотрудника
      ...(process.env.NODE_ENV === 'test' && process.env.IMPORT_TEST_SLEEP_MS
        ? { test: { sleepMs: Number(process.env.IMPORT_TEST_SLEEP_MS) } }
        : {}),
    };
    setStatus(db, plan.id, 'computing');
    return settleWait(res, plan.id, req.user.id, importPool.run(job), WAIT_COMPUTE_MS());
  }
  async function settleWait(res, planId, userId, promise, waitMs) {
    promise.catch(() => {}); // ошибка расчёта попадёт в статус плана failed
    const done = await waitFor(promise, waitMs);
    const plan = getPlan(db, planId, userId);
    if (!plan) return fail(res, 404, NO_PLAN);
    return reply(res, done ? 200 : 202, plan);
  }

  app.post('/api/import/plans', need('deals.import'), (req, res, next) =>
    guard(res, async () => {
      const body = bodyOf(req, res, ['kind', 'settings', 'rows', 'columns', 'done']);
      if (!body) return;
      const grant = importGrant(req);
      if (!grant) return fail(res, 403, DENIED);
      const { settings, errors, warnings } = parseSettings(body.kind, body.settings);
      if (!settings) return res.status(400).json({ error: errors.join('; '), errors, warnings });
      // очередь полна: отказ до создания плана, иначе остался бы план, который некому считать
      if (body.done === true && importPool.full()) throw new ImportBusyError(BUSY);
      const planId = createPlan(db, req.user.id, body.kind, settings);
      let got = { received: 0, total: 0 };
      try {
        if (body.rows !== undefined) got = addRows(db, planId, req.user.id, body.rows, { columns: body.columns });
      } catch (error) {
        deletePlan(db, planId, req.user.id); // создание плана с первым куском — всё или ничего
        throw error;
      }
      const plan = fresh(planId, req.user.id);
      if (body.done === true) {
        if (!plan.rows_count) {
          deletePlan(db, planId, req.user.id);
          return fail(res, 400, 'В плане нет строк: пришлите rows');
        }
        return compute(req, res, plan, grant);
      }
      const out = view(plan);
      out.rows_received = got.received;
      if (warnings.length) out.warnings = warnings;
      res.status(201).json(out);
    })(req).catch(next),
  );

  app.post('/api/import/plans/:id/rows', need('deals.import'), (req, res, next) =>
    guard(res, async () => {
      const plan = fresh(Number(req.params.id), req.user.id);
      if (!plan) return fail(res, 404, NO_PLAN);
      const body = bodyOf(req, res, ['rows', 'columns', 'done']);
      if (!body) return;
      const grant = importGrant(req);
      if (!grant) return fail(res, 403, DENIED);
      const got =
        body.rows === undefined
          ? { received: 0, total: plan.rows_count }
          : addRows(db, plan.id, req.user.id, body.rows, { columns: body.columns });
      const current = fresh(plan.id, req.user.id);
      if (body.done === true) {
        if (!current.rows_count) return fail(res, 400, 'В плане нет строк: пришлите rows');
        return compute(req, res, current, grant);
      }
      const out = view(current);
      out.rows_received = got.received;
      res.status(201).json(out);
    })(req).catch(next),
  );

  // расчёт без новых строк: из collecting запускает расчёт, готовый или заблокированный план просто показывает
  app.post('/api/import/plans/:id/compute', need('deals.import'), (req, res, next) =>
    guard(res, async () => {
      const plan = fresh(Number(req.params.id), req.user.id);
      if (!plan) return fail(res, 404, NO_PLAN);
      const grant = importGrant(req);
      if (!grant) return fail(res, 403, DENIED);
      if (plan.status === 'computing' && importPool.isRunning(plan.id, false))
        return settleWait(
          res,
          plan.id,
          req.user.id,
          importPool.run({ planId: plan.id, apply: false }),
          WAIT_COMPUTE_MS(),
        );
      if (plan.status === 'computing') {
        setStatus(db, plan.id, 'failed'); // процесс перезапускали посреди расчёта
        return reply(res, 200, fresh(plan.id, req.user.id));
      }
      if (plan.status !== 'collecting') return reply(res, 200, plan);
      if (!plan.rows_count) return fail(res, 400, 'В плане нет строк: пришлите rows');
      return compute(req, res, plan, grant);
    })(req).catch(next),
  );

  app.get('/api/import/plans/:id', need('deals.import'), (req, res) => {
    // права сверяются по текущей роли: план, построенный до потери права, показывать нельзя
    if (!importGrant(req)) return fail(res, 403, DENIED);
    const plan = fresh(Number(req.params.id), req.user.id);
    if (!plan) return fail(res, 404, NO_PLAN);
    reply(res, 200, plan);
  });

  app.post('/api/import/plans/:id/apply', need('deals.import'), (req, res, next) =>
    guard(res, async () => {
      const plan = fresh(Number(req.params.id), req.user.id);
      if (!plan) return fail(res, 404, NO_PLAN);
      const grant = importGrant(req);
      if (!grant) return fail(res, 403, DENIED);
      switch (plan.status) {
        case 'applied':
          return reply(res, 200, plan); // повтор: прежний результат, второй раз не пишет
        case 'applying':
          if (importPool.isRunning(plan.id, true))
            return settleWait(
              res,
              plan.id,
              req.user.id,
              importPool.run({ planId: plan.id, apply: true }),
              WAIT_APPLY_MS(),
            );
          setStatus(db, plan.id, 'failed'); // процесс перезапускали посреди применения: транзакция не завершена
          return fail(res, 409, NEXT.failed);
        case 'blocked':
          return res.status(409).json({ error: 'В плане есть ошибки, применить его нельзя', ...view(plan) });
        case 'failed':
          return fail(res, 409, NEXT.failed);
        case 'computing':
          return fail(res, 409, 'План ещё считается, подождите и вызовите import_apply ещё раз');
        case 'collecting':
          return fail(res, 409, 'План ещё не построен: завершите отправку строк (done: true) и проверьте сводку');
      }
      if (importPool.busyUser(req.user.id)) throw new UserBusyError(USER_BUSY_TEXT);
      if (importPool.full()) throw new ImportBusyError(BUSY);
      const stored = JSON.parse(plan.summary_json);
      const job = {
        kind: plan.kind,
        planId: plan.id,
        settings: JSON.parse(plan.settings_json),
        grant,
        columns: JSON.parse(plan.columns_json),
        rowsCount: plan.rows_count,
        apply: true,
        expect: stored.summary,
        // только тесты: подержать транзакцию, чтобы проверить ответ «применение идёт»
        ...(process.env.NODE_ENV === 'test' && process.env.IMPORT_TEST_SLEEP_MS
          ? { test: { sleepMs: Number(process.env.IMPORT_TEST_SLEEP_MS) } }
          : {}),
      };
      setStatus(db, plan.id, 'applying');
      const promise = importPool.run(job);
      promise.catch(() => {});
      const done = await waitFor(promise, WAIT_APPLY_MS());
      const after = getPlan(db, plan.id, req.user.id);
      if (!done) return reply(res, 202, after);
      if (after.status === 'blocked')
        return res
          .status(409)
          .json({ error: after.summary_json && JSON.parse(after.summary_json).problems[0]?.text, ...view(after) });
      if (after.status === 'failed') return fail(res, 409, NEXT.failed);
      return reply(res, 200, after);
    })(req).catch(next),
  );

  const cancel = (req, res) => {
    const plan = fresh(Number(req.params.id), req.user.id);
    if (!plan) return fail(res, 404, NO_PLAN);
    if (plan.status === 'computing' || plan.status === 'applying')
      return fail(res, 409, 'План сейчас считается или применяется, отменить нельзя');
    deletePlan(db, plan.id, req.user.id);
    res.json({ plan_id: plan.id, deleted: true });
  };
  app.delete('/api/import/plans/:id', need('deals.import'), cancel);
  app.post('/api/import/plans/:id/cancel', need('deals.import'), cancel);

  app.get('/api/import/help', need('deals.import'), (req, res) => {
    res.json({ help: helpText(importGrant(req) ?? {}), limits: LIMITS });
  });
}
