import { parseJsonList } from '../src/json.js';
import { computeReport, median as medianOf, readSettings as readReportSettings } from './reports.js';
import { computeCompare } from './report-compare.js';
import { workingSeconds } from './work-time.js';
import { dealQuery, DEAL_CLOSED_AT, DEAL_LIGHT_FROM } from './deal-query.js';
import { taskQuery } from './task-query.js';
import { checklistsFor } from './task-checklist.js';
import { entityQuery, ENTITY_TABLES } from './entity-query.js';
import { inboxQuery } from './inbox-query.js';
import { historyQuery } from './history-query.js';
import { heavyRows, sendHeavyError } from './heavy-pool.js';
import { tagsDiff } from './search-index.js';
import {
  COMMS_CURSOR_SQL,
  COMMS_KINDS,
  COMMS_MAX_DAYS,
  commsByTime,
  commsListSql,
  commsTargetSql,
  scanPeriod,
} from './comms/list.js';
import { openCursor, sealCursor } from './comms/cursor.js';
import {
  commsScopeSql,
  dealScopeSql,
  entityListSql,
  entityScopeSql,
  guestFieldFilter,
  guestUsersSql,
  isGuest,
  keyRequest,
  leadScopeSql,
  pipelineScopeSql,
  reportBounds,
  seeCommunications,
  seeDeal,
  seeInboxComms,
  seePipeline,
  seeRecord,
  taskListSql,
  taskScopeSql,
  visibilityOf,
} from './access/policy.js';
import { fieldHiddenFor, present, presentAll, searchNameSql } from './access/present.js';
import { keyRule } from './access/route-access.js';

const MAX_LIMIT = 250;
// типы задач, которые есть всегда (у них нет владельца: их видят все)
const BASE_TASK_TYPES = ['Связаться', 'Встреча'];
const EVENTS_MAX_LIMIT = 100;
// переписка для агента: страница списка и лента в get_lead — как лента карточки (CARD_COMMUNICATIONS)
const COMMS_LIMIT = 100;
const COMMS_DEFAULT = 50;
const LEAD_COMMUNICATIONS = 30;
const COMM_NOTE_OFFSET = 1_000_000_000; // id записей звонков и писем в общем списке примечаний
const FILE_NOTE_OFFSET = 2_000_000_000; // id файлов в общем списке примечаний

export const toUnix = value => {
  if (value == null || value === '') return null;
  const text = String(value);
  const ms = Date.parse(/[TZ]/.test(text) ? text : text.replace(' ', 'T') + 'Z');
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};
const fromUnix = value => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 4102444800) return null;
  return new Date(n * 1000).toISOString().slice(0, 19).replace('T', ' ');
};
const ids = raw => {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : typeof raw === 'object' ? Object.values(raw) : String(raw).split(',');
  return list.map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
};
const strings = raw => {
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : typeof raw === 'object' ? Object.values(raw) : String(raw).split(',');
  return list.map(v => String(v).trim()).filter(Boolean);
};
const withList = req => new Set(strings(req.query.with));
const tagsOf = raw =>
  String(raw || '')
    .split(',')
    .map(t => t.trim())
    .filter(Boolean)
    .map(name => ({ id: null, name, color: null }));
const placeholders = list => list.map(() => '?').join(',');

// filter[x][from] / filter[x][to] → условия SQL по текстовому времени
function timeRange(range, column, where, params) {
  if (!range || typeof range !== 'object') {
    const exact = fromUnix(range);
    if (range != null && exact) {
      where.push(`${column}=?`);
      params.push(exact);
    }
    return;
  }
  const from = fromUnix(range.from),
    to = fromUnix(range.to);
  if (range.from != null && from) {
    where.push(`${column}>=?`);
    params.push(from);
  }
  if (range.to != null && to) {
    where.push(`${column}<=?`);
    params.push(to);
  }
}

// Читатель API — тот, чей ключ: общий ключ интеграции — «Интеграция» со всей видимостью (apiKey
// ставит INTEGRATION_ACCESS, ответы прежние), личный ключ — его владелец с ролью, видимостью и скрытием полей, как
// в браузере. Нет доступа — ничего не видно (закрыто по умолчанию)
const reader = (req, query) => ({ query, user: { id: req.user?.id ?? 0 }, access: req.access });
// строки ответа — без того, что читателю не видно (present.js), до сборки ответа
const presented = (req, kind, rows) => presentAll(req, kind, rows);
// правила маршрутов для личного ключа: права роли сверх входа. Видимость и скрытие полей — в самом маршруте
const READ = keyRule({ rights: [] });
const NOTES = keyRule({ rights: ['see.notes'] });
// запись не найдена: общему ключу — как раньше (204, формат amo), личному — 404; невидимая — так же, как несуществующая
const notFound = (req, res, error) => (keyRequest(req) ? res.status(404).json({ error }) : res.status(204).end());
// пункты чек-листа страницы задач для with=checklist: Map номер задачи →
// [{ id, text, is_done, done_at, done_by }], время — unix-секунды. rows — строки страницы, уже отобранные taskQuery
// тем же читателем viewer. Чтение и скрытие — checklistsFor (без see.notes пунктов нет, без see.contact_details
// телефоны и почты в тексте — «скрыто»). Задачи корзины — без пунктов: окно задачи в корзине их не показывает (404)
export function taskChecklists(viewer, rows) {
  const live = rows.filter(t => !t.deleted_at).map(t => t.id);
  const lists = checklistsFor(viewer, live);
  return new Map(
    rows.map(t => [
      t.id,
      (lists.get(t.id) || []).map(c => ({
        id: c.id,
        text: c.text,
        is_done: c.done_at != null,
        done_at: toUnix(c.done_at),
        done_by: c.done_by ?? null,
      })),
    ]),
  );
}
const isoFromUnix = value => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 4102444800 ? new Date(n * 1000).toISOString() : '';
};
// filter[created_at][from|to] или одно время → «от~до» для двигателя
const unixRange = range => {
  if (range == null) return '';
  if (typeof range !== 'object') {
    const at = isoFromUnix(range);
    return at ? `${at}~${at}` : '';
  }
  const from = isoFromUnix(range.from),
    to = isoFromUnix(range.to);
  return from || to ? `${from}~${to}` : '';
};
const LEAD_SORT = {
  name: 'name',
  price: 'price',
  status_id: 'stage',
  pipeline_id: 'pipeline',
  responsible_user_id: 'owner',
  source: 'source',
  loss_reason: 'loss_reason',
  tags: 'tags',
  contact: 'contact',
  company: 'company',
};

function paging(req, max) {
  const page = Number(req.query.page ?? 1),
    limit = Number(req.query.limit ?? 50);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1) return null;
  return { page, limit: Math.min(limit, max) };
}

function listResponse(req, res, key, items, { page, limit }, hasMore, extra = {}) {
  if (!items.length) return res.status(204).end();
  const at = req.originalUrl.indexOf('?');
  const base = at >= 0 ? req.originalUrl.slice(0, at) : req.originalUrl;
  const query = new URLSearchParams(at >= 0 ? req.originalUrl.slice(at + 1) : '');
  const link = p => {
    query.set('page', String(p));
    query.set('limit', String(limit));
    return { href: `${base}?${query}` };
  };
  const _links = { self: link(page) };
  if (hasMore) _links.next = link(page + 1);
  if (page > 1) _links.prev = link(page - 1);
  res.json({ _page: page, ...extra, _links, _embedded: { [key]: items } });
}

export function parseV4Query(search) {
  const out = {};
  for (const [rawKey, value] of new URLSearchParams(search)) {
    const match = /^([^[\]]+)((?:\[[^[\]]*\])*)$/.exec(rawKey);
    if (!match) continue;
    const path = [match[1], ...[...match[2].matchAll(/\[([^[\]]*)\]/g)].map(m => m[1])];
    if (path.length > 6 || path.some(part => part === '__proto__' || part === 'constructor' || part === 'prototype'))
      continue;
    let node = out;
    for (let i = 0; i < path.length; i++) {
      const part = path[i],
        last = i === path.length - 1;
      if (part === '') {
        if (!last) break;
        if (Array.isArray(node)) node.push(value);
        break;
      }
      if (last) {
        if (path[i + 1] === undefined) node[part] = value;
        break;
      }
      if (path[i + 1] === '' && i + 1 === path.length - 1) {
        if (!Array.isArray(node[part])) node[part] = node[part] == null ? [] : [node[part]];
        node[part].push(value);
        break;
      }
      if (node[part] == null || typeof node[part] !== 'object') node[part] = {};
      node = node[part];
    }
  }
  return out;
}

