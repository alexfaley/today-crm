// Маршруты: раздел «Отчёты»
import { int, idExists, fail, db } from '../core.js';
// видимость отчётов: воронки и люди — reportBounds, «Мой день» — mayViewPerson и visibilityOf, журнал —
// journalScope; поток отчёта получает видимость готовой и сам права не считает
import {
  can,
  journalScope,
  mayDrill,
  mayReadReportList,
  mayViewPerson,
  reportBounds,
  reportTabAllowed,
  seePipeline,
  visibilityOf,
} from '../access/policy.js';
import { REPORT_TABS } from '../report-tabs.js';
import { need, needAny, signedIn, personal } from '../access/route-access.js';
import {
  getReportRoles,
  readSettings as readReportSettings,
  guessRoles,
  defaultReportSettings,
  setReportRoles,
} from '../reports.js';
import { serviceUsers } from '../report-rules.js';
import { runHeavy, sendHeavyError } from '../heavy-pool.js';
import { reportRows } from '../report-screen.js';
import { randomUUID } from 'node:crypto';
import { langCode } from '../../src/i18n.js';
import { journalQuery } from '../journal.js';
import { searchNothing, searchTermsFor } from '../access/present.js';
import { paging, sendPage } from '../paging.js';
// период «Моего дня» и «Команды» из адреса: day | week | month | range, date — день внутри периода (начало своего
// периода), to — последний день своего периода
const dayParam = value => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : '');
function periodQuery(req) {
  const period = ['day', 'week', 'month', 'range'].includes(req.query.period) ? req.query.period : 'day';
  return { period, anchor: dayParam(req.query.date), to: period === 'range' ? dayParam(req.query.to) : '' };
}

