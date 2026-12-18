// Маршруты: копия воронки и массовое «Копировать в». Правила копии — server/deal-copy.js, права —
// server/access/policy.js (mayCopyPipeline, mayCopyDealsTo, copyGrant), запись — поток копирования
// (server/copy-pool.js): маршрут ждёт конца транзакции и отвечает итогом.
// Регистрируется до маршрутов сделок: /api/deals/bulk-copy иначе поймал бы слой видимости /api/deals/:id.
// Ворота записи эти маршруты пропускают (server/index.js, gateBypass): сами они в базу не пишут, а второе копирование
// того же сотрудника получает 409 сразу.
import {
  db,
  int,
  fail,
  required,
  lossReason,
  realReason,
  stageKind,
  activeUserExists,
  LOSS_REASON_REQUIRED,
} from '../core.js';
import { need } from '../access/route-access.js';
import {
  COPY_PIPELINE_DENIED,
  copyGrant,
  copyHiddenOwners,
  dealScopeSql,
  mayAssignOwner,
  mayCopyDealsTo,
  mayCopyPipeline,
  ownerDeniedText,
  seePipeline,
} from '../access/policy.js';
import { dealQuery, DEAL_LIGHT_FROM } from '../deal-query.js';
import { COPY_MAX, copyLimitText, pipelineDealCount, pipelineOwners } from '../deal-copy.js';
import { CopyBusyError, CopyFailedError, CopyUserBusyError } from '../copy-pool.js';
import { copyPool } from '../copy-runtime.js';

// копирование за один раз — как у прочих массовых действий (POST /api/deals/bulk); тот же предел у копии воронки
const BULK_MAX = COPY_MAX,
  BULK_MAX_TEXT = '10 000';
const NAME_MAX = 120,
  COPY_SUFFIX = ' (копия)';

// ответ на отказ потока: очередь полна — 503 с Retry-After (браузер повторит сам); у сотрудника уже идёт копирование —
// 409 без Retry-After (повтор создал бы вторую копию); сбой или ошибка данных — 409 с текстом, ничего не записано
function copyFailed(res, error) {
  if (error instanceof CopyUserBusyError) return fail(res, 409, error.message);
  if (error instanceof CopyBusyError) {
    res.set('Retry-After', '10');
    return fail(res, 503, error.message);
  }
  if (error instanceof CopyFailedError) return fail(res, 409, error.message);
  throw error;
}

// ответственный копий из тела: число — один на все (проверка как у новой сделки), null или нет поля — «как в исходной».
// Отказ уже отправлен — null
function chosenOwner(req, res) {
  const raw = req.body.owner_id;
  if (raw == null || raw === 'source') return { ownerId: null };
  const owner = int(raw);
  if (!activeUserExists(owner)) {
    fail(res, 400, 'Проверьте ответственного');
    return null;
  }
  if (!mayAssignOwner(req, owner)) {
    fail(res, 403, ownerDeniedText(req));
    return null;
  }
  return { ownerId: owner };
}

// Защита от повтора: тело с request_id — копирование с тем же request_id у того же сотрудника и того же
// маршрута второй раз не идёт. Пока первое идёт — повтор ждёт его итог; после успеха — тот же ответ с repeated: true.
// Отказ (4xx, 5xx) не запоминается: повтор после него — новая попытка. Агент повторяет вызов, когда ответ не дошёл
// (обрыв, срок внутреннего запроса), и без этого получил бы вторую копию. Память процесса: сутки, до ONCE_MAX записей
const ONCE_TTL_MS = 24 * 3600 * 1000,
  ONCE_MAX = 1000,
  REQUEST_ID_MAX = 100;