export function registerApiV4(app, db, guard) {
  // свой разбор строки запроса для всех /api/v4/*
  app.use('/api/v4', (req, _res, next) => {
    const at = req.originalUrl.indexOf('?');
    Object.defineProperty(req, 'query', {
      value: parseV4Query(at >= 0 ? req.originalUrl.slice(at + 1) : ''),
      configurable: true,
      enumerable: true,
      writable: true,
    });
    next();
  });
  // номера записей, видимых читателю по личному ключу, из списка (одним запросом, по первичному ключу). Номер чужой
  // записи рядом с видимой (компания контакта, сделка заявки, контакт в истории сделки) отдаётся пустым
  const RECORD_TABLES = { deal: 'deals', contact: 'contacts', company: 'companies' };
  const visibleIds = (req, kind, list) => {
    const wanted = [...new Set(list.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!wanted.length) return new Set();
    const scope = kind === 'deal' ? dealScopeSql(req, 'vi') : entityScopeSql(req, kind, 'vi');
    return new Set(
      db
        .prepare(
          `SELECT vi.id FROM ${RECORD_TABLES[kind]} vi WHERE vi.id IN (SELECT value FROM json_each(@viIds)) AND ${scope.sql}`,
        )
        .pluck()
        .all({ ...scope.params, viIds: JSON.stringify(wanted) }),
    );
  };
  // смотрящий с ограниченной видимостью сделок: его выборка узкая, при занятом потоке отчётов она не ждёт (heavy-pool.js)
  const limitedView = req => ({ busyInline: visibilityOf(req)?.deals !== 'all' });
  // общему ключу — все номера как есть (без запроса); личному — только видимые
  const shownId = (req, kind, list) => {
    if (!keyRequest(req)) return id => id;
    const seen = visibleIds(req, kind, list);
    return id => (id != null && seen.has(Number(id)) ? id : null);
  };
  const accountName = () => db.prepare("SELECT value FROM app_settings WHERE key='name'").get()?.value || 'today CRM';
  // номера типов — по порядку в списке всех типов (два базовых, если задач с ними нет, идут первыми)
  const numberedTypes = found => {
    const names = [...found];
    for (const base of BASE_TASK_TYPES) if (!names.includes(base)) names.unshift(base);
    return names.map((name, i) => ({ id: i + 1, name }));
  };
  const taskTypes = () =>
    numberedTypes(
      db.prepare("SELECT DISTINCT task_type FROM tasks WHERE task_type<>'' ORDER BY task_type").pluck().all(),
    );
  // типы задач для читателя: личному ключу — только типы видимых ему живых задач и два базовых (как фильтр типов на
  // экране задач, /api/tasks/facets): тип — свободный текст, по нему видно чужое. Номера типов — из общего списка
  // taskTypes, те же, что task_type_id в /api/v4/tasks. Общему ключу — весь список, как раньше. Два прохода по tasks
  // (все типы и видимые): один проход с GROUP BY и MAX(видимость) замерен на 200 000 сделок — 25 мс против 15 мс
  const taskTypesSeen = req => {
    const all = taskTypes();
    if (!keyRequest(req)) return all;
    const scope = taskListSql(req, 't');
    const seen = new Set(
      db
        .prepare(
          `SELECT DISTINCT t.task_type FROM tasks t WHERE t.deleted_at IS NULL AND t.task_type<>'' AND ${scope.sql}`,
        )
        .pluck()
        .all(scope.params),
    );
    return all.filter(type => BASE_TASK_TYPES.includes(type.name) || seen.has(type.name));
  };
  const customFields = entity =>
    db
      .prepare(
        'SELECT id,name,field_type,options_json,sort_order FROM custom_fields WHERE entity_type=? ORDER BY sort_order,id',
      )
      .all(entity);
  const customValues = (req, entity, entityIds) => {
    const map = new Map();
    if (!entityIds.length) return map;
    const rows = db
      .prepare(
        `SELECT v.entity_id,v.value,f.id field_id,f.name,f.field_type FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id
      WHERE f.entity_type=? AND v.entity_id IN (${placeholders(entityIds)}) AND v.value<>'' ORDER BY f.sort_order,f.id`,
      )
      .all(entity, ...entityIds);
    for (const row of rows) {
      // своё поле, скрытое от читателя (мессенджер без see.contact_details), не отдаётся
      if (fieldHiddenFor(req, row.field_id)) continue;
      if (!map.has(row.entity_id)) map.set(row.entity_id, []);
      map.get(row.entity_id).push({
        field_id: row.field_id,
        field_name: row.name,
        field_code: null,
        field_type: row.field_type,
        values: [{ value: row.value }],
      });
    }
    return map;
  };

  // ── аккаунт и пользователи ───────────────────────────────────────────────
  app.get('/api/v4/account', guard, READ, (req, res) => {
    const out = { id: 1, name: accountName(), subdomain: null, currency: 'RUB', country: 'RU', is_today_crm: true };
    const w = withList(req);
    out._embedded = {};
    if (w.has('task_types')) out._embedded.task_types = taskTypesSeen(req);
    if (w.has('users_groups'))
      out._embedded.users_groups = db.prepare('SELECT id,name FROM user_groups ORDER BY id').all();
    res.json(out);
  });
  // администратор — по виду роли, прежний столбец users.role не читается
  const USER_V4 =
    "SELECT u.id,u.name,u.email,u.group_id,coalesce(r.kind='owner',0) is_admin FROM users u LEFT JOIN roles r ON r.id=u.role_id";
  const userOut = u => ({
    id: u.id,
    name: u.name,
    email: u.email,
    rights: { is_admin: u.is_admin === 1, is_active: true, group_id: u.group_id },
  });
  // справочник сотрудников — как /api/users: сотруднику все, гостю — ответственные сделок его воронок и он сам, без почт
  const usersSeen = req => {
    if (!isGuest(req)) return { sql: '1', params: {} };
    const people = guestUsersSql(req);
    return { sql: `u.id IN (${people.sql})`, params: people.params };
  };
  app.get('/api/v4/users', guard, READ, (req, res) => {
    const pg = paging(req, MAX_LIMIT);
    if (!pg) return res.status(400).json({ error: 'Проверьте пагинацию' });
    const seen = usersSeen(req);
    const rows = db
      .prepare(`${USER_V4} WHERE ${seen.sql} ORDER BY u.id LIMIT ? OFFSET ?`)
      .all(pg.limit + 1, (pg.page - 1) * pg.limit, seen.params);
    const page = presentAll(req, 'user', rows.slice(0, pg.limit));
    listResponse(req, res, 'users', page.map(userOut), pg, rows.length > pg.limit);
  });
  app.get('/api/v4/users/:id', guard, READ, (req, res) => {
    const seen = usersSeen(req);
    const u = db.prepare(`${USER_V4} WHERE u.id=? AND ${seen.sql}`).get(Number(req.params.id), seen.params);
    if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
    res.json(userOut(present(req, 'user', u)));
  });

  // ── воронки и этапы ──────────────────────────────────────────────────────
  const statusOut = s => ({
    id: s.id,
    name: s.name,
    sort: s.sort_order,
    pipeline_id: s.pipeline_id,
    color: s.color,
    type: 0,
    is_editable: true,
    kind: s.kind,
  });
  // главная — первая неархивная воронка, как в интерфейсе. Только видимые читателю (при назначенных — назначенные)
  const pipelinesOut = (req, onlyId = null) => {
    const scope = pipelineScopeSql(req, 'p');
    const all = db
      .prepare(
        `SELECT p.id,p.name,p.sort_order,p.archived_at FROM pipelines p WHERE ${scope.sql} ORDER BY p.sort_order,p.id`,
      )
      .all(scope.params);
    const mainId = all.find(p => !p.archived_at)?.id;
    const pipelines = onlyId == null ? all : all.filter(p => p.id === onlyId);
    const stages = db
      .prepare('SELECT id,pipeline_id,name,color,kind,sort_order FROM stages ORDER BY pipeline_id,sort_order,id')
      .all();
    return pipelines.map(p => ({
      id: p.id,
      name: p.name,
      sort: p.sort_order,
      is_main: p.id === mainId,
      is_archive: !!p.archived_at,
      is_unsorted_on: true,
      _embedded: { statuses: stages.filter(s => s.pipeline_id === p.id).map(statusOut) },
    }));
  };
  app.get('/api/v4/leads/pipelines', guard, READ, (req, res) => {
    const items = pipelinesOut(req);
    res.json({ _total_items: items.length, _embedded: { pipelines: items } });
  });
  app.get('/api/v4/leads/pipelines/:id', guard, READ, (req, res) => {
    const [item] = pipelinesOut(req, Number(req.params.id));
    if (!item) return res.status(404).json({ error: 'Воронка не найдена' });
    res.json(item);
  });
  // этапы чужой воронки — как несуществующей: пусто
  app.get('/api/v4/leads/pipelines/:id/statuses', guard, READ, (req, res) => {
    const scope = pipelineScopeSql(req, 'p');
    const rows = db
      .prepare(
        `SELECT s.id,s.pipeline_id,s.name,s.color,s.kind,s.sort_order FROM stages s JOIN pipelines p ON p.id=s.pipeline_id
         WHERE s.pipeline_id=? AND ${scope.sql} ORDER BY s.sort_order,s.id`,
      )
      .all(Number(req.params.id), scope.params);
    if (!rows.length) return res.status(204).end();
    res.json({ _total_items: rows.length, _embedded: { statuses: rows.map(statusOut) } });
  });

  app.get('/api/v4/leads/loss_reasons', guard, READ, (_req, res) => {
    const rows = lossReasons();
    if (!rows.length) return res.status(204).end();
    res.json({
      _total_items: rows.length,
      _embedded: {
        loss_reasons: rows.map((r, i) => ({
          id: r.id,
          name: r.name,
          sort: i + 1,
          is_hidden: !!r.hidden,
          created_at: toUnix(r.created_at),
          updated_at: toUnix(r.created_at),
          _links: { self: { href: `/api/v4/leads/loss_reasons/${r.id}` } },
        })),
      },
    });
  });
  // GET /api/v4/{leads|contacts|companies}/tags — теги, которые стоят на живых записях. Теги в today CRM — текст,
  // поэтому id всегда null; query — поиск по части названия.
  // Только теги видимых записей: тег чужой сделки — чужие данные
  for (const [path, table, kind] of [
    ['leads', 'deals', 'deal'],
    ['contacts', 'contacts', 'contact'],
    ['companies', 'companies', 'company'],
  ]) {
    app.get(`/api/v4/${path}/tags`, guard, READ, (req, res) => {
      const pg = paging(req, MAX_LIMIT);
      if (!pg) return res.status(400).json({ error: 'Проверьте пагинацию' });
      const q = typeof req.query.query === 'string' ? req.query.query.trim().toLocaleLowerCase('ru') : '';
      const names = new Map();
      const scope = kind === 'deal' ? dealScopeSql(req, 'x') : entityListSql(req, kind, 'x');
      for (const row of db
        .prepare(`SELECT x.tags FROM ${table} x WHERE x.deleted_at IS NULL AND x.tags<>'' AND ${scope.sql}`)
        .all(scope.params))
        for (const tag of tagsOf(row.tags)) {
          const key = tag.name.toLocaleLowerCase('ru');
          if (!names.has(key) && (!q || key.includes(q))) names.set(key, tag.name);
        }
      const all = [...names.values()].sort((a, b) => a.localeCompare(b, 'ru'));
      const items = all.slice((pg.page - 1) * pg.limit, pg.page * pg.limit);
      listResponse(
        req,
        res,
        'tags',
        items.map(name => ({ id: null, name, color: null })),
        pg,
        all.length > pg.page * pg.limit,
      );
    });
  }

  // ── поля ──────────────────────────────────────────────────────────────────
  for (const [path, entity] of [
    ['leads', 'deal'],
    ['contacts', 'contact'],
    ['companies', 'company'],
  ]) {
    // гостю — как /api/custom-fields (guestFieldFilter), сотрудникам — все
    app.get(`/api/v4/${path}/custom_fields`, guard, READ, (req, res) => {
      const shown = guestFieldFilter(req);
      const rows = shown
        ? customFields(entity).filter(f => shown({ ...f, entity_type: entity }))
        : customFields(entity);
      if (!rows.length) return res.status(204).end();
      res.json({
        _total_items: rows.length,
        _embedded: {
          custom_fields: rows.map(f => {
            const options = parseJsonList(f.options_json);
            return {
              id: f.id,
              name: f.name,
              type: f.field_type,
              sort: f.sort_order,
              code: null,
              is_api_only: !!f.api_only,
              enums: options.length ? options.map((value, i) => ({ id: i + 1, value, sort: i })) : null,
            };
          }),
        },
      });
    });
  }

  // ── история этапов: время на этапе ─────────────────────────────────────────
  const historyFor = dealIds => {
    const map = new Map();
    if (!dealIds.length) return map;
    const rows = db
      .prepare(
        `SELECT deal_id,to_pipeline_id,to_stage_id,to_stage_name,created_at FROM deal_stage_history
      WHERE deal_id IN (${placeholders(dealIds)}) ORDER BY deal_id,id`,
      )
      .all(...dealIds);
    for (const row of rows) {
      if (!map.has(row.deal_id)) map.set(row.deal_id, []);
      map.get(row.deal_id).push(row);
    }
    return map;
  };
  // Отрезки пребывания на этапах: вход, выход, секунды. Последний отрезок открыт (left_at = null), считается до «сейчас».
  // business_seconds — то же в рабочие часы из «Настройки отчётов»; next_status_id — куда сделка ушла с этапа.
  const workHours = () => {
    const { work_days, work_start, work_end } = readReportSettings(db);
    return { work_days, work_start, work_end };
  };
  const stageSpans = (rows, now, hours) =>
    rows.map((row, i) => {
      const entered = toUnix(row.created_at),
        next = rows[i + 1],
        left = next ? toUnix(next.created_at) : null;
      return {
        status_id: row.to_stage_id,
        pipeline_id: row.to_pipeline_id,
        name: row.to_stage_name,
        entered_at: entered,
        left_at: left,
        seconds: entered == null ? null : Math.max(0, (left ?? now) - entered),
        business_seconds: entered == null ? null : workingSeconds(entered, Math.max(entered, left ?? now), hours),
        next_status_id: next ? next.to_stage_id : null,
      };
    });
  const stageTotals = spans => {
    const totals = new Map();
    for (const s of spans) {
      const t = totals.get(s.status_id) || {
        status_id: s.status_id,
        pipeline_id: s.pipeline_id,
        name: s.name,
        seconds: 0,
        business_seconds: 0,
        visits: 0,
        first_entered_at: s.entered_at,
      };
      t.seconds += s.seconds || 0;
      t.business_seconds += s.business_seconds || 0;
      t.visits += 1;
      totals.set(s.status_id, t);
    }
    return [...totals.values()];
  };

  // sort — столбец и соединение для порядка экрана (SORT_SELECT); в ответ сделки столбец не попадает (leadsOut)
  const leadSelectWith = ({
    column = '',
    join = '',
  } = {}) => `SELECT d.id,d.name,d.price,d.owner_id,d.stage_id,s.pipeline_id,s.kind,d.company_id,d.contact_id,d.source,d.tags,d.description,d.loss_reason,d.created_by,d.updated_by,d.created_at,d.updated_at,
    (SELECT MIN(t.due_at) FROM tasks t WHERE t.deal_id=d.id AND t.deleted_at IS NULL AND t.completed_at IS NULL AND t.due_at IS NOT NULL) closest_task${column ? `,${column}` : ''}
    FROM deals d JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id${join ? ` ${join}` : ''}`;
  const leadSelect = leadSelectWith();
  // порядок экрана «Сделки» (dealQuery, SORT_COLUMNS в deal-query.js) ссылается на имена этапа, воронки, ответственного,
  // контакта и компании — их нет в лёгкой выборке API (без них order[contact] отвечал 500). Соединения — по первичному
  // ключу, как в dealSelect. Имя контакта и компании — как его видит роль (searchNameSql): удалённой записи нет,
  // имя-телефон без see.contact_details — «скрыто», поэтому порядок не выдаёт скрытое. Контакт и компания видимой
  // сделки видны через неё (entitySqlFor)
  const SORT_SELECT = {
    stage: () => ({ column: 's.name stage_name' }),
    pipeline: () => ({ column: 'p.name pipeline_name' }),
    owner: () => ({ column: 'su.name owner_name', join: 'LEFT JOIN users su ON su.id=d.owner_id' }),
    contact: req => ({
      column: `${searchNameSql(req, 'sc.name')} contact_name`,
      join: 'LEFT JOIN contacts sc ON sc.id=d.contact_id AND sc.deleted_at IS NULL',
    }),
    company: req => ({
      column: `${searchNameSql(req, 'sco.name')} company_name`,
      join: 'LEFT JOIN companies sco ON sco.id=d.company_id AND sco.deleted_at IS NULL',
    }),
  };
  // справочник причин отказа; сделка хранит причину текстом, id находим по названию без учёта регистра
  const lossReasons = () =>
    db.prepare('SELECT id,name,position,hidden,created_at FROM loss_reasons ORDER BY position,id').all();
  const lossReasonIds = () => new Map(lossReasons().map(r => [r.name.toLocaleLowerCase('ru'), r.id]));
  function leadsQuery(req) {
    const f = req.query.filter && typeof req.query.filter === 'object' ? req.query.filter : {};
    const q = { pipeline_id: 'any' },
      filter = {};
    const pipes = ids(f.pipeline_id);
    if (pipes.length) q.pipeline_id = pipes.join(',');
    const idList = ids(f.id);
    if (idList.length) q.ids = idList.join(',');
    if (withList(req).has('only_deleted')) q.deleted = '1';
    if (f.statuses && typeof f.statuses === 'object') {
      const stageIds = [];
      for (const pair of Object.values(f.statuses)) {
        if (!pair || typeof pair !== 'object') continue;
        const sid = Number(pair.status_id),
          pid = Number(pair.pipeline_id);
        if (Number.isSafeInteger(sid) && sid > 0) stageIds.push(sid);
        else if (Number.isSafeInteger(pid) && pid > 0)
          stageIds.push(
            ...db
              .prepare('SELECT id FROM stages WHERE pipeline_id=?')
              .all(pid)
              .map(s => s.id),
          );
      }
      if (Object.keys(f.statuses).length) filter.stageIds = stageIds.length ? stageIds : [0];
    }
    for (const [key, target] of [
      ['responsible_user_id', 'owners'],
      ['created_by', 'createdBy'],
      ['updated_by', 'updatedBy'],
    ]) {
      const list = ids(f[key]);
      if (list.length) filter[target] = list.map(String);
    }
    if (f.price && typeof f.price === 'object') {
      if (f.price.from != null && f.price.from !== '') filter.priceFrom = f.price.from;
      if (f.price.to != null && f.price.to !== '') filter.priceTo = f.price.to;
    }
    q.created_range = unixRange(f.created_at);
    q.updated_range = unixRange(f.updated_at);
    q.closed_range = unixRange(f.closed_at);
    const tags = strings(f.tags);
    if (tags.length) filter.tags = tags;
    const sources = strings(f.sources);
    if (sources.length) filter.sources = sources;
    if (f.custom_fields && typeof f.custom_fields === 'object' && !Array.isArray(f.custom_fields))
      filter.fields = Object.fromEntries(
        Object.entries(f.custom_fields).map(([id, v]) => [id, Array.isArray(v) ? v.map(String) : String(v)]),
      );
    if (['none', 'open', 'overdue'].includes(f.tasks)) filter.tasks = f.tasks;
    if (['open', 'won', 'lost', 'noTasks', 'overdue'].includes(f.preset)) filter.preset = f.preset;
    if (typeof f.name === 'string') filter.name = f.name;
    q.filter = filter;
    if (typeof req.query.query === 'string') q.q = req.query.query;
    const query = dealQuery(reader(req, q));
    if (query.error) return query;
    // контакт и компания — расширение today CRM: сделки, где контакт основной или привязан, и сделки компании
    const contacts = ids(f.contact_id),
      companies = ids(f.company_id);
    let where = query.where;
    if (contacts.length) {
      query.params.fContacts = JSON.stringify(contacts);
      where += ` AND (d.contact_id IN (SELECT value FROM json_each(@fContacts)) OR d.id IN (SELECT dc.deal_id FROM deal_contacts dc WHERE dc.contact_id IN (SELECT value FROM json_each(@fContacts))))`;
    }
    if (companies.length) {
      query.params.fCompanies = JSON.stringify(companies);
      where += ' AND d.company_id IN (SELECT value FROM json_each(@fCompanies))';
    }
    return { ...query, where };
  }
  function leadsOut(req, rows, w) {
    const dealIds = rows.map(r => r.id),
      now = Math.floor(Date.now() / 1000),
      reasonIds = lossReasonIds(),
      hours = workHours();
    const custom = customValues(req, 'deal', dealIds),
      history = historyFor(dealIds);
    const contacts = new Map();
    if (w.has('contacts') && dealIds.length) {
      for (const link of db
        .prepare(
          `SELECT dc.deal_id,dc.contact_id FROM deal_contacts dc JOIN contacts c ON c.id=dc.contact_id AND c.deleted_at IS NULL
        WHERE dc.deal_id IN (${placeholders(dealIds)}) ORDER BY dc.created_at`,
        )
        .all(...dealIds)) {
        if (!contacts.has(link.deal_id)) contacts.set(link.deal_id, []);
        contacts.get(link.deal_id).push(link.contact_id);
      }
    }
    return rows.map(r => {
      const spans = stageSpans(history.get(r.id) || [], now, hours),
        last = spans[spans.length - 1];
      const closedSpan = ['won', 'lost'].includes(r.kind) ? last : null;
      const lead = {
        id: r.id,
        name: r.name,
        price: r.price,
        responsible_user_id: r.owner_id,
        group_id: 0,
        status_id: r.stage_id,
        pipeline_id: r.pipeline_id,
        loss_reason_id: (r.loss_reason && reasonIds.get(r.loss_reason.trim().toLocaleLowerCase('ru'))) || null,
        loss_reason: r.loss_reason || null,
        created_by: r.created_by || 0,
        updated_by: r.updated_by || 0,
        created_at: toUnix(r.created_at),
        updated_at: toUnix(r.updated_at),
        closed_at: closedSpan ? closedSpan.entered_at : null,
        closest_task_at: toUnix(r.closest_task),
        is_deleted: false,
        status_kind: r.kind,
        source: r.source || null,
        description: r.description || null,
        status_entered_at: last ? last.entered_at : toUnix(r.created_at),
        custom_fields_values: custom.get(r.id) || null,
        score: null,
        account_id: 1,
        _links: { self: { href: `/api/v4/leads/${r.id}` } },
        _embedded: { tags: tagsOf(r.tags), companies: r.company_id ? [{ id: r.company_id }] : [] },
      };
      if (w.has('contacts')) {
        const list = contacts.get(r.id) || (r.contact_id ? [r.contact_id] : []);
        lead._embedded.contacts = list.map(id => ({
          id,
          is_main: id === r.contact_id || (list[0] === id && !list.includes(r.contact_id)),
        }));
      }
      if (w.has('loss_reason'))
        lead._embedded.loss_reason = r.loss_reason
          ? [{ id: lead.loss_reason_id, name: r.loss_reason, _links: { self: { href: '/api/v4/leads/loss_reasons' } } }]
          : [];
      if (w.has('stage_times')) {
        lead._embedded.stage_times = stageTotals(spans);
        lead._embedded.stage_path = spans;
      }
      return lead;
    });
  }
  app.get('/api/v4/leads', guard, READ, (req, res) => {
    const pg = paging(req, MAX_LIMIT);
    if (!pg) return res.status(400).json({ error: 'Проверьте пагинацию' });
    const query = leadsQuery(req);
    if (query.error) return res.status(400).json({ error: query.error });
    const order = req.query.order && typeof req.query.order === 'object' ? Object.entries(req.query.order)[0] : null;
    const dir = order?.[1] === 'desc' ? 'DESC' : 'ASC';
    // только свои ключи справочника: order[constructor] не должен находить функцию прототипа
    const screenSort = order && Object.hasOwn(LEAD_SORT, order[0]) ? LEAD_SORT[order[0]] : null;
    const orderSql = !order
      ? 'ORDER BY d.id'
      : ['id', 'created_at', 'updated_at'].includes(order[0])
        ? `ORDER BY d.${order[0]} ${dir}, d.id`
        : screenSort
          ? dealQuery(reader(req, { pipeline_id: 'any', sort: screenSort, dir: dir.toLowerCase() })).order
          : 'ORDER BY d.id';
    const sortColumn = screenSort && Object.hasOwn(SORT_SELECT, screenSort);
    const rows = db
      .prepare(
        `${sortColumn ? leadSelectWith(SORT_SELECT[screenSort](req)) : leadSelect} WHERE ${query.where} ${orderSql} LIMIT @limit OFFSET @offset`,
      )
      .all({ ...query.params, limit: pg.limit + 1, offset: (pg.page - 1) * pg.limit });
    const extra =
      String(req.query.with_total ?? '') === '1'
        ? { _total_items: db.prepare(`SELECT COUNT(*) n ${DEAL_LIGHT_FROM} WHERE ${query.where}`).get(query.params).n }
        : {};
    listResponse(
      req,
      res,
      'leads',
      leadsOut(req, presented(req, 'deal', rows.slice(0, pg.limit)), withList(req)),
      pg,
      rows.length > pg.limit,
      extra,
    );
  });
  app.get('/api/v4/leads/:id', guard, READ, (req, res, next) => {
    if (!/^\d+$/.test(req.params.id)) return next();
    const scope = dealScopeSql(req, 'd');
    const row = db
      .prepare(`${leadSelect} WHERE d.deleted_at IS NULL AND d.id=? AND ${scope.sql}`)
      .get(Number(req.params.id), scope.params);
    if (!row) return notFound(req, res, 'Сделка не найдена');
    const lead = leadsOut(req, presented(req, 'deal', [row]), withList(req))[0];
    // переписка сделки для агента: последние LEAD_COMMUNICATIONS строк, как лента карточки, и курсор
    // дальше — list_communications с before_id. Только у одной сделки: в списке сделок with=communications не читается
    if (withList(req).has('communications')) {
      // без see.notes переписки не видно: запроса нет
      const page = seeCommunications(req)
        ? commsRows(req, 'lead', { target: row.id }, LEAD_COMMUNICATIONS)
        : { items: [], next: null };
      lead._embedded.communications = page.items;
      lead.communications_next_before_id = page.next?.id ?? null;
    }
    res.json(lead);
  });

  function unsortedQuery(req) {
    const f = req.query.filter && typeof req.query.filter === 'object' ? req.query.filter : {};
    const q = {
      pipeline_id: ids(f.pipeline_id).length ? ids(f.pipeline_id).join(',') : 'any',
      state: typeof f.state === 'string' ? f.state : 'pending',
      created_range: unixRange(f.created_at),
      resolved_range: unixRange(f.resolved_at),
    };
    if (typeof f.source === 'string') q.source = f.source;
    if (typeof req.query.query === 'string') q.q = req.query.query;
    return inboxQuery(reader(req, q));
  }
  app.get('/api/v4/leads/unsorted', guard, READ, (req, res) => {
    const pg = paging(req, MAX_LIMIT);
    if (!pg) return res.status(400).json({ error: 'Проверьте пагинацию' });
    const query = unsortedQuery(req);
    if (query.error) return res.status(400).json({ error: query.error });
    const dir = req.query.order?.created_at === 'asc' ? 'ASC' : 'DESC';
    const rows = db
      .prepare(`SELECT l.* FROM inbox_leads l WHERE ${query.where} ORDER BY l.id ${dir} LIMIT @limit OFFSET @offset`)
      .all({ ...query.params, limit: pg.limit + 1, offset: (pg.page - 1) * pg.limit });
    const shown = presented(req, 'lead', rows.slice(0, pg.limit));
    const dealOf = shownId(
      req,
      'deal',
      shown.map(l => l.deal_id),
    );
    const items = shown.map(l => ({
      uid: String(l.id),
      id: l.id,
      source_uid: null,
      source_name: l.source || null,
      category: 'forms',
      pipeline_id: l.pipeline_id,
      status: l.status,
      suspicious: l.suspicious || null,
      repeats: l.repeats || 0,
      created_at: toUnix(l.created_at),
      created_by: l.created_by || 0,
      resolved_at: toUnix(l.resolved_at),
      resolved_by: l.resolved_by || 0,
      metadata: {
        title: l.title,
        contact_name: l.contact_name,
        company_name: l.company_name,
        phone: l.phone,
        email: l.email,
        website: l.website,
        message: l.message,
      },
      account_id: 1,
      _embedded: { leads: dealOf(l.deal_id) ? [{ id: l.deal_id }] : [], contacts: [], companies: [] },
    }));
    const extra = {
      _total_items: db.prepare(`SELECT COUNT(*) n FROM inbox_leads l WHERE ${query.where}`).get(query.params).n,
    };
    listResponse(req, res, 'unsorted', items, pg, rows.length > pg.limit, extra);
  });

  // ── расширение today CRM: журнал изменений сделок, контактов и компаний ─────────
  // Строки ленты карточки, как их видит человек. Отбор — server/history-query.js. filter[entity_type]=leads|contacts|companies, filter[entity_id][], filter[pipeline_id][],
  // filter[created_at][from|to], filter[created_by][] (0 — система), query — часть текста. Новые сверху.
  // история — часть примечаний (see.notes): строки видимых записей, телефоны и почты в тексте — по правам
  app.get(['/api/v4/today/history', '/api/v4/opencrm/history'], guard, NOTES, async (req, res, next) => {
    const pg = paging(req, MAX_LIMIT);
    if (!pg) return res.status(400).json({ error: 'Проверьте пагинацию' });
    const f = req.query.filter && typeof req.query.filter === 'object' ? req.query.filter : {};
    const entity =
      f.entity_type == null ? 'all' : { leads: 'deal', contacts: 'contact', companies: 'company' }[f.entity_type];
    if (!entity) return res.status(400).json({ error: 'filter[entity_type]: leads, contacts или companies' });
    const users = strings(f.created_by).filter(v => /^\d+$/.test(v));
    const query = historyQuery({
      entity,
      entity_ids: ids(f.entity_id).join(','),
      pipeline_id: ids(f.pipeline_id).join(','),
      created_range: unixRange(f.created_at),
      user_ids: users.join(','),
      q: typeof req.query.query === 'string' ? req.query.query : '',
      scope: {
        deal: dealScopeSql(req, 'd'),
        contact: entityScopeSql(req, 'contact', 'x'),
        company: entityScopeSql(req, 'company', 'x'),
      },
    });
    if (query.error) return res.status(400).json({ error: query.error });
    // обе выборки считаются в потоке отчётов (на боевом ядре у администратора ~12 с): основной поток не стоит
    let rows, total;
    try {
      [rows, [{ n: total }]] = await heavyRows(
        [
          {
            sql: `SELECT h.* ${query.from} WHERE ${query.where} ORDER BY h.created_at DESC,h.entity_type,h.id DESC LIMIT @limit OFFSET @offset`,
            args: [{ ...query.params, limit: pg.limit + 1, offset: (pg.page - 1) * pg.limit }],
          },
          { sql: `SELECT COUNT(*) n ${query.from} WHERE ${query.where}`, args: [query.params] },
        ],
        limitedView(req),
      );
    } catch (error) {
      return sendHeavyError(res, error, next);
    }
    const type = { deal: 'lead', contact: 'contact', company: 'company' };
    const items = presentAll(req, 'journal', rows.slice(0, pg.limit)).map(h => ({
      id: `${type[h.entity_type]}:${h.id}`,
      entity_type: type[h.entity_type],
      entity_id: h.entity_id,
      entity_name: h.entity_name,
      pipeline_id: h.pipeline_id,
      created_by: h.user_id || 0,
      created_at: toUnix(h.created_at),
      text: h.event,
    }));
    listResponse(req, res, 'history', items, pg, rows.length > pg.limit, { _total_items: total });
  });

  // ── расширение today CRM: подсчёт с группировкой ────────────────────────────────
  // GET /api/v4/today/aggregate?entity=leads|tasks|contacts|companies|unsorted&group_by[]=…&<те же filter и query,
  // что у списка этой сущности> — число записей (у сделок ещё сумма, средняя, наименьшая и наибольшая) по каждой
  // группе. До трёх группировок. Даты — по часовому поясу tz_offset в минутах (по умолчанию 180, Москва):
  // <поле>_day | _week (понедельник) | _month | _quarter | _year. tag — по тегам: сделка с тремя тегами входит
  // в три группы, поэтому сумма по группам может быть больше итога. Группы страницами (page, limit до 5000),
  // _total_groups — сколько групп всего, _total — итог по всему фильтру.
  const TIME_UNITS = ['day', 'week', 'month', 'quarter', 'year'];
  const AGGREGATES = {
    leads: {
      from: q => `${DEAL_LIGHT_FROM} WHERE ${q.where}`,
      query: req => leadsQuery(req),
      metrics:
        'COALESCE(SUM(COALESCE(d.price,0)),0) price_sum,AVG(COALESCE(d.price,0)) price_avg,MIN(COALESCE(d.price,0)) price_min,MAX(COALESCE(d.price,0)) price_max',
      tags: 'd.tags',
      dims: {
        status_id: 'd.stage_id',
        pipeline_id: 's.pipeline_id',
        status_kind: 's.kind',
        responsible_user_id: 'd.owner_id',
        created_by: 'COALESCE(d.created_by,0)',
        updated_by: 'COALESCE(d.updated_by,0)',
        source: "COALESCE(NULLIF(TRIM(d.source),''),'')",
        loss_reason: "COALESCE(NULLIF(TRIM(d.loss_reason),''),'')",
        company_id: 'd.company_id',
        contact_id: 'd.contact_id',
      },
      times: { created: 'd.created_at', updated: 'd.updated_at', closed: DEAL_CLOSED_AT },
      custom: id =>
        `(SELECT v.value FROM custom_field_values v JOIN custom_fields cf ON cf.id=v.field_id AND cf.entity_type='deal' WHERE v.entity_id=d.id AND v.field_id=${id})`,
    },
    tasks: {
      from: q => q.count.replace(/^SELECT COUNT\(\*\) n /, ''),
      query: req => tasksQuery(req),
      metrics: '',
      dims: {
        responsible_user_id: 't.owner_id',
        created_by: 'COALESCE(t.created_by,0)',
        task_type: "COALESCE(NULLIF(t.task_type,''),'Связаться')",
        is_completed: '(t.completed_at IS NOT NULL)',
        is_overdue: "(t.completed_at IS NULL AND t.due_at IS NOT NULL AND julianday(t.due_at)<julianday('now'))",
        is_important: '(COALESCE(t.important,0)<>0)',
        entity_type:
          "(CASE WHEN t.deal_id IS NOT NULL THEN 'leads' WHEN t.contact_id IS NOT NULL THEN 'contacts' WHEN t.company_id IS NOT NULL THEN 'companies' END)",
        lead_id: 't.deal_id',
        pipeline_id: 's.pipeline_id',
        status_id: 's.id',
      },
      times: { created: 't.created_at', complete_till: 't.due_at', completed: 't.completed_at' },
    },
    contacts: {
      from: q => `FROM contacts c WHERE ${q.where}`,
      query: req => entitiesQuery(req, 'contact'),
      metrics: '',
      tags: 'c.tags',
      dims: { responsible_user_id: 'c.owner_id', company_id: 'c.company_id' },
      times: { created: 'c.created_at' },
      custom: id =>
        `(SELECT v.value FROM custom_field_values v JOIN custom_fields cf ON cf.id=v.field_id AND cf.entity_type='contact' WHERE v.entity_id=c.id AND v.field_id=${id})`,
    },
    companies: {
      from: q => `FROM companies co WHERE ${q.where}`,
      query: req => entitiesQuery(req, 'company'),
      metrics: '',
      tags: 'co.tags',
      dims: { responsible_user_id: 'co.owner_id' },
      times: { created: 'co.created_at' },
      custom: id =>
        `(SELECT v.value FROM custom_field_values v JOIN custom_fields cf ON cf.id=v.field_id AND cf.entity_type='company' WHERE v.entity_id=co.id AND v.field_id=${id})`,
    },
    unsorted: {
      from: q => `FROM inbox_leads l WHERE ${q.where}`,
      query: req => unsortedQuery(req),
      metrics: '',
      dims: {
        pipeline_id: 'l.pipeline_id',
        status: 'l.status',
        source: "COALESCE(NULLIF(TRIM(l.source),''),'')",
        resolved_by: 'COALESCE(l.resolved_by,0)',
        lead_id: 'l.deal_id',
      },
      times: { created: 'l.created_at', resolved: 'l.resolved_at' },
    },
  };
  // задачи по личному ключу: сделка, контакт и компания — только видимые (dv, c, co из taskQuery, как в списке задач):
  // своя задача на чужой сделке идёт без номера сделки. Общему ключу — прежние столбцы
  const TASK_SEEN_DIMS = {
    lead_id: 'dv.id',
    entity_type:
      "(CASE WHEN dv.id IS NOT NULL THEN 'leads' WHEN c.id IS NOT NULL THEN 'contacts' WHEN co.id IS NOT NULL THEN 'companies' END)",
  };
  // то же для номеров чужих записей в других подсчётах: компания контакта, сделка заявки «Входящих» — только видимые.
  // → { dims, params }: params — параметры условий видимости, их добавляют к параметрам отбора
  const dimsOf = (req, entity, spec) => {
    if (!keyRequest(req)) return { dims: spec.dims, params: {} };
    if (entity === 'tasks') return { dims: { ...spec.dims, ...TASK_SEEN_DIMS }, params: {} };
    if (entity === 'contacts') {
      const seen = entityScopeSql(req, 'company', 'agco');
      const company = `(SELECT agco.id FROM companies agco WHERE agco.id=c.company_id AND ${seen.sql})`;
      return { dims: { ...spec.dims, company_id: company }, params: seen.params };
    }
    if (entity === 'unsorted') {
      const seen = dealScopeSql(req, 'agd');
      const deal = `(SELECT agd.id FROM deals agd WHERE agd.id=l.deal_id AND ${seen.sql})`;
      return { dims: { ...spec.dims, lead_id: deal }, params: seen.params };
    }
    return { dims: spec.dims, params: {} };
  };
  const timeBucket = (column, unit, tz) => {
    const local = `datetime(${column}, '${tz >= 0 ? '+' : ''}${tz} minutes')`;
    if (unit === 'day') return `strftime('%Y-%m-%d', ${local})`;
    if (unit === 'week') return `date(${local}, 'weekday 0', '-6 days')`;
    if (unit === 'month') return `strftime('%Y-%m', ${local})`;
    if (unit === 'quarter')
      return `(strftime('%Y', ${local}) || '-Q' || ((CAST(strftime('%m', ${local}) AS INTEGER) + 2) / 3))`;
    return `strftime('%Y', ${local})`;
  };
  // отбор — те же движки, что у списков, с видимостью читателя; своё поле, скрытое от роли, — не группировка
  app.get(['/api/v4/today/aggregate', '/api/v4/opencrm/aggregate'], guard, READ, (req, res) => {
    const spec = AGGREGATES[req.query.entity];
    if (!spec) return res.status(400).json({ error: 'entity: leads, tasks, contacts, companies или unsorted' });
    const page = Number(req.query.page ?? 1),
      limit = Number(req.query.limit ?? 500);
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1)
      return res.status(400).json({ error: 'Проверьте пагинацию' });
    const tz = req.query.tz_offset == null ? 180 : Number(req.query.tz_offset);
    if (!Number.isInteger(tz) || Math.abs(tz) > 840)
      return res.status(400).json({ error: 'tz_offset — минуты от UTC' });
    const groupBy = strings(req.query.group_by);
    if (groupBy.length > 3) return res.status(400).json({ error: 'Не больше трёх группировок' });
    const { dims: specDims, params: seenParams } = dimsOf(req, req.query.entity, spec);
    const dims = [];
    for (const name of groupBy) {
      const time = /^(.+)_(day|week|month|quarter|year)$/.exec(name);
      const custom = /^custom_field_(\d+)$/.exec(name);
      if (name === 'tag' && spec.tags) dims.push({ name, tag: true });
      else if (Object.hasOwn(specDims, name)) dims.push({ name, sql: specDims[name] });
      else if (time && spec.times[time[1]] && TIME_UNITS.includes(time[2]))
        dims.push({ name, sql: timeBucket(spec.times[time[1]], time[2], tz) });
      else if (custom && spec.custom && !fieldHiddenFor(req, Number(custom[1])))
        dims.push({ name, sql: spec.custom(Number(custom[1])) });
      else
        return res.status(400).json({
          error: `Нельзя группировать по ${name}`,
          group_by: [
            ...Object.keys(spec.dims),
            ...Object.keys(spec.times).map(t => `${t}_<${TIME_UNITS.join('|')}>`),
            ...(spec.tags ? ['tag'] : []),
            ...(spec.custom ? ['custom_field_<id>'] : []),
          ],
        });
    }
    const query = spec.query(req);
    if (query.error) return res.status(400).json({ error: query.error });
    if (query.params) Object.assign(query.params, seenParams);
    if (query.empty)
      return res.json({ _total: { count: 0 }, _total_groups: 0, _page: page, _embedded: { groups: [] } });
    const from = spec.from(query);
    const metricsSql = spec.metrics ? `,${spec.metrics}` : '';
    const total = db.prepare(`SELECT COUNT(*) count${metricsSql} ${from}`).get(query.params);
    const keyOf = row => Object.fromEntries(dims.map((d, i) => [d.name, row[`k${i}`]]));
    let groups;
    if (!dims.some(d => d.tag)) {
      const keys = dims.map((d, i) => `${d.sql} k${i}`);
      const sql = `SELECT ${keys.length ? keys.join(',') + ',' : ''}COUNT(*) count${metricsSql} ${from}${
        keys.length ? ` GROUP BY ${dims.map((_, i) => `k${i}`).join(',')}` : ''
      }`;
      const order = dims.length ? `ORDER BY ${dims.map((_, i) => `k${i}`).join(',')}` : '';
      const totalGroups = db.prepare(`SELECT COUNT(*) n FROM (${sql})`).get(query.params).n;
      const rows = db
        .prepare(`SELECT * FROM (${sql}) ${order} LIMIT @limit OFFSET @offset`)
        .all({ ...query.params, limit: Math.min(limit, 5000), offset: (page - 1) * Math.min(limit, 5000) });
      groups = { total: totalGroups, rows };
    } else {
      // теги хранятся строкой через запятую: раскладываем на сервере, одна сделка — в группе каждого своего тега
      const tagIndex = dims.findIndex(d => d.tag);
      const keys = dims.map((d, i) => (d.tag ? `${spec.tags} k${i}` : `${d.sql} k${i}`));
      const amount = req.query.entity === 'leads' ? ',COALESCE(d.price,0) amount' : '';
      const map = new Map();
      for (const row of db.prepare(`SELECT ${keys.join(',')}${amount} ${from}`).iterate(query.params)) {
        const seen = new Set();
        const tags = tagsOf(row[`k${tagIndex}`])
          .map(t => t.name)
          .filter(name => !seen.has(name.toLocaleLowerCase('ru')) && seen.add(name.toLocaleLowerCase('ru')));
        for (const tag of tags.length ? tags : ['']) {
          const values = dims.map((_, i) => (i === tagIndex ? tag : row[`k${i}`]));
          const id = JSON.stringify(values);
          let g = map.get(id);
          if (!g) {
            g = Object.fromEntries(values.map((v, i) => [`k${i}`, v]));
            Object.assign(g, { count: 0 }, amount ? { price_sum: 0, price_min: null, price_max: null } : {});
            map.set(id, g);
          }
          g.count += 1;
          if (amount) {
            g.price_sum += row.amount;
            g.price_min = g.price_min == null ? row.amount : Math.min(g.price_min, row.amount);
            g.price_max = g.price_max == null ? row.amount : Math.max(g.price_max, row.amount);
          }
        }
      }
      const cmp = (a, b) => (a == null ? (b == null ? 0 : -1) : b == null ? 1 : a < b ? -1 : a > b ? 1 : 0);
      const all = [...map.values()]
        .map(g => (amount ? { ...g, price_avg: g.price_sum / g.count } : g))
        .sort((a, b) => {
          for (let i = 0; i < dims.length; i++) {
            const c = cmp(a[`k${i}`], b[`k${i}`]);
            if (c) return c;
          }
          return 0;
        });
      const size = Math.min(limit, 5000);
      groups = { total: all.length, rows: all.slice((page - 1) * size, page * size) };
    }
    const size = Math.min(limit, 5000);
    const out = groups.rows.map(row => {
      const { count, price_sum, price_avg, price_min, price_max } = row;
      return {
        keys: keyOf(row),
        count,
        ...(req.query.entity === 'leads' ? { price_sum, price_avg, price_min, price_max } : {}),
      };
    });
    res.json({
      _page: page,
      _total_groups: groups.total,
      _has_more: page * size < groups.total,
      _total: total,
      tz_offset: tz,
      _embedded: { groups: out },
    });
  });

  const FIELD_TYPES = {
    sale_field_changed: "f.field='price'",
    entity_responsible_changed: "f.field='responsible'",
    name_field_changed: "f.field='name'",
    entity_tag_added: "f.field='tags' AND tags_diff(f.old_value,f.new_value)=1",
    entity_tag_deleted: "f.field='tags' AND tags_diff(f.new_value,f.old_value)=1",
    loss_reason_changed: "f.field='loss_reason'",
    entity_linked: "f.field IN ('contact','company') AND f.new_value IS NOT NULL",
    entity_unlinked: "f.field IN ('contact','company') AND f.old_value IS NOT NULL",
    lead_deleted: "f.field='deleted' AND f.new_value IS NOT NULL",
    lead_restored: "f.field='deleted' AND f.new_value IS NULL",
    custom_field_value_changed: "f.field LIKE 'custom:%'",
  };
  const STAGE_TYPES = ['lead_added', 'lead_status_changed'];
  // 1, если в after есть тег, которого не было в before (без учёта регистра)
  db.function('tags_diff', { deterministic: true }, tagsDiff);
  const customType = /^custom_field_(\d+)_value_changed$/;
  const tagNames = text => tagsOf(text).map(t => t.name);
  // linkId — номер контакта или компании в событии привязки: чужой (невидимый читателю) — пустой
  const fieldEvents = (row, reasonIds, fieldTypes, linkId = (_type, id) => id) => {
    const base = {
      entity_id: row.deal_id,
      entity_type: 'lead',
      created_by: row.user_id || 0,
      created_at: toUnix(row.created_at),
      account_id: 1,
    };
    const one = (suffix, type, before, after) => ({
      id: `fh${row.id}${suffix}`,
      type,
      ...base,
      value_before: before,
      value_after: after,
      _links: { self: { href: `/api/v4/events/fh${row.id}${suffix}` } },
    });
    const v = (value, wrap) => (value == null || value === '' ? [] : [wrap(value)]);
    switch (row.field) {
      case 'price':
        return [
          one(
            '',
            'sale_field_changed',
            v(row.old_value, x => ({ sale_field_value: { sale: Number(x) } })),
            v(row.new_value, x => ({ sale_field_value: { sale: Number(x) } })),
          ),
        ];
      case 'responsible':
        return [
          one(
            '',
            'entity_responsible_changed',
            v(row.old_value, x => ({ responsible_user: { id: Number(x) } })),
            v(row.new_value, x => ({ responsible_user: { id: Number(x) } })),
          ),
        ];
      case 'name':
        return [
          one(
            '',
            'name_field_changed',
            v(row.old_value, x => ({ name_field_value: { name: x } })),
            v(row.new_value, x => ({ name_field_value: { name: x } })),
          ),
        ];
      case 'loss_reason': {
        const reason = x => ({
          loss_reason: { id: reasonIds.get(String(x).trim().toLocaleLowerCase('ru')) || null, name: x },
        });
        return [one('', 'loss_reason_changed', v(row.old_value, reason), v(row.new_value, reason))];
      }
      case 'tags': {
        const before = tagNames(row.old_value),
          after = tagNames(row.new_value);
        const lower = list => new Set(list.map(t => t.toLocaleLowerCase('ru')));
        const had = lower(before),
          has = lower(after);
        const added = after.filter(t => !had.has(t.toLocaleLowerCase('ru'))),
          removed = before.filter(t => !has.has(t.toLocaleLowerCase('ru')));
        const tag = name => ({ tag: { id: null, name } });
        return [
          ...(added.length ? [one('a', 'entity_tag_added', [], added.map(tag))] : []),
          ...(removed.length ? [one('d', 'entity_tag_deleted', removed.map(tag), [])] : []),
        ];
      }
      case 'contact':
      case 'company': {
        const link = x => ({ link: { entity: { type: row.field, id: linkId(row.field, Number(x)) } } });
        return [
          ...(row.old_value != null ? [one('u', 'entity_unlinked', [link(row.old_value)], [])] : []),
          ...(row.new_value != null ? [one('l', 'entity_linked', [], [link(row.new_value)])] : []),
        ];
      }
      case 'deleted':
        return [one('', row.new_value != null ? 'lead_deleted' : 'lead_restored', [], [])];
      default: {
        const fieldId = Number(row.field.slice('custom:'.length));
        const field = fieldTypes.get(fieldId);
        const value = x => ({
          custom_field_value: { field_id: fieldId, field_type: field || null, enum_id: null, text: x },
        });
        return [one('', `custom_field_${fieldId}_value_changed`, v(row.old_value, value), v(row.new_value, value))];
      }
    }
  };
  // события сделок — история (see.notes), только видимых сделок
  app.get('/api/v4/events', guard, NOTES, async (req, res, next) => {
    const pg = paging(req, EVENTS_MAX_LIMIT);
    if (!pg) return res.status(400).json({ error: 'Проверьте пагинацию' });
    const f = req.query.filter || {};
    const entities = strings(f.entity);
    if (entities.length && !entities.some(e => ['lead', 'leads'].includes(e))) return res.status(204).end();
    const askedTypes = strings(f.type);
    const known = askedTypes.filter(t => STAGE_TYPES.includes(t) || FIELD_TYPES[t] || customType.test(t));
    if (askedTypes.length && !known.length) return res.status(204).end();
    const stageTypes = known.length ? known.filter(t => STAGE_TYPES.includes(t)) : STAGE_TYPES;
    const fieldConditions = known.length
      ? known
          .filter(t => !STAGE_TYPES.includes(t))
          .map(t => (customType.test(t) ? `f.field='custom:${Number(customType.exec(t)[1])}'` : FIELD_TYPES[t]))
      : ['1'];
    const wantType = type =>
      !known.length || known.includes(type) || (known.includes('custom_field_value_changed') && customType.test(type));

    // общие условия: сделка, автор, время, воронка (расширение today CRM: сделки, которые сейчас в этих воронках)
    const common = (alias, where, params) => {
      const entityIds = ids(f.entity_id);
      if (entityIds.length) {
        where.push(`${alias}.deal_id IN (${placeholders(entityIds)})`);
        params.push(...entityIds);
      }
      const authors = ids(f.created_by);
      if (authors.length) {
        where.push(`${alias}.user_id IN (${placeholders(authors)})`);
        params.push(...authors);
      }
      timeRange(f.created_at, `${alias}.created_at`, where, params);
      const pipes = ids(f.pipeline_id);
      if (pipes.length) {
        where.push(
          `${alias}.deal_id IN (SELECT d.id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id IN (${placeholders(pipes)}))`,
        );
        params.push(...pipes);
      }
    };
    const parts = [],
      params = [];
    const seen = dealScopeSql(req, 'd');
    let stageOnly = false;
    if (stageTypes.length) {
      const where = [],
        p = [];
      if (stageTypes.length === 1)
        where.push(stageTypes[0] === 'lead_added' ? 'h.from_stage_id IS NULL' : 'h.from_stage_id IS NOT NULL');
      common('h', where, p);
      // filter[value_after][leads_statuses][0][pipeline_id|status_id] и то же для value_before — только этапы
      for (const [side, prefix] of [
        ['value_after', 'to'],
        ['value_before', 'from'],
      ]) {
        const pairs =
          f[side]?.leads_statuses && typeof f[side].leads_statuses === 'object'
            ? Object.values(f[side].leads_statuses)
            : [];
        const or = [];
        for (const pair of pairs) {
          const sid = Number(pair?.status_id),
            pid = Number(pair?.pipeline_id);
          if (Number.isSafeInteger(sid) && sid > 0) {
            or.push(`h.${prefix}_stage_id=?`);
            p.push(sid);
          } else if (Number.isSafeInteger(pid) && pid > 0) {
            or.push(`h.${prefix}_pipeline_id=?`);
            p.push(pid);
          }
        }
        if (or.length) {
          where.push(`(${or.join(' OR ')})`);
          stageOnly = true;
        }
      }
      parts.push(`SELECT 'sh' src, h.id, h.deal_id, h.user_id, h.created_at, h.from_pipeline_id, h.from_stage_id, h.from_stage_name,
        h.to_pipeline_id, h.to_stage_id, h.to_stage_name, NULL field, NULL old_value, NULL new_value
        FROM deal_stage_history h JOIN deals d ON d.id=h.deal_id AND d.deleted_at IS NULL AND ${seen.sql}
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`);
      params.push(...p);
    }
    if (fieldConditions.length && !stageOnly) {
      const where = [`(${fieldConditions.join(' OR ')})`],
        p = [];
      common('f', where, p);
      // удаление видно и у сделок в корзине; остальные правки — только у живых сделок
      parts.push(`SELECT 'fh' src, f.id, f.deal_id, f.user_id, f.created_at, NULL, NULL, NULL, NULL, NULL, NULL, f.field, f.old_value, f.new_value
        FROM deal_field_history f JOIN deals d ON d.id=f.deal_id AND (d.deleted_at IS NULL OR f.field='deleted') AND ${seen.sql}
        WHERE ${where.join(' AND ')}`);
      params.push(...p);
    }
    if (!parts.length) return res.status(204).end();
    const asc = req.query.order && typeof req.query.order === 'object' && Object.values(req.query.order)[0] === 'asc';
    const dir = asc ? 'ASC' : 'DESC';
    // выборка идёт в потоке отчётов: объединение журналов всей базы у администратора занимало основной поток на секунды
    let rows;
    try {
      [rows] = await heavyRows(
        [
          {
            sql: `SELECT * FROM (${parts.join(' UNION ALL ')}) ORDER BY created_at ${dir}, src ${dir}, id ${dir} LIMIT ? OFFSET ?`,
            args: [...params, pg.limit + 1, (pg.page - 1) * pg.limit, seen.params],
          },
        ],
        limitedView(req),
      );
    } catch (error) {
      return sendHeavyError(res, error, next);
    }
    const reasonIds = lossReasonIds(),
      fieldTypes = new Map(
        db
          .prepare("SELECT id,field_type FROM custom_fields WHERE entity_type='deal'")
          .all()
          .map(x => [x.id, x.field_type]),
      );
    const page = rows.slice(0, pg.limit);
    const linked = kind =>
      page.filter(h => h.src === 'fh' && h.field === kind).flatMap(h => [h.old_value, h.new_value]);
    const shownLink = {
      contact: shownId(req, 'contact', linked('contact')),
      company: shownId(req, 'company', linked('company')),
    };
    const linkId = (type, id) => shownLink[type](id);
    const items = page.flatMap(h =>
      h.src === 'fh'
        ? fieldEvents(h, reasonIds, fieldTypes, linkId).filter(e => wantType(e.type))
        : [
            {
              id: `sh${h.id}`,
              type: h.from_stage_id == null ? 'lead_added' : 'lead_status_changed',
              entity_id: h.deal_id,
              entity_type: 'lead',
              created_by: h.user_id || 0,
              created_at: toUnix(h.created_at),
              account_id: 1,
              value_after: [
                { lead_status: { id: h.to_stage_id, pipeline_id: h.to_pipeline_id, name: h.to_stage_name } },
              ],
              value_before:
                h.from_stage_id == null
                  ? []
                  : [
                      {
                        lead_status: { id: h.from_stage_id, pipeline_id: h.from_pipeline_id, name: h.from_stage_name },
                      },
                    ],
              _links: { self: { href: `/api/v4/events/sh${h.id}` } },
            },
          ],
    );
    listResponse(req, res, 'events', items, pg, rows.length > pg.limit);
  });

  const NOTE_SOURCES = {
    leads: { entity: 'deal', table: 'deals' },
    contacts: { entity: 'contact', table: 'contacts' },
    companies: { entity: 'company', table: 'companies' },
  };
  const filesOf = rows => {
    const wanted = new Set();
    const lists = rows.map(row => {
      const list = parseJsonList(row.attachments_json).filter(id => Number.isSafeInteger(id));
      list.forEach(id => wanted.add(id));
      return list;
    });
    const files = wanted.size
      ? new Map(
          db
            .prepare(
              `SELECT id,filename,byte_size,mime_type FROM attachments WHERE id IN (${placeholders([...wanted])})`,
            )
            .all(...wanted)
            .map(f => [f.id, { id: f.id, original_name: f.filename, file_size: f.byte_size, mime_type: f.mime_type }]),
        )
      : new Map();
    return lists.map(list => list.map(id => files.get(id)).filter(Boolean));
  };
  // примечания, переписка и файлы видимых записей (see.notes — правило маршрута, see.files и контактные данные — present);
  // примечания чужой записи по номеру — как несуществующей
  function entityNotes(req, res, path, onlyId) {
    const { entity, table } = NOTE_SOURCES[path];
    const pg = paging(req, MAX_LIMIT);
    if (!pg) return res.status(400).json({ error: 'Проверьте пагинацию' });
    if (onlyId && keyRequest(req) && !seeRecord(req, entity, onlyId)) return notFound(req, res, 'Запись не найдена');
    const seen = entity === 'deal' ? dealScopeSql(req, 'e') : entityScopeSql(req, entity, 'e');
    const f = req.query.filter || {};
    const entityIds = onlyId ? [onlyId] : ids(f.entity_id);
    const types = new Set(strings(f.note_type));
    const want = t => !types.size || types.has(t);
    // каждая часть объединения получает свои условия: колонка записи и времени у таблиц разная
    const conditions = column => {
      const where = ['e.deleted_at IS NULL', seen.sql],
        params = [];
      if (entityIds.length) {
        where.push(`${column} IN (${placeholders(entityIds)})`);
        params.push(...entityIds);
      }
      timeRange(f.updated_at || f.created_at, 'x.created_at', where, params);
      return { sql: where.join(' AND '), params };
    };
    const parts = [],
      unionParams = [];
    if (want('common')) {
      if (entity === 'deal') {
        const c = conditions('x.deal_id');
        parts.push(`SELECT x.id, x.deal_id entity_id, x.user_id, x.created_at, 'common' note_type, x.body, NULL subject, x.attachments_json, x.pinned flag
          FROM notes x JOIN deals e ON e.id=x.deal_id WHERE ${c.sql}`);
        unionParams.push(...c.params);
      } else {
        const c = conditions('x.entity_id');
        parts.push(`SELECT x.id, x.entity_id, x.user_id, x.created_at, 'common' note_type, x.body, NULL subject, NULL attachments_json, 0 flag
          FROM entity_notes x JOIN ${table} e ON e.id=x.entity_id WHERE x.entity_type='${entity}' AND ${c.sql}`);
        unionParams.push(...c.params);
      }
    }
    const commTypes =
      entity === 'deal'
        ? ['call_in', 'call_out', 'message_in', 'message_out', 'email_in', 'email_out'].filter(want)
        : [];
    if (commTypes.length) {
      const kindSql = `CASE x.kind WHEN 'call' THEN 'call_' WHEN 'email' THEN 'email_' ELSE 'message_' END || CASE x.direction WHEN 'incoming' THEN 'in' ELSE 'out' END`;
      const c = conditions('x.deal_id');
      parts.push(`SELECT x.id+${COMM_NOTE_OFFSET}, x.deal_id, x.user_id, x.created_at, ${kindSql} note_type,
        x.body, x.subject, x.attachments_json, x.important flag FROM deal_communications x JOIN deals e ON e.id=x.deal_id
        WHERE ${c.sql} AND (${kindSql}) IN (${placeholders(commTypes)})`);
      unionParams.push(...c.params, ...commTypes);
    }
    if (want('attachment')) {
      const c = conditions('x.entity_id');
      parts.push(`SELECT x.id+${FILE_NOTE_OFFSET}, x.entity_id, x.user_id, x.created_at, 'attachment' note_type, x.filename body, x.byte_size subject, NULL attachments_json, 0 flag
        FROM attachments x JOIN ${table} e ON e.id=x.entity_id WHERE x.entity_type='${entity}' AND ${c.sql}`);
      unionParams.push(...c.params);
    }
    if (!parts.length) return res.status(204).end();
    const rows = db
      .prepare(`SELECT * FROM (${parts.join(' UNION ALL ')}) ORDER BY created_at, 1 LIMIT ? OFFSET ?`)
      .all(...unionParams, pg.limit + 1, (pg.page - 1) * pg.limit, seen.params);
    // строки по виду (примечание, переписка, файл) — через present с доступом читателя; столбцы названы, как у present:
    // body, subject, attachments_json (у файла — имя и размер)
    const noteKind = n =>
      n.note_type === 'common' ? 'note' : n.note_type === 'attachment' ? 'attachment' : 'communication';
    const page = rows
        .slice(0, pg.limit)
        .map(n => present(req, noteKind(n), n))
        .filter(n => n !== null),
      files = filesOf(page);
    const items = page.map((n, i) => {
      const ts = toUnix(n.created_at);
      const note = {
        id: n.id,
        entity_id: n.entity_id,
        created_by: n.user_id || 0,
        updated_by: n.user_id || 0,
        created_at: ts,
        updated_at: ts,
        responsible_user_id: n.user_id || 0,
        group_id: 0,
        note_type: n.note_type,
        params: { text: n.body },
        account_id: 1,
      };
      if (n.note_type === 'attachment') note.params = { text: '', original_name: n.body, file_size: n.subject };
      else {
        if (n.subject) note.params.subject = n.subject;
        if (files[i].length) note.params.attachments = files[i];
        if (n.note_type === 'common' && entity === 'deal') note.is_pinned = !!n.flag;
        else if (n.note_type !== 'common') note.is_important = !!n.flag;
      }
      return note;
    });
    listResponse(req, res, 'notes', items, pg, rows.length > pg.limit);
  }
  for (const path of Object.keys(NOTE_SOURCES)) {
    app.get(`/api/v4/${path}/notes`, guard, NOTES, (req, res) => entityNotes(req, res, path, null));
    app.get(`/api/v4/${path}/:id/notes`, guard, NOTES, (req, res, next) =>
      /^\d+$/.test(req.params.id) ? entityNotes(req, res, path, Number(req.params.id)) : next(),
    );
  }

  // ── расширение today CRM: звонки, сообщения и письма ───────────
  // Только чтение: агент (list_communications, get_lead with=communications) и ключи API. Отбор — одна запись:
  // filter[lead_id] (сделка), filter[contact_id] (контакт), filter[unsorted_id] (заявка «Входящих»); чужая
  // и несуществующая — одинаково 404. Без записи — за период: filter[created_at][from] обязателен, [to] по желанию.
  // filter[kind]=call|message|email. Новые сверху, страницы — before_id (номер последней строки прошлой страницы)
  // и limit до COMMS_LIMIT; следующая — _links.next и _page.next_before_id. Запросы — server/comms/list.js, видимость
  // строк — policy.js (commsScopeSql), скрытие — present.js: see.notes — правило маршрута, собеседник и телефоны в тексте
  // без see.contact_details — «скрыто», файлы без see.files — пусто. Адрес записи звонка, ссылки сервиса и ключ
  // разговора не отдаются никому: только has_recording и имена файлов
  function commsOut(req, rows) {
    const shown = presented(req, 'communication', rows);
    const files = filesOf(shown);
    const contactOf = shownId(
      req,
      'contact',
      shown.map(r => r.contact_id),
    );
    return shown.map((r, i) => ({
      id: r.id,
      kind: r.kind,
      direction: r.direction,
      channel: r.channel || null,
      status: r.status || null,
      created_at: toUnix(r.created_at),
      duration_sec: r.duration_sec ?? null,
      subject: r.subject || null,
      text: r.body,
      peer: r.peer || null,
      error: r.error_text || null,
      has_recording: r.has_recording === true,
      files: [
        ...(r.external_files || []).map(f => ({ name: f.name, mime: f.mime, size: f.size })),
        ...files[i].map(f => ({ name: f.original_name, mime: f.mime_type, size: f.file_size })),
      ],
      is_important: !!r.important,
      created_by: r.user_id || 0,
      reply_to_id: r.reply_to_id || null,
      seen_at: toUnix(r.seen_at),
      integration_name: r.link_name || null,
      lead_id: r.deal_id || null,
      unsorted_id: r.inbox_lead_id || null,
      contact_id: (r.contact_id && contactOf(r.contact_id)) || null,
    }));
  }
  // страница строк: q — { target, before, at, from, to, kind } (только заданное), видимость записи проверена до вызова.
  // Ответ — { items, next }: next — курсор следующей страницы { id, at } или null. За период — scanPeriod: не больше
  // COMMS_SCAN прочитанных строк, курсор бывает и у пустой страницы. Строки, которые present убрал целиком (без
  // see.notes), курсора не дают
  function commsRows(req, mode, q, limit) {
    if (mode === 'period') {
      const page = scanPeriod(db, commsScopeSql(req, 'c'), q, limit);
      return { items: commsOut(req, page.rows), next: page.next };
    }
    const scope = commsByTime(mode) ? commsScopeSql(req, 'c') : null;
    const { sql, params } = commsListSql(mode, { from: !!q.from, to: !!q.to, kind: !!q.kind }, scope);
    const values = { ...params, before: q.before ?? Number.MAX_SAFE_INTEGER, limit: limit + 1 };
    for (const key of ['target', 'from', 'to', 'kind']) if (q[key] != null) values[key] = q[key];
    if (commsByTime(mode)) values.at = q.at ?? '9999-12-31 23:59:59';
    const rows = db.prepare(sql).all(values);
    const more = rows.length > limit;
    if (more) rows.pop();
    const items = commsOut(req, rows);
    const end = rows.at(-1);
    return { items, next: more && items.length ? { id: end.id, at: end.created_at } : null };
  }
  const COMMS_TARGETS = [
    ['lead', 'lead_id'],
    ['contact', 'contact_id'],
    ['unsorted', 'unsorted_id'],
  ];
  const oneId = raw =>
    typeof raw === 'string' && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
  app.get(['/api/v4/today/communications', '/api/v4/opencrm/communications'], guard, NOTES, (req, res) => {
    const f = req.query.filter && typeof req.query.filter === 'object' ? req.query.filter : {};
    const given = COMMS_TARGETS.filter(([, key]) => f[key] != null);
    if (given.length > 1)
      return res
        .status(400)
        .json({ error: 'Укажите что-то одно: filter[lead_id], filter[contact_id] или filter[unsorted_id]' });
    const [mode, key] = given[0] ?? ['period', null];
    const q = {};
    if (key) {
      q.target = oneId(f[key]);
      if (!q.target) return res.status(400).json({ error: `Проверьте filter[${key}]` });
    }
    const range = f.created_at && typeof f.created_at === 'object' ? f.created_at : {};
    if (f.created_at != null && typeof f.created_at !== 'object')
      return res.status(400).json({ error: 'Проверьте filter[created_at]: from и to' });
    for (const edge of ['from', 'to'])
      if (range[edge] != null) {
        q[edge] = fromUnix(range[edge]);
        if (!q[edge]) return res.status(400).json({ error: `Проверьте filter[created_at][${edge}]` });
      }
    if (mode === 'period') {
      if (!q.from)
        return res.status(400).json({
          error: 'Укажите filter[lead_id], filter[contact_id], filter[unsorted_id] или filter[created_at][from]',
        });
      // период — не длиннее COMMS_MAX_DAYS; конец по умолчанию — сейчас
      const end = range.to != null ? Number(range.to) : Math.floor(Date.now() / 1000);
      q.to ??= fromUnix(end);
      if (Number(range.from) > end) return res.status(400).json({ error: 'Проверьте период: начало позже конца' });
      if (end - Number(range.from) > COMMS_MAX_DAYS * 86400)
        return res.status(400).json({
          error: `Период — не длиннее ${COMMS_MAX_DAYS} дня: сузьте filter[created_at][from] и [to]`,
        });
    }
    if (f.kind != null) {
      if (!COMMS_KINDS.includes(f.kind))
        return res.status(400).json({ error: 'filter[kind]: call, message или email' });
      q.kind = f.kind;
    }
    // следующая страница: cursor из _page.next_cursor (непрозрачный, server/comms/cursor.js) или before_id своей строки
    const context = `${mode}:${q.target ?? 0}`;
    if (req.query.cursor != null && req.query.before_id != null)
      return res.status(400).json({ error: 'Укажите что-то одно: cursor или before_id' });
    if (req.query.cursor != null) {
      const opened = openCursor(db, context, req.query.cursor);
      if (!opened)
        return res
          .status(400)
          .json({ error: 'Проверьте cursor: передайте _page.next_cursor прошлого ответа как есть, с тем же отбором' });
      q.before = opened.id;
      if (commsByTime(mode)) q.at = opened.at;
      if (commsByTime(mode) && !q.at) return res.status(400).json({ error: 'Проверьте cursor' });
    }
    if (req.query.before_id != null) {
      q.before = oneId(req.query.before_id);
      if (!q.before) return res.status(400).json({ error: 'Проверьте курсор before_id' });
    }
    const asked = req.query.limit == null ? COMMS_DEFAULT : oneId(req.query.limit);
    if (!asked) return res.status(400).json({ error: 'Проверьте limit' });
    const limit = Math.min(COMMS_LIMIT, asked);
    // одна запись — видна ли она; чужая и несуществующая отвечают одинаково
    if (mode === 'lead' && !seeDeal(req, q.target)) return notFound(req, res, 'Сделка не найдена');
    if (mode === 'unsorted' && !seeInboxComms(req, q.target)) return notFound(req, res, 'Заявка не найдена');
    if (mode === 'contact' && !seeRecord(req, 'contact', q.target)) return notFound(req, res, 'Контакт не найден');
    // по контакту и за период страница идёт по времени: у before_id время берётся только у видимой строки того же
    // отбора — время чужой строки по её номеру не узнать
    if (q.before && commsByTime(mode) && !q.at) {
      const scope = commsScopeSql(req, 'c');
      const cursor = db
        .prepare(`${COMMS_CURSOR_SQL} AND ${commsTargetSql(mode)} AND ${scope.sql}`)
        .get({ ...scope.params, before: q.before, ...(q.target ? { target: q.target } : {}) });
      if (!cursor)
        return res.status(400).json({
          error:
            'Проверьте before_id: подходит только номер своей строки; следующая страница — cursor из _page.next_cursor',
        });
      q.at = cursor.created_at;
    }
    const page = commsRows(req, mode, q, limit);
    // пусто и дальше ничего — 204; за период страница бывает пустой, но с курсором: чтение упёрлось в предел
    if (!page.items.length && !page.next) return res.status(204).end();
    // курсор — всегда непрозрачный; номер последней строки — только там, где она своя: за период чтение упирается
    // в предел и на чужой строке
    const nextCursor = page.next ? sealCursor(db, context, page.next) : null;
    const nextId = page.next && mode !== 'period' ? page.next.id : null;
    const at = req.originalUrl.indexOf('?');
    const path = at >= 0 ? req.originalUrl.slice(0, at) : req.originalUrl;
    const query = new URLSearchParams(at >= 0 ? req.originalUrl.slice(at + 1) : '');
    const self = { href: `${path}?${query}` };
    const _links = { self };
    if (page.next) {
      query.delete('before_id');
      query.set('cursor', nextCursor);
      query.set('limit', String(limit));
      _links.next = { href: `${path}?${query}` };
    }
    res.json({
      _page: { limit, next_cursor: nextCursor, next_before_id: nextId },
      _links,
      _embedded: { communications: page.items },
    });
  });

  // ── задачи ──────────────────────────────────────────────────────────────────
  // Задачи отбирает тот же двигатель, что и экран задач (server/task-query.js): задачи удалённых сделок, контактов
  // и компаний не видны и тут. Расширения today CRM, как фильтры экрана: filter[state]=open|overdue|done|all,
  // filter[task_type][], filter[pipeline_id][], filter[status_id], filter[is_important]=1, filter[created_by][],
  // filter[complete_till][from|to], filter[completed_at][from|to], query — поиск по задаче, сделке, контакту,
  // компании, ответственному; with=only_deleted — задачи в корзине
  function tasksQuery(req) {
    const f = req.query.filter && typeof req.query.filter === 'object' ? req.query.filter : {};
    const q = {};
    const completed = f.is_completed == null ? null : String(f.is_completed) === '1' || f.is_completed === 'true';
    q.state = withList(req).has('only_deleted')
      ? 'deleted'
      : ['open', 'overdue', 'done', 'all'].includes(f.state)
        ? f.state
        : completed === null
          ? 'all'
          : completed
            ? 'done'
            : 'open';
    const entity = { leads: 'deal', contacts: 'contact', companies: 'company' }[f.entity_type];
    if (f.entity_type != null && !entity) return { empty: true };
    if (entity) q.entity = entity;
    const entityIds = ids(f.entity_id);
    if (entityIds.length) q[`${entity || 'deal'}_ids`] = entityIds.join(',');
    const idList = ids(f.id);
    if (idList.length) q.ids = idList.join(',');
    const join = list => list.join(',');
    if (ids(f.responsible_user_id).length) q.owners = join(ids(f.responsible_user_id));
    if (ids(f.created_by).length) q.authors = join(ids(f.created_by));
    if (ids(f.pipeline_id).length) q.pipelines = join(ids(f.pipeline_id));
    if (ids(f.status_id).length) q.stage = String(ids(f.status_id)[0]);
    const types = strings(f.task_type);
    if (types.length) q.types = types.join(',');
    if (String(f.is_important) === '1' || f.is_important === 'true') q.important = '1';
    const created = unixRange(f.updated_at || f.created_at);
    if (created) q.created_range = created;
    const done = unixRange(f.completed_at);
    if (done) q.completed_range = done;
    const due = unixRange(f.complete_till);
    if (due) q.due = due;
    if (typeof req.query.query === 'string') q.q = req.query.query;
    return taskQuery(reader(req, q));
  }
  app.get('/api/v4/tasks', guard, READ, (req, res) => {
    const pg = paging(req, MAX_LIMIT);
    if (!pg) return res.status(400).json({ error: 'Проверьте пагинацию' });
    const query = tasksQuery(req);
    if (query.empty) return res.status(204).end();
    const typeIds = new Map(taskTypes().map(t => [t.name, t.id]));
    const rows = db
      .prepare(`${query.select} ORDER BY t.id LIMIT @limit OFFSET @offset`)
      .all({ ...query.params, limit: pg.limit + 1, offset: (pg.page - 1) * pg.limit });
    const extra =
      String(req.query.with_total ?? '') === '1' ? { _total_items: db.prepare(query.count).get(query.params).n } : {};
    const page = rows.slice(0, pg.limit);
    // with=checklist — пункты задач страницы одним запросом, тем же читателем, что у задач (reader, presented)
    const checklists = withList(req).has('checklist') ? taskChecklists(reader(req, {}), page) : null;
    const items = presented(req, 'task', page).map(t => {
      const [entity_type, entity_id] = t.deal_id
        ? ['leads', t.deal_id]
        : t.contact_id
          ? ['contacts', t.contact_id]
          : t.company_id
            ? ['companies', t.company_id]
            : [null, null];
      return {
        id: t.id,
        created_by: t.created_by || 0,
        updated_by: t.created_by || 0,
        created_at: toUnix(t.created_at),
        updated_at: toUnix(t.completed_at || t.created_at),
        responsible_user_id: t.owner_id,
        group_id: 0,
        entity_id,
        entity_type,
        duration: (t.duration_minutes || 0) * 60,
        is_completed: !!t.completed_at,
        task_type_id: typeIds.get(t.task_type) || 1,
        task_type_name: t.task_type,
        text: t.title,
        result: t.completed_at ? { text: t.completion_result || '' } : [],
        complete_till: toUnix(t.due_at),
        completed_at: toUnix(t.completed_at),
        all_day: !!t.all_day,
        is_important: !!t.important,
        account_id: 1,
        ...(checklists && { _embedded: { checklist: checklists.get(t.id) } }),
      };
    });
    listResponse(req, res, 'tasks', items, pg, rows.length > pg.limit, extra);
  });

  // ── контакты и компании ─────────────────────────────────────────────────────
  // почта записи — до трёх значений EMAIL («Почта», «Почта 2», «Почта 3»); в «Почте 3» может лежать список через запятую
  const mails = r =>
    multi(
      'EMAIL',
      'Email',
      [r.email, r.email2, r.email3].flatMap(value => String(value || '').split(/[\s,;]+/)).filter(Boolean),
    );
  const multi = (code, name, value) => {
    const list = [].concat(value || []).filter(Boolean);
    return list.length
      ? [
          {
            field_id: null,
            field_name: name,
            field_code: code,
            field_type: 'multitext',
            values: list.map(item => ({ value: item, enum_code: 'WORK' })),
          },
        ]
      : [];
  };
  const phones = (mobile, work) =>
    mobile || work
      ? [
          {
            field_id: null,
            field_name: 'Телефон',
            field_code: 'PHONE',
            field_type: 'multitext',
            values: [
              ...(mobile ? [{ value: mobile, enum_code: 'MOB' }] : []),
              ...(work ? [{ value: work, enum_code: 'WORK' }] : []),
            ],
          },
        ]
      : [];
  const single = (code, name, type, value) =>
    value ? [{ field_id: null, field_name: name, field_code: code, field_type: type, values: [{ value }] }] : [];
  function entitiesQuery(req, entity) {
    const f = req.query.filter && typeof req.query.filter === 'object' ? req.query.filter : {};
    const q = {};
    if (ids(f.id).length) q.ids = ids(f.id).join(',');
    if (strings(f.responsible_user_id).includes('unassigned')) q.owner = 'unassigned';
    else if (ids(f.responsible_user_id).length) q.owners = ids(f.responsible_user_id).join(',');
    if (strings(f.tags).length) q.tags = strings(f.tags).join(',');
    if (typeof f.preset === 'string') q.preset = f.preset;
    const created = unixRange(f.created_at);
    if (created) q.created_range = created;
    if (typeof req.query.query === 'string') q.q = req.query.query.slice(0, 200);
    if (withList(req).has('only_deleted')) q.deleted = '1';
    return entityQuery(entity, reader(req, q));
  }
  function entityList(path, table, entity) {
    const out = (req, rows, w) => {
      const entityIds = rows.map(r => r.id),
        custom = customValues(req, entity, entityIds);
      const companyOf =
        entity === 'contact'
          ? shownId(
              req,
              'company',
              rows.map(r => r.company_id),
            )
          : id => id;
      const leads = new Map();
      if (w.has('leads') && entityIds.length) {
        // сделки записи — только видимые читателю
        const seen = dealScopeSql(req, 'd');
        const sql =
          entity === 'contact'
            ? `SELECT dc.contact_id eid, dc.deal_id id FROM deal_contacts dc JOIN deals d ON d.id=dc.deal_id AND d.deleted_at IS NULL AND ${seen.sql} WHERE dc.contact_id IN (${placeholders(entityIds)})`
            : `SELECT d.company_id eid, d.id FROM deals d WHERE d.deleted_at IS NULL AND ${seen.sql} AND d.company_id IN (${placeholders(entityIds)})`;
        for (const r of db.prepare(sql).all(...entityIds, seen.params)) {
          if (!leads.has(r.eid)) leads.set(r.eid, []);
          leads.get(r.eid).push({ id: r.id });
        }
      }
      return rows.map(r => {
        const base =
          entity === 'contact'
            ? [...single('POSITION', 'Должность', 'text', r.position), ...phones(r.phone, r.work_phone), ...mails(r)]
            : [
                ...multi('PHONE', 'Телефон', r.phone),
                ...mails(r),
                ...single('WEB', 'Web', 'url', r.website),
                ...single('ADDRESS', 'Адрес', 'textarea', r.address),
              ];
        const fields = [...base, ...single(null, 'Примечание', 'text', r.notes), ...(custom.get(r.id) || [])];
        const item = {
          id: r.id,
          name: r.name,
          responsible_user_id: r.owner_id,
          group_id: 0,
          created_by: 0,
          updated_by: 0,
          created_at: toUnix(r.created_at),
          updated_at: toUnix(r.created_at),
          is_deleted: false,
          custom_fields_values: fields.length ? fields : null,
          account_id: 1,
          _embedded: { tags: tagsOf(r.tags) },
        };
        if (entity === 'contact') {
          item.first_name = r.first_name ?? '';
          item.last_name = r.last_name ?? '';
          item._embedded.companies = companyOf(r.company_id) ? [{ id: r.company_id }] : [];
        }
        if (w.has('leads')) item._embedded.leads = leads.get(r.id) || [];
        return item;
      });
    };
    // Отбор — общий двигатель server/entity-query.js, тот же у списка «Контакты и компании» и выбора записи.
    // Расширения today CRM, как фильтры экрана: filter[tags][], filter[preset]=no_tasks|overdue|no_deals,
    // filter[responsible_user_id]=unassigned; query — поиск как на экране; with=only_deleted — корзина
    app.get(`/api/v4/${path}`, guard, READ, (req, res) => {
      const pg = paging(req, MAX_LIMIT);
      if (!pg) return res.status(400).json({ error: 'Проверьте пагинацию' });
      const query = entitiesQuery(req, entity);
      if (query.error) return res.status(400).json({ error: query.error });
      const [, a] = ENTITY_TABLES[entity];
      const rows = db
        .prepare(`SELECT ${a}.* FROM ${table} ${a} WHERE ${query.where} ORDER BY ${a}.id LIMIT @limit OFFSET @offset`)
        .all({ ...query.params, limit: pg.limit + 1, offset: (pg.page - 1) * pg.limit });
      const extra =
        String(req.query.with_total ?? '') === '1'
          ? {
              _total_items: db.prepare(`SELECT COUNT(*) n FROM ${table} ${a} WHERE ${query.where}`).get(query.params).n,
            }
          : {};
      listResponse(
        req,
        res,
        path,
        out(req, presented(req, entity, rows.slice(0, pg.limit)), withList(req)),
        pg,
        rows.length > pg.limit,
        extra,
      );
    });
    app.get(`/api/v4/${path}/:id`, guard, READ, (req, res, next) => {
      if (!/^\d+$/.test(req.params.id)) return next();
      const scope = entityScopeSql(req, entity, 'x');
      const row = db
        .prepare(`SELECT x.* FROM ${table} x WHERE x.deleted_at IS NULL AND x.id=? AND ${scope.sql}`)
        .get(Number(req.params.id), scope.params);
      if (!row) return notFound(req, res, entity === 'contact' ? 'Контакт не найден' : 'Компания не найдена');
      res.json(out(req, presented(req, entity, [row]), withList(req))[0]);
    });
  }
  entityList('contacts', 'contacts', 'contact');
  entityList('companies', 'companies', 'company');

  // ── расширение today CRM: время сделок на этапах по воронке ────────────────────
  // GET /api/v4/today/stage_times?pipeline_id=…[&from=unix&to=unix][&responsible_user_id[]=…]
  // На каждый этап: сколько сделок сейчас на нём, сколько зашло за период, медиана и среднее время на этапе
  // по завершённым отрезкам (календарное и в рабочие часы), куда сделки уходили с этапа и сделки,
  // которые сидят на этапе дольше всего. Если from/to заданы: entered_in_period — отрезки, начавшиеся в периоде;
  // время на этапе и выходы — по отрезкам, закончившимся в периоде, как «Время на этапе» в отчёте
  // чужая воронка — как несуществующая; сделки — только видимые читателю
  app.get(['/api/v4/today/stage_times', '/api/v4/opencrm/stage_times'], guard, READ, (req, res) => {
    const pipelineId = Number(req.query.pipeline_id);
    const stages = db
      .prepare('SELECT id,name,kind,sort_order FROM stages WHERE pipeline_id=? ORDER BY sort_order,id')
      .all(pipelineId);
    if (!stages.length || !seePipeline(req, pipelineId)) return res.status(404).json({ error: 'Воронка не найдена' });
    const seen = dealScopeSql(req, 'd');
    const from = req.query.from != null ? Number(req.query.from) : null,
      to = req.query.to != null ? Number(req.query.to) : null;
    const owners = ids(req.query.responsible_user_id ?? req.query.filter?.responsible_user_id);
    const deals = db
      .prepare(
        `SELECT d.id,d.name,d.stage_id,d.owner_id FROM deals d JOIN stages s ON s.id=d.stage_id
         WHERE d.deleted_at IS NULL AND ${seen.sql} AND s.pipeline_id=?${owners.length ? ` AND d.owner_id IN (${placeholders(owners)})` : ''}`,
      )
      .all(pipelineId, ...owners, seen.params);
    const now = Math.floor(Date.now() / 1000),
      hours = workHours(),
      history = historyFor(deals.map(d => d.id));
    const allStages = new Map(
      db
        .prepare('SELECT id,pipeline_id,kind,sort_order FROM stages')
        .all()
        .map(x => [x.id, x]),
    );
    // куда ушла сделка: дальше по воронке, назад, в «успешно», в «не реализовано», в другую воронку
    const exitOf = (fromId, toId) => {
      const a = allStages.get(fromId),
        b = allStages.get(toId);
      if (!a || !b) return 'other_pipeline';
      if (b.pipeline_id !== a.pipeline_id) return 'other_pipeline';
      if (b.kind === 'won') return 'won';
      if (b.kind === 'lost') return 'lost';
      return b.sort_order > a.sort_order || (b.sort_order === a.sort_order && b.id > a.id) ? 'forward' : 'back';
    };
    const per = new Map(
      stages.map(x => [
        x.id,
        {
          status_id: x.id,
          name: x.name,
          kind: x.kind,
          now_count: 0,
          entered: 0,
          closed: [],
          closed_business: [],
          exits: { forward: 0, back: 0, won: 0, lost: 0, other_pipeline: 0 },
          open: [],
        },
      ]),
    );
    const inPeriod = at => (from == null || at >= from) && (to == null || at <= to);
    for (const d of deals) {
      const spans = stageSpans(history.get(d.id) || [], now, hours);
      for (const span of spans) {
        const bucket = per.get(span.status_id);
        if (!bucket) continue;
        if (inPeriod(span.entered_at)) bucket.entered += 1;
        if (span.left_at != null && inPeriod(span.left_at)) {
          bucket.closed.push(span.seconds);
          bucket.closed_business.push(span.business_seconds);
          bucket.exits[exitOf(span.status_id, span.next_status_id)] += 1;
        }
      }
      const last = spans[spans.length - 1],
        bucket = per.get(d.stage_id);
      if (bucket) {
        bucket.now_count += 1;
        if (last)
          bucket.open.push({
            lead_id: d.id,
            name: d.name,
            responsible_user_id: d.owner_id,
            seconds: last.seconds,
            business_seconds: last.business_seconds,
            entered_at: last.entered_at,
          });
      }
    }
    const median = list => {
      if (!list.length) return null;
      const sorted = [...list].sort((a, b) => a - b),
        m = sorted.length >> 1;
      return sorted.length % 2 ? sorted[m] : Math.round((sorted[m - 1] + sorted[m]) / 2);
    };
    const avg = list => (list.length ? Math.round(list.reduce((a, c) => a + c, 0) / list.length) : null);
    const share = (n, total) => (total ? Math.round((n / total) * 1000) / 10 : null);
    res.json({
      pipeline_id: pipelineId,
      generated_at: now,
      from,
      to,
      responsible_user_id: owners.length ? owners : null,
      work_hours: hours,
      _embedded: {
        stages: [...per.values()].map(b => ({
          status_id: b.status_id,
          name: b.name,
          kind: b.kind,
          leads_now: b.now_count,
          entered_in_period: b.entered,
          median_seconds: median(b.closed),
          avg_seconds: avg(b.closed),
          median_business_seconds: median(b.closed_business),
          avg_business_seconds: avg(b.closed_business),
          passed_through: b.closed.length,
          exits: b.exits,
          forward_pct: share(b.exits.forward + b.exits.won, b.closed.length),
          lost_pct: share(b.exits.lost, b.closed.length),
          longest_now: b.open.sort((a, c) => c.seconds - a.seconds).slice(0, 5),
        })),
      },
    });
  });

  // ── расширение today CRM: отчёты ─────────────────────────────────────────────
  // Те же расчёты, что в разделе «Отчёты». Период — from/to датами ГГГГ-ММ-ДД по Москве или unix-секундами,
  // по умолчанию последние 30 дней. Воронки — pipeline_id (одна или список), по умолчанию все неархивные.
  const DAY = 86400;
  const mskDate = value => {
    if (value == null || value === '') return null;
    const text = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return Number.isFinite(Date.parse(text)) ? text : null;
    const n = Number(text);
    return Number.isFinite(n) && n > 0 && n < 4102444800
      ? new Date((n + 3 * 3600) * 1000).toISOString().slice(0, 10)
      : null;
  };
  // Воронки и люди — в пределах видимости читателя (reportBounds, как /api/reports): по умолчанию — его неархивные
  // воронки; чужая воронка — как несуществующая; люди — запрошенные ∩ видимые (свои — только он сам).
  // people — кого вообще можно показать (null — любого), для «Сравнения»
  function reportScope(req, res) {
    const q = req.query;
    let pipelineIds = ids(q.pipeline_id ?? q.filter?.pipeline_id);
    if (!pipelineIds.length) {
      const seen = pipelineScopeSql(req, 'p');
      pipelineIds = db
        .prepare(`SELECT p.id FROM pipelines p WHERE p.archived_at IS NULL AND ${seen.sql} ORDER BY p.sort_order,p.id`)
        .all(seen.params)
        .map(p => p.id);
    }
    const bounds = reportBounds(req, {
      pipelineIds,
      ownerIds: ids(q.responsible_user_id ?? q.filter?.responsible_user_id),
    });
    if (!bounds) {
      res.status(404).json({ error: 'Воронка не найдена' });
      return null;
    }
    const today = mskDate(Math.floor(Date.now() / 1000));
    const to = q.to != null ? mskDate(q.to) : today;
    const from = q.from != null ? mskDate(q.from) : mskDate(Date.parse(to + 'T12:00:00Z') / 1000 - 29 * DAY);
    if (!from || !to || from > to) {
      res.status(400).json({ error: 'Проверьте период: from и to — ГГГГ-ММ-ДД или unix-секунды' });
      return null;
    }
    const abandonDays = Number(q.abandon_days) > 0 ? Number(q.abandon_days) : undefined;
    const scope = { pipelineIds, from, to, ownerIds: bounds.ownerIds, abandonDays };
    return Object.defineProperty(scope, 'people', { value: bounds.people, enumerable: false });
  }
  // GET /api/v4/today/report — отчёт целиком: лиды, реакция, конверсия по этапам, цикл сделки, средний чек,
  // причины отказа, брошенные, по менеджерам. with=deals — ещё и каждая сделка периода.
  // отчёт целиком — все три вкладки (как /api/reports без tab)
  app.get(
    ['/api/v4/today/report', '/api/v4/opencrm/report'],
    guard,
    keyRule({ rights: ['reports.ceo', 'reports.rop', 'reports.control'] }),
    (req, res) => {
      const scope = reportScope(req, res);
      if (!scope) return;
      // в API по умолчанию прежний счёт — по новым лидам периода; scope=all — как «Все сделки» на экране
      const report = computeReport(db, {
        ...scope,
        details: withList(req).has('deals'),
        scope: req.query.scope === 'all' ? 'all' : 'new',
      });
      res.json({ pipeline_id: scope.pipelineIds, responsible_user_id: scope.ownerIds, ...report });
    },
  );
  // GET /api/v4/today/report/compare — сравнение менеджеров, как в «Отчёты → Сравнение»
  // строки — сотрудники в пределах видимости (как /api/reports/compare): без отбора — все с данными, «свои» — он сам
  app.get(
    ['/api/v4/today/report/compare', '/api/v4/opencrm/report/compare'],
    guard,
    keyRule({ rights: ['reports.compare'] }),
    (req, res) => {
      const scope = reportScope(req, res);
      if (!scope) return;
      const { ownerIds, ...rest } = scope;
      const asked = ids(req.query.responsible_user_id ?? req.query.filter?.responsible_user_id);
      const managerIds = asked.length || scope.people?.length === 1 ? ownerIds : [];
      res.json({
        pipeline_id: scope.pipelineIds,
        ...computeCompare(db, { ...rest, managerIds, allowIds: scope.people, vis: visibilityOf(req) }),
      });
    },
  );

  // GET /api/v4/today/reaction — скорость реакции: от появления сделки до первого касания (этап «первое касание»
  // и дальше, исходящее сообщение или звонок, закрытая задача, заметка) по каждой сделке и по менеджерам,
  // календарно и в рабочие часы; разбор входящих заявок; просроченные задачи по менеджерам.
  // скорость реакции — вкладка «Руководителю продаж» (reports.rop); заявки и просроченные задачи — видимые читателю
  app.get(
    ['/api/v4/today/reaction', '/api/v4/opencrm/reaction'],
    guard,
    keyRule({ rights: ['reports.rop'] }),
    (req, res) => {
      const scope = reportScope(req, res);
      if (!scope) return;
      const hours = workHours(),
        now = Math.floor(Date.now() / 1000);
      const report = computeReport(db, { ...scope, details: true, scope: 'new' });
      const deals = report.deals.map(d => ({
        ...d,
        reaction_seconds: d.first_touch_at != null ? d.first_touch_at - d.created_at : null,
        reaction_business_seconds:
          d.first_touch_at != null ? workingSeconds(d.created_at, d.first_touch_at, hours) : null,
        // ещё не тронута: сколько ждёт до сих пор
        waiting_seconds: d.first_touch_at == null && !d.won && !d.lost ? now - d.created_at : null,
      }));
      const users = new Map(
        db
          .prepare('SELECT id,name FROM users')
          .all()
          .map(u => [u.id, u.name]),
      );
      const sum = list => {
        const touched = list.filter(d => d.reaction_seconds != null);
        const calendar = touched.map(d => d.reaction_seconds),
          business = touched.map(d => d.reaction_business_seconds);
        const within = limit =>
          list.length ? Math.round((business.filter(x => x <= limit).length / list.length) * 1000) / 10 : null;
        return {
          leads: list.length,
          touched: touched.length,
          not_touched: list.length - touched.length,
          median_seconds: calendar.length ? Math.round(medianOf(calendar)) : null,
          median_business_seconds: business.length ? Math.round(medianOf(business)) : null,
          within_15m_business_pct: within(15 * 60),
          within_1h_business_pct: within(3600),
        };
      };
      const byOwner = Map.groupBy(deals, d => d.responsible_user_id ?? 0);
      // входящие заявки периода в этих воронках: сколько ждали разбора
      const leadSeen = leadScopeSql(req, 'l');
      const inbox = db
        .prepare(
          `SELECT l.created_at,l.resolved_at,l.status FROM inbox_leads l WHERE l.pipeline_id IN (${placeholders(scope.pipelineIds)})
         AND date(l.created_at,'+3 hours') BETWEEN ? AND ? AND ${leadSeen.sql}`,
        )
        .all(...scope.pipelineIds, scope.from, scope.to, leadSeen.params);
      const taskSeen = taskScopeSql(req, 't');
      const resolved = inbox.filter(x => x.resolved_at),
        waits = resolved.map(x => toUnix(x.resolved_at) - toUnix(x.created_at)),
        businessWaits = resolved.map(x => workingSeconds(toUnix(x.created_at), toUnix(x.resolved_at), hours));
      // просроченные задачи сейчас, по ответственным
      // сделка, контакт и компания задачи — только видимые (как task-query.js): своя задача на чужой записи идёт без
      // её номера. Общему ключу условия — «1», номера прежние
      const dealSeen = dealScopeSql(req, 'dv'),
        contactSeen = entityScopeSql(req, 'contact', 'c'),
        companySeen = entityScopeSql(req, 'company', 'co');
      const overdue = db
        .prepare(
          `SELECT t.id,t.title,t.owner_id,t.due_at,dv.id deal_id,c.id contact_id,co.id company_id FROM tasks t
         LEFT JOIN deals d ON d.id=t.deal_id
         LEFT JOIN deals dv ON dv.id=t.deal_id AND ${dealSeen.sql}
         LEFT JOIN contacts c ON c.id=t.contact_id AND ${contactSeen.sql}
         LEFT JOIN companies co ON co.id=t.company_id AND ${companySeen.sql}
         WHERE t.deleted_at IS NULL AND t.completed_at IS NULL AND t.due_at IS NOT NULL AND datetime(t.due_at)<datetime('now')
           AND (t.deal_id IS NULL OR d.deleted_at IS NULL) AND ${taskSeen.sql}${scope.ownerIds.length ? ` AND t.owner_id IN (${placeholders(scope.ownerIds)})` : ''}
         ORDER BY t.due_at`,
        )
        .all(...scope.ownerIds, {
          ...taskSeen.params,
          ...dealSeen.params,
          ...contactSeen.params,
          ...companySeen.params,
        });
      const overdueByOwner = [...Map.groupBy(presentAll(req, 'task', overdue), t => t.owner_id ?? 0)].map(
        ([owner, list]) => ({
          responsible_user_id: owner || null,
          name: users.get(owner) || null,
          count: list.length,
          oldest_due_at: toUnix(list[0].due_at),
          tasks: list.slice(0, 20).map(t => ({
            id: t.id,
            text: t.title,
            complete_till: toUnix(t.due_at),
            overdue_seconds: now - toUnix(t.due_at),
            entity_type: t.deal_id ? 'leads' : t.contact_id ? 'contacts' : t.company_id ? 'companies' : null,
            entity_id: t.deal_id || t.contact_id || t.company_id || null,
          })),
        }),
      );
      res.json({
        pipeline_id: scope.pipelineIds,
        // исходящие воронки (база, холодные сообщения): реакция — от загрузки в базу до первого сообщения
        outbound_pipeline_id: report.reaction_by_pipeline.filter(r => r.outbound).map(r => r.pipeline_id),
        period: { from: scope.from, to: scope.to },
        work_hours: hours,
        total: sum(deals),
        working_hours: sum(deals.filter(d => d.created_in_working_hours)),
        off_hours: sum(deals.filter(d => !d.created_in_working_hours)),
        by_responsible: [...byOwner].map(([owner, list]) => ({
          responsible_user_id: owner || null,
          name: users.get(owner) || null,
          ...sum(list),
        })),
        inbox: {
          received: inbox.length,
          resolved: resolved.length,
          pending: inbox.filter(x => x.status === 'pending').length,
          median_seconds: waits.length ? Math.round(medianOf(waits)) : null,
          median_business_seconds: businessWaits.length ? Math.round(medianOf(businessWaits)) : null,
        },
        overdue_tasks: overdueByOwner,
        _embedded: {
          leads: deals
            .sort((a, b) => b.created_at - a.created_at)
            .slice(0, 500)
            .map(d => ({
              id: d.id,
              name: d.name,
              pipeline_id: d.pipeline_id,
              status_id: d.status_id,
              responsible_user_id: d.responsible_user_id,
              created_at: d.created_at,
              created_in_working_hours: d.created_in_working_hours,
              first_touch_at: d.first_touch_at,
              reaction_seconds: d.reaction_seconds,
              reaction_business_seconds: d.reaction_business_seconds,
              waiting_seconds: d.waiting_seconds,
            })),
        },
      });
    },
  );
}