export default function registerReportsRoutes(app) {
  // today CRM: раздел «Отчёты» — дашборды «Директору» и «Руководителю продаж» (server/reports.js)
  const reportDate = v =>
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) ? v : null;
  const idsOf = value =>
    String(value || '')
      .split(',')
      .map(int)
      .filter(Boolean);
  // воронки и люди отчёта в пределах видимости; невидимая воронка — как несуществующая
  const boundsOf = req =>
    reportBounds(req, { pipelineIds: idsOf(req.query.pipeline_ids), ownerIds: idsOf(req.query.owner_ids) });
  // расчёты отчётов — в потоке (server/heavy-pool.js): основной поток тем временем отвечает остальным
  // вкладка: tab=ceo|rop|control — своё право и только ключи вкладки; без tab — все три права и отчёт целиком
  // (вкладка браузера, открытая до выпуска). Цифра за карточкой — право по ключу цифры, вкладка его не расширяет
  app.get('/api/reports', needAny('reports.ceo', 'reports.rop', 'reports.control'), async (req, res, next) => {
    const tab = req.query.tab === undefined ? null : req.query.tab;
    if (tab !== null && !REPORT_TABS.includes(tab)) return fail(res, 400, 'Проверьте вкладку отчёта');
    const drill = typeof req.query.drill === 'string' ? req.query.drill.slice(0, 80) : '';
    if (!(drill ? mayDrill(req, drill) : reportTabAllowed(req, tab))) return fail(res, 403, 'Нет прав на это действие');
    const bounds = boundsOf(req),
      from = reportDate(req.query.from),
      to = reportDate(req.query.to);
    if (!bounds) return fail(res, 400, 'Выберите воронку');
    if (!from || !to || from > to) return fail(res, 400, 'Проверьте период');
    const { pipelineIds, ownerIds } = bounds;
    // parts=1 — экран: длинные списки первой порцией, остальное страницами /api/report-rows
    const parts = !drill && req.query.parts === '1',
      token = parts ? randomUUID() : undefined;
    let body;
    try {
      body = await runHeavy(
        'report',
        {
          pipelineIds,
          from,
          to,
          ownerIds,
          abandonDays: Number(req.query.abandon_days) || undefined,
          drill,
          scope: req.query.scope === 'new' ? 'new' : 'all',
          lang: langCode(req.get('x-lang')),
          tab,
        },
        parts ? { json: 'screen', token } : { json: drill ? 'drill' : 'all' },
      );
    } catch (error) {
      return sendHeavyError(res, error, next);
    }
    if (parts) {
      reportRows.remember(token, req.user.id, body.lists, tab);
      body = body.body;
    }
    // поток отдал готовые байты JSON — отправляем как есть
    if (body == null) return fail(res, 400, 'Неизвестная цифра отчёта');
    res.set('Content-Type', 'application/json; charset=utf-8').send(body);
  });
  // страница длинного списка отчёта: брошенные, «Контроль» (фильтр mode и этап stage), сделки причины отказа.
  // Берётся из снимка в памяти — лёгкий запрос, поэтому не под /api/reports (там очередь тяжёлых); снимок ушёл — 410
  // Список — своё право: «Контроль» — reports.control, брошенные и сделки причины — reports.rop
  app.get('/api/report-rows', needAny('reports.ceo', 'reports.rop', 'reports.control'), (req, res) => {
    const q = req.query;
    const list = ['abandoned', 'control', 'reason'].includes(q.list) ? q.list : 'abandoned';
    if (!mayReadReportList(req, list)) return fail(res, 403, 'Нет прав на это действие');
    const page = reportRows.page(String(q.token || ''), req.user.id, {
      list,
      reason: typeof q.reason === 'string' ? q.reason : '',
      mode: ['no_task', 'overdue', 'both'].includes(q.mode) ? q.mode : 'both',
      stage: int(q.stage) || 0,
      offset: Math.max(0, Number.parseInt(q.offset, 10) || 0),
      limit: Number.parseInt(q.limit, 10) || undefined,
    });
    if (!page) return fail(res, 410, 'Отчёт обновился — откройте его заново');
    res.set('Content-Type', 'application/json; charset=utf-8').send(page);
  });
  // «Сравнение менеджеров»: строки — сотрудники в пределах видимости (свои — я, отдел — сотрудники отдела)
  app.get('/api/reports/compare', need('reports.compare'), async (req, res, next) => {
    const bounds = boundsOf(req),
      from = reportDate(req.query.from),
      to = reportDate(req.query.to);
    if (!bounds) return fail(res, 400, 'Выберите воронку');
    if (!from || !to || from > to) return fail(res, 400, 'Проверьте период');
    const { pipelineIds, people } = bounds;
    // без отбора — сотрудники с данными в пределах видимости; «свои» — всегда я
    const managerIds = idsOf(req.query.owner_ids).length || people?.length === 1 ? bounds.ownerIds : [];
    const drill = typeof req.query.drill === 'string' ? req.query.drill.slice(0, 80) : '';
    // ячейка сотрудника вне видимости — как несуществующий сотрудник; неразборчивый ключ — как раньше, 400
    const cell = int(drill.split('.')[1]);
    if (drill && cell && !mayViewPerson(req, cell)) return fail(res, 404, 'Сотрудник не найден');
    let body;
    try {
      body = await runHeavy(
        'compare',
        {
          pipelineIds,
          from,
          to,
          managerIds,
          allowIds: people,
          abandonDays: Number(req.query.abandon_days) || undefined,
          drill,
          vis: visibilityOf(req),
          lang: langCode(req.get('x-lang')),
        },
        { json: drill ? 'drill' : 'all' },
      );
    } catch (error) {
      return sendHeavyError(res, error, next);
    }
    // поток отдал готовые байты JSON — отправляем как есть
    if (body == null) return fail(res, 400, 'Неизвестная цифра отчёта');
    res.set('Content-Type', 'application/json; charset=utf-8').send(body);
  });
  // «Мой день» (server/report-day.js): по умолчанию — свой; руководитель может открыть день менеджера
  app.get('/api/reports/day', need('reports.day'), async (req, res, next) => {
    const bounds = reportBounds(req, { pipelineIds: idsOf(req.query.pipeline_ids), ownerIds: [] });
    if (!bounds) return fail(res, 400, 'Выберите воронку');
    const { pipelineIds, allPipelines } = bounds;
    // чужой день — только сотрудника в пределах видимости, иначе свой
    let ownerId = int(req.query.owner_id) || req.user.id;
    if (!mayViewPerson(req, ownerId)) ownerId = req.user.id;
    if (!idExists('users', ownerId)) return fail(res, 400, 'Сотрудник не найден');
    const drill = typeof req.query.drill === 'string' ? req.query.drill.slice(0, 80) : '';
    let body;
    try {
      // видимость смотрящего считает политика здесь, в основном потоке; поток отчёта её только применяет
      const vis = visibilityOf(req);
      const { period, anchor, to } = periodQuery(req);
      body = await runHeavy(
        'day',
        { ownerId, pipelineIds, allPipelines, drill, vis, lang: langCode(req.get('x-lang')), period, anchor, to },
        { json: drill ? 'drill' : 'all' },
      );
    } catch (error) {
      return sendHeavyError(res, error, next);
    }
    // поток отдал готовые байты JSON — отправляем как есть
    if (body == null) return fail(res, 400, 'Неизвестная цифра отчёта');
    res.set('Content-Type', 'application/json; charset=utf-8').send(body);
  });
  // «Команда» (server/report-day.js computeTeam): сотрудники в пределах видимости — работающие,
  // без служебных учёток (Claude, загрузчики); тот, кто смотрит, — первым
  app.get('/api/reports/team', need('reports.day', 'reports.compare'), async (req, res, next) => {
    const bounds = reportBounds(req, { pipelineIds: idsOf(req.query.pipeline_ids), ownerIds: [] });
    if (!bounds) return fail(res, 400, 'Выберите воронку');
    const service = serviceUsers(db, readReportSettings(db));
    const userIds = db
      .prepare('SELECT id FROM users WHERE disabled_at IS NULL ORDER BY name,id')
      .all()
      .map(u => u.id)
      .filter(id => !service.has(id) && mayViewPerson(req, id))
      .sort((a, b) => (a === req.user.id ? -1 : b === req.user.id ? 1 : 0));
    let body;
    try {
      body = await runHeavy(
        'team',
        {
          userIds,
          pipelineIds: bounds.pipelineIds,
          allPipelines: bounds.allPipelines,
          vis: visibilityOf(req),
          ...periodQuery(req),
        },
        { json: 'all' },
      );
    } catch (error) {
      return sendHeavyError(res, error, next);
    }
    res.set('Content-Type', 'application/json; charset=utf-8').send(body);
  });
  // «Журнал действий» (server/journal.js): действия людей и записи в пределах видимости, только с примечаниями.
  // Считается в потоке отчётов: журнал перебирает сотни тысяч действий и держал бы основной поток (сотни миллисекунд
  // на Mac, секунды на боевом ядре). Видимость (journalScope) считается здесь и уходит в поток данными
  app.get('/api/reports/journal', need('reports.journal', 'see.notes'), async (req, res, next) => {
    // строки журнала поток показывает по видимости смотрящего (present.js): телефоны и почты в тексте — «скрыто»;
    // из поиска по тексту телефоны и почты выброшены, запрос только из них ничего не находит
    const scope = journalScope(req),
      vis = visibilityOf(req),
      // строкой так же, как journalQuery (q дважды — массив): иначе массив прошёл бы мимо отбора
      asked = String(req.query.q || ''),
      query = { ...req.query, q: searchTermsFor(vis, asked) };
    const jq = journalQuery(query, { scope });
    if (jq.error) return fail(res, 400, jq.error);
    const page = paging(req.query, { fallback: 100 });
    if (searchNothing(asked, query.q)) return sendPage(res, [], 0, page);
    let result;
    try {
      result = await runHeavy('journal', { query, scope, page, vis });
    } catch (error) {
      return sendHeavyError(res, error, next);
    }
    if (result.error) return fail(res, 400, result.error);
    sendPage(res, result.items, result.total, page);
  });
  app.get('/api/reports/journal/summary', need('reports.journal', 'see.notes'), async (req, res, next) => {
    const scope = journalScope(req),
      query = { ...req.query };
    const jq = journalQuery(query, { scope });
    if (jq.error) return fail(res, 400, jq.error);
    const users = db.prepare('SELECT id,name FROM users ORDER BY name COLLATE NOCASE').all();
    let result;
    try {
      result = await runHeavy('journalSummary', { query, users, settings: readReportSettings(db), scope });
    } catch (error) {
      return sendHeavyError(res, error, next);
    }
    if (result.error) return fail(res, 400, result.error);
    res.json(result);
  });
  // последние фильтры «Отчётов» у пользователя: вкладка и отбор каждой вкладки (src/Reports.jsx решает, что в нём)
  // «Мой день» сохраняется с видом, сотрудником и периодом в filters.day
  const REPORT_KEYS = ['day', 'ceo', 'rop', 'compare', 'control', 'journal'];
  const jsonObject = (value, max) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const text = JSON.stringify(value);
    return text.length <= max ? text : null;
  };
  app.get('/api/me/report-prefs', signedIn, (req, res) => {
    const row = db.prepare('SELECT state_json FROM report_prefs WHERE user_id=?').get(req.user.id);
    res.json({ state: row ? JSON.parse(row.state_json) : null });
  });
  app.put('/api/me/report-prefs', personal, (req, res) => {
    const text = jsonObject(req.body?.state, 20000);
    if (!text) return fail(res, 400, 'Проверьте фильтры отчётов');
    db.prepare(
      'INSERT INTO report_prefs (user_id,state_json) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET state_json=excluded.state_json',
    ).run(req.user.id, text);
    res.json({ ok: true });
  });
  // «Мои отчёты»: вкладка с отбором под своим именем, видит только сам пользователь
  const savedReport = r => ({ id: r.id, name: r.name, tab: r.tab, filters: JSON.parse(r.filters_json) });
  const reportName = v => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, 120) : '');
  app.get('/api/me/reports', signedIn, (req, res) =>
    res.json(
      db
        .prepare('SELECT * FROM saved_reports WHERE user_id=? ORDER BY name COLLATE NOCASE,id')
        .all(req.user.id)
        .map(savedReport),
    ),
  );
  app.post('/api/me/reports', personal, (req, res) => {
    const name = reportName(req.body?.name),
      tab = req.body?.tab,
      text = jsonObject(req.body?.filters, 20000);
    if (!name) return fail(res, 400, 'Назовите отчёт');
    if (!REPORT_KEYS.includes(tab) || !text) return fail(res, 400, 'Проверьте отчёт');
    if (db.prepare('SELECT COUNT(*) n FROM saved_reports WHERE user_id=?').get(req.user.id).n >= 200)
      return fail(res, 400, 'Сохранено 200 отчётов: удалите лишние');
    if (db.prepare('SELECT 1 FROM saved_reports WHERE user_id=? AND name=?').get(req.user.id, name))
      return fail(res, 409, 'Отчёт с таким именем уже есть');
    const id = db
      .prepare('INSERT INTO saved_reports (user_id,name,tab,filters_json) VALUES (?,?,?,?)')
      .run(req.user.id, name, tab, text).lastInsertRowid;
    res.status(201).json(savedReport(db.prepare('SELECT * FROM saved_reports WHERE id=?').get(id)));
  });
  app.patch('/api/me/reports/:id', personal, (req, res) => {
    const row = db.prepare('SELECT * FROM saved_reports WHERE id=? AND user_id=?').get(int(req.params.id), req.user.id);
    if (!row) return fail(res, 404, 'Отчёт не найден');
    const name = reportName(req.body?.name);
    if (!name) return fail(res, 400, 'Назовите отчёт');
    if (db.prepare('SELECT 1 FROM saved_reports WHERE user_id=? AND name=? AND id<>?').get(req.user.id, name, row.id))
      return fail(res, 409, 'Отчёт с таким именем уже есть');
    db.prepare('UPDATE saved_reports SET name=? WHERE id=?').run(name, row.id);
    res.json(savedReport({ ...row, name }));
  });
  app.delete('/api/me/reports/:id', personal, (req, res) => {
    const gone = db
      .prepare('DELETE FROM saved_reports WHERE id=? AND user_id=?')
      .run(int(req.params.id), req.user.id).changes;
    if (!gone) return fail(res, 404, 'Отчёт не найден');
    res.json({ ok: true });
  });
  app.get('/api/reports/settings', signedIn, (req, res) => {
    const pid = int(req.query.pipeline_id);
    // чужая воронка при назначенных воронках — как несуществующая
    if (!seePipeline(req, pid)) return fail(res, 404, 'Воронка не найдена');
    const stages = db
        .prepare('SELECT id,name,kind,sort_order FROM stages WHERE pipeline_id=? ORDER BY sort_order,id')
        .all(pid),
      stored = getReportRoles(db, pid);
    const settings = readReportSettings(db);
    res.json({
      // служебные учётки: сохранённые или угаданные; список сотрудников для выбора — тому, кто может их менять
      settings: { ...settings, service_users: [...serviceUsers(db, settings)] },
      users: can(req, 'settings.pipelines') ? db.prepare('SELECT id,name,email FROM users ORDER BY name,id').all() : [],
      stored: Object.keys(stored).length > 0,
      roles: Object.keys(stored).length ? stored : guessRoles(stages),
      stages,
    });
  });
  app.put('/api/reports/settings', need('settings.pipelines'), (req, res) => {
    const b = req.body || {},
      days = Array.isArray(b.work_days)
        ? b.work_days.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6)
        : defaultReportSettings.work_days,
      time = v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
    if (!time(b.work_start) || !time(b.work_end) || b.work_start >= b.work_end || !days.length)
      return fail(res, 400, 'Проверьте рабочее время');
    const abandon = Number(b.abandon_days);
    if (!Number.isInteger(abandon) || abandon < 1 || abandon > 90)
      return fail(res, 400, 'Брошенный лид: от 1 до 90 дней');
    // служебные учётки (загрузчики, Claude): их действия в отчётах не считаются работой; без поля — прежний выбор
    let service = readReportSettings(db).service_users;
    if (b.service_users !== undefined) {
      if (!Array.isArray(b.service_users) || b.service_users.length > 1000)
        return fail(res, 400, 'Проверьте служебные учётки');
      service = [...new Set(b.service_users.map(int).filter(id => id && idExists('users', id)))];
    }
    db.prepare(
      "INSERT INTO app_settings (key,value) VALUES ('report_settings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(
      JSON.stringify({
        work_days: [...new Set(days)],
        work_start: b.work_start,
        work_end: b.work_end,
        abandon_days: abandon,
        ...(Array.isArray(service) ? { service_users: service } : {}),
      }),
    );
    const pid = int(b.pipeline_id);
    if (pid && idExists('pipelines', pid) && b.roles && typeof b.roles === 'object') setReportRoles(db, pid, b.roles);
    res.json({ ok: true });
  });
}