const once = new Map(); // ключ → { at, done: Promise<{ status, body }> }
function sweepOnce(now) {
  for (const [key, entry] of once) if (now - entry.at > ONCE_TTL_MS) once.delete(key);
  // переполнение: уходят самые старые (Map хранит порядок вставки)
  while (once.size >= ONCE_MAX) once.delete(once.keys().next().value);
}
export const onceRoute = handler => async (req, res) => {
  const raw = req.body?.request_id;
  if (raw == null || raw === '') return handler(req, res);
  if (typeof raw !== 'string' || !raw.trim() || raw.length > REQUEST_ID_MAX)
    return fail(res, 400, `request_id: строка до ${REQUEST_ID_MAX} знаков`);
  const key = `${req.user.id}|${req.method} ${req.path}|${raw}`;
  const hit = once.get(key);
  if (hit) {
    const done = await hit.done;
    const ok = done.status >= 200 && done.status < 300;
    return res.status(done.status).json(ok ? { ...done.body, repeated: true } : done.body);
  }
  sweepOnce(Date.now());
  let settle;
  const entry = { at: Date.now(), done: new Promise(resolve => (settle = resolve)) };
  once.set(key, entry);
  const json = res.json.bind(res);
  res.json = body => {
    const status = res.statusCode;
    if (!(status >= 200 && status < 300)) once.delete(key);
    settle({ status, body });
    return json(body);
  };
  try {
    await handler(req, res);
  } catch (error) {
    once.delete(key);
    settle({ status: 500, body: { error: 'Копирование не удалось, повторите' } });
    throw error;
  }
};
// только для тестов: память повторов с нуля
export const forgetRequestIds = () => once.clear();

// исходная воронка копии: только администратор и видимая воронка. Отказ уже отправлен — null
function copySource(req, res) {
  if (!mayCopyPipeline(req)) return fail(res, 403, COPY_PIPELINE_DENIED) && null;
  const id = int(req.params.id);
  const source = seePipeline(req, id) && db.prepare('SELECT id,name FROM pipelines WHERE id=?').get(id);
  if (!source) return fail(res, 404, 'Воронка не найдена') && null;
  return source;
}
// «открыть копию тем же сотрудникам, что исходную»: по умолчанию да, false — нет
const assignOf = value => value !== false && value !== 'false' && value !== '0';
// ответственные копий: один на все или ответственные исходных сделок («как в исходной»)
const copyOwners = (ownerId, pipelineId, scope) =>
  ownerId == null ? pipelineOwners(db, pipelineId, scope) : [ownerId];

export default function registerCopyRoutes(app) {
  // окно копии до нажатия: { count, stage, hidden: [{ id, name }] } — сколько сделок скопируется, первый рабочий этап
  // и кто из ответственных копий её не увидит (owner_id и assign — как у копии)
  app.get('/api/pipelines/:id/copy-preview', need('settings.pipelines', 'deals.create'), (req, res) => {
    const source = copySource(req, res);
    if (!source) return;
    const raw = req.query.owner_id;
    const ownerId = raw == null || raw === '' || raw === 'source' ? null : int(raw);
    const scope = dealScopeSql(req, 'd');
    res.json({
      count: pipelineDealCount(db, source.id, scope),
      stage:
        db
          .prepare("SELECT name FROM stages WHERE pipeline_id=? AND kind='active' ORDER BY sort_order,id LIMIT 1")
          .pluck()
          .get(source.id) ?? '',
      hidden: copyHiddenOwners(copyOwners(ownerId, source.id, scope), source.id, assignOf(req.query.assign)),
    });
  });

  // копия воронки: { name?, owner_id?, assign? } → 201 { id, name, stage_id, copied, assigned, hidden }
  app.post(
    '/api/pipelines/:id/copy',
    need('settings.pipelines', 'deals.create'),
    onceRoute(async (req, res) => {
      const source = copySource(req, res);
      if (!source) return;
      const id = source.id;
      if (req.body.name != null && !required(req.body.name, NAME_MAX)) return fail(res, 400, 'Укажите название');
      const name =
        req.body.name != null
          ? req.body.name.trim()
          : source.name.slice(0, NAME_MAX - COPY_SUFFIX.length) + COPY_SUFFIX;
      const owner = chosenOwner(req, res);
      if (!owner) return;
      const scope = dealScopeSql(req, 'd');
      // предел копии: больше 10 000 сделок держали бы запись всей CRM минутами
      const count = pipelineDealCount(db, id, scope);
      if (count > COPY_MAX) return fail(res, 400, copyLimitText(count));
      const owners = copyOwners(owner.ownerId, id, scope);
      const grant = copyGrant(req, {
        ownerId: owner.ownerId,
        sourceOwners: owner.ownerId == null ? owners : [],
      });
      const assign = assignOf(req.body.assign);
      try {
        const result = await copyPool.run({
          kind: 'pipeline',
          userId: req.user.id,
          pipelineId: id,
          name,
          scope,
          grant,
          assign,
        });
        res.status(201).json({
          id: result.pipelineId,
          name,
          stage_id: result.stageId,
          copied: result.copied,
          assigned: result.assigned,
          // ответственные копий, которые их не увидят: назначить им воронку в «Сотрудниках»
          hidden: copyHiddenOwners(owners, id, assign),
        });
      } catch (error) {
        copyFailed(res, error);
      }
    }),
  );

  // «Копировать в»: { ids } или { query, expected } (все по фильтру, как у /api/deals/bulk), stage_id, loss_reason
  // (обязательна для этапа «не реализовано»), owner_id (как у копии воронки: сотрудник на все копии, null или нет поля —
  // «как в исходной») → { ok, copied, first_id }
  app.post(
    '/api/deals/bulk-copy',
    need('deals.create'),
    onceRoute(async (req, res) => {
      const stage = int(req.body.stage_id),
        reason = lossReason(req.body.loss_reason ?? '');
      // этап невидимой воронки — как несуществующий
      if (!mayCopyDealsTo(req, stage)) return fail(res, 400, 'Этап не найден');
      if (reason === null) return fail(res, 400, 'Проверьте причину отказа');
      const lost = stageKind(stage) === 'lost';
      if (lost && !realReason(reason)) return fail(res, 400, LOSS_REASON_REQUIRED);
      let ids = req.body.ids;
      if (typeof req.body.query === 'string') {
        const query = dealQuery({
          ...req,
          query: Object.fromEntries(new URLSearchParams(req.body.query.slice(0, 30000))),
        });
        if (query.error) return fail(res, query.status || 400, query.error);
        ids = db
          .prepare(`SELECT d.id ${DEAL_LIGHT_FROM} WHERE ${query.where} ORDER BY d.id LIMIT ${BULK_MAX + 1}`)
          .all(query.params)
          .map(r => r.id);
        if (ids.length > BULK_MAX)
          return fail(res, 400, `За один раз — не больше ${BULK_MAX_TEXT} сделок, сузьте фильтр`);
        if (ids.length !== Number(req.body.expected))
          return fail(res, 409, 'Список сделок изменился, пока вы выбирали. Проверьте выбор и повторите');
      }
      if (
        !Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > BULK_MAX ||
        ids.some(id => !int(id)) ||
        new Set(ids.map(Number)).size !== ids.length
      )
        return fail(res, 400, `Выберите от 1 до ${BULK_MAX_TEXT} сделок без повторов`);
      // невидимая сделка и сделка из корзины — как несуществующие: охват роли входит в тот же запрос
      const scope = dealScopeSql(req, 'd');
      const rows = db
        .prepare(
          `SELECT d.id,d.owner_id FROM deals d WHERE d.deleted_at IS NULL AND d.id IN (SELECT value FROM json_each(@ids)) AND ${scope.sql} ORDER BY d.id`,
        )
        .all({ ...scope.params, ids: JSON.stringify(ids.map(Number)) });
      if (rows.length !== ids.length) return fail(res, 404, 'Одна из сделок не найдена');
      const owner = chosenOwner(req, res);
      if (!owner) return;
      const grant = copyGrant(req, {
        ownerId: owner.ownerId,
        sourceOwners: owner.ownerId == null ? rows.map(row => row.owner_id) : [],
        lossReason: lost ? reason : '',
      });
      try {
        const result = await copyPool.run({
          kind: 'deals',
          userId: req.user.id,
          ids: rows.map(row => row.id),
          stageId: stage,
          grant,
        });
        res.json({ ok: true, copied: result.copied, first_id: result.first });
      } catch (error) {
        copyFailed(res, error);
      }
    }),
  );
}
