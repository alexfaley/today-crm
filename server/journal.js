// today CRM: «Журнал действий» в «Отчётах» (видно, насколько усердно работают сотрудники). Действия сотрудников из журнала сделок (activity), контактов и компаний
// (entity_activity), записанных звонков, сообщений и писем (deal_communications) и изменений ролей, сотрудников
// и приглашений гостей (access_activity: entity_type 'role', 'user', 'invite', вид «Роли и доступ») — одним списком
// с типом действия.
// Время в базе — UTC; дни, часы и рабочее время — по Москве, как в остальных отчётах.
//
// Фильтры (все необязательные): user_ids — через запятую; from, to — дни ГГГГ-ММ-ДД; time_from, time_to — ЧЧ:ММ;
// types — через запятую (ключи TYPES); people=1 — только действия людей (без триггеров, переноса данных и системы);
// pipeline_ids — только сделки этих воронок; q — часть текста события или названия записи.
// Сводка — по людям за период: действия, первое и последнее, активные часы, самая длинная пауза в рабочее время,
// разбивка по типам, время в CRM (присутствие, user_presence) и сколько из него без действий.

import { idList } from './paging.js';
import { presentAllWith } from './access/present.js';
import { maskPipelines } from './access/access-log.js';

export const TYPES = [
  ['call', 'Звонки'],
  ['message', 'Сообщения'],
  ['email', 'Письма'],
  ['note', 'Примечания'],
  ['task_new', 'Новые задачи'],
  ['task_done', 'Выполнено'],
  ['task_edit', 'Правки задач'],
  ['stage', 'Этапы'],
  ['edit', 'Правки полей'],
  ['created', 'Новые записи'],
  ['file', 'Файлы'],
  ['deleted', 'Удаления'],
  ['access', 'Роли и доступ'],
  ['system', 'Система'],
];
const TYPE_KEYS = TYPES.map(([key]) => key);
const MSK_SQL = "'+3 hours'";
const MSK = 3 * 3600000;

const dealType = `CASE
  WHEN a.user_id IS NULL OR a.event LIKE 'Триггер%' OR a.event LIKE 'Перенесено%' THEN 'system'
  WHEN a.event LIKE 'Этап изменён%' THEN 'stage'
  WHEN a.event LIKE 'Задача выполнена%' THEN 'task_done'
  WHEN a.event LIKE 'Задача создана%' THEN 'task_new'
  WHEN a.event LIKE 'Задача%' OR a.event LIKE 'Срок задачи%' THEN 'task_edit'
  WHEN a.event LIKE 'Добавлена заметка%' OR a.event LIKE 'Примечание%' THEN 'note'
  WHEN a.event LIKE 'Прикреплён файл%' THEN 'file'
  WHEN a.event LIKE 'Сделка создана%' OR a.event LIKE 'Сделка импортирована%' OR a.event LIKE 'Заявка%' THEN 'created'
  WHEN a.event LIKE '%в корзину%' OR a.event LIKE 'Контакт удалён%' THEN 'deleted'
  ELSE 'edit' END`;
const entityType = `CASE
  WHEN ea.user_id IS NULL THEN 'system'
  WHEN ea.event LIKE 'Контакт создан%' OR ea.event LIKE 'Компания создана%' THEN 'created'
  WHEN ea.event LIKE '%в корзину%' THEN 'deleted'
  ELSE 'edit' END`;
const commLabel = `CASE c.kind
  WHEN 'call' THEN CASE c.direction WHEN 'incoming' THEN 'Входящий звонок' ELSE 'Исходящий звонок' END
  WHEN 'message' THEN CASE c.direction WHEN 'incoming' THEN 'Входящее сообщение' ELSE 'Исходящее сообщение' END
  ELSE CASE c.direction WHEN 'incoming' THEN 'Входящее письмо' ELSE 'Исходящее письмо' END END`;

const SOURCE = `(
  SELECT 'a' || a.id key,'deal' entity_type,a.deal_id entity_id,d.name entity_name,s.pipeline_id,a.user_id,a.event,
    a.created_at,${dealType} type,a.via
  FROM activity a JOIN deals d ON d.id=a.deal_id JOIN stages s ON s.id=d.stage_id
  UNION ALL
  SELECT 'e' || ea.id,ea.entity_type,ea.entity_id,x.name,NULL,ea.user_id,ea.event,ea.created_at,${entityType},ea.via
  FROM entity_activity ea
  JOIN (SELECT 'contact' t,id,name FROM contacts UNION ALL SELECT 'company',id,name FROM companies) x
    ON x.t=ea.entity_type AND x.id=ea.entity_id
  UNION ALL
  SELECT 'c' || c.id,'deal',c.deal_id,d.name,s.pipeline_id,c.user_id,
    ${commLabel} || ': ' || substr(coalesce(nullif(c.subject,''),c.body),1,160),c.created_at,
    CASE WHEN c.user_id IS NULL THEN 'system' ELSE c.kind END,NULL
  FROM deal_communications c JOIN deals d ON d.id=c.deal_id JOIN stages s ON s.id=d.stage_id
  UNION ALL
  SELECT 'x' || x.id,x.target_type,x.target_id,x.target_name,NULL,x.user_id,x.event,x.created_at,
    CASE WHEN x.user_id IS NULL THEN 'system' ELSE 'access' END,x.via
  FROM access_activity x
) j`;

const DAY = /^\d{4}-\d{2}-\d{2}$/,
  HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ints = raw => idList(raw);
// день ГГГГ-ММ-ДД со сдвигом на n суток
const shiftDay = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

// чьи действия: запрошенные ∩ видимые (scope.userIds, null — любые); запрос мимо видимых — все видимые.
// Видимых нет (пустой список) — ничьи: journalQuery ставит '0'
const scopedUsers = (query, scope) => {
  const asked = ints(query.user_ids),
    limit = scope?.userIds ?? null;
  if (!limit) return { users: asked, picked: asked, limit };
  const picked = asked.filter(id => limit.includes(id));
  return { users: picked.length ? picked : limit, picked, limit };
};

// → { from: 'FROM … j', where, params } или { error }; local — время по Москве
// scope — видимость смотрящего (journalScope в server/access/policy.js): чьи действия и о каких записях. Обязателен:
// без него — ошибка, а не весь журнал (закрыто по умолчанию). loose: false — без грубой границы дня
// (сверка в tests/journal-bounds.test.js, что ответ с ней тот же)
const scopeValid = scope =>
  !!scope &&
  typeof scope === 'object' &&
  typeof scope.where === 'string' &&
  (scope.userIds === null || Array.isArray(scope.userIds)) &&
  (scope.pipelineNames === undefined || Array.isArray(scope.pipelineNames));
// текст строки для поиска: у читателя с закрытыми названиями (scope.pipelineNames) из строки сотрудника о воронках
// («Маша: воронки: + Выставки») ищется только часть до «воронки: » — иначе чужое название нашлось бы по запросу
const PIPES_AT = "instr(j.event,': воронки: ')";
const searchText = scope =>
  scope.pipelineNames
    ? `CASE WHEN j.entity_type='user' AND ${PIPES_AT}>0 THEN substr(j.event,1,${PIPES_AT}-1) ELSE j.event END`
    : 'j.event';
export function journalQuery(query, { scope = null, ignore = [], loose = true } = {}) {
  if (!scopeValid(scope)) throw new Error('Журнал без видимости смотрящего (journalScope)');
  const where = [scope.where],
    params = { ...(scope.params || {}) };
  const local = `datetime(j.created_at,${MSK_SQL})`;
  const from = String(query.from || ''),
    to = String(query.to || '');
  if ((from && !DAY.test(from)) || (to && !DAY.test(to)) || (from && to && from > to))
    return { error: 'Проверьте период' };
  // точное условие — по московскому дню; рядом грубая граница по самой строке времени: created_at — текст UTC
  // «ГГГГ-ММ-ДД ЧЧ:ММ:СС» (CURRENT_TIMESTAMP), московский день D начинается в D-1 21:00 UTC и кончается до D 21:00 UTC,
  // поэтому строка дня D-1 и раньше D+1 его накрывают с запасом. По границе SQLite идёт индексом журнала сделки
  // (deal_id, created_at), а не перебирает весь журнал. Ответ тот же: грубая граница шире точной
  if (from) {
    params.from = from;
    where.push(`date(${local}) >= @from`);
    if (loose) {
      params.fromLoose = shiftDay(from, -1);
      where.push('j.created_at >= @fromLoose');
    }
  }
  if (to) {
    params.to = to;
    where.push(`date(${local}) <= @to`);
    if (loose) {
      params.toLoose = shiftDay(to, 1);
      where.push('j.created_at < @toLoose');
    }
  }
  const tf = String(query.time_from || ''),
    tt = String(query.time_to || '');
  if ((tf && !HM.test(tf)) || (tt && !HM.test(tt))) return { error: 'Проверьте время' };
  if (tf) {
    params.tf = tf;
    where.push(`strftime('%H:%M',${local}) >= @tf`);
  }
  if (tt) {
    params.tt = tt;
    where.push(`strftime('%H:%M',${local}) <= @tt`);
  }
  const { users, limit } = scopedUsers(query, scope);
  if (limit && !limit.length) where.push('0');
  else if (users.length) {
    params.users = JSON.stringify(users);
    where.push('j.user_id IN (SELECT value FROM json_each(@users))');
  }
  // types=none — сняты все типы: пустой список
  if (!ignore.includes('types') && String(query.types) === 'none') where.push('0');
  else if (!ignore.includes('types')) {
    const types = String(query.types || '')
      .split(',')
      .filter(t => TYPE_KEYS.includes(t));
    if (types.length) {
      params.types = JSON.stringify(types);
      where.push('j.type IN (SELECT value FROM json_each(@types))');
    }
  }
  if (String(query.people) === '1') where.push("j.user_id IS NOT NULL AND j.type<>'system'");
  if (!ignore.includes('pipelines')) {
    const pipes = ints(query.pipeline_ids);
    if (pipes.length) {
      params.pipes = JSON.stringify(pipes);
      where.push('j.pipeline_id IN (SELECT value FROM json_each(@pipes))');
    }
  }
  const q = String(query.q || '')
    .trim()
    .slice(0, 200);
  if (q && !ignore.includes('q')) {
    // как остальные поиски CRM: регистр, «е/ё» и порядок слов не важны (contains_search в server/core.js)
    params.q = q;
    where.push(`(contains_search(${searchText(scope)},@q) OR contains_search(j.entity_name,@q))`);
  }
  return { from: `FROM ${SOURCE}`, where: where.join(' AND '), params, local };
}

// страница журнала: { items, total } или { error }. Считается в потоке отчётов (server/heavy-worker.js): журнал
// перебирает сотни тысяч действий и держал бы основной поток. page — { limit, offset } (server/paging.js).
// vis — видимость смотрящего (готовая, из основного потока): строки без того, что роли не видно (present.js —
// телефоны и почты в тексте, имя-телефон записи); без vis строк нет (закрыто по умолчанию)
export function journalPage(db, query, { scope, page, vis = null }) {
  const jq = journalQuery(query, { scope });
  if (jq.error) return jq;
  const total = db.prepare(`SELECT count(*) n ${jq.from} WHERE ${jq.where}`).get(jq.params).n;
  const items = db
    .prepare(
      `SELECT j.key,j.entity_type,j.entity_id,j.entity_name,j.pipeline_id,j.user_id,u.name user_name,j.event,j.type,
        j.created_at,j.via ${jq.from} LEFT JOIN users u ON u.id=j.user_id WHERE ${jq.where}
        ORDER BY j.created_at DESC,j.key DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...jq.params, limit: page.limit, offset: page.offset });
  return { items: presentAllWith(vis, 'journal', maskedPipelines(withStageFrom(db, items), scope)), total };
}

// строки сотрудников о воронках: чужие названия — «скрытая воронка» (scope.pipelineNames; нет — видны все)
function maskedPipelines(items, scope) {
  if (!scope.pipelineNames) return items;
  const names = new Set(scope.pipelineNames);
  return items.map(item => (item.entity_type === 'user' ? { ...item, event: maskPipelines(item.event, names) } : item));
}

const hm = text => {
  const [h, m] = String(text || '')
    .split(':')
    .map(Number);
  return Number.isFinite(h) ? h * 60 + (m || 0) : null;
};
const minuteKey = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const parseUtc = s => Date.parse(String(s).replace(' ', 'T') + (String(s).includes('Z') ? '' : 'Z'));

// сводка по людям: users — [{id,name}], settings — рабочие дни и часы из «Настройки отчётов»
export function journalSummary(db, query, { users, settings, scope, now = Date.now() }) {
  // сводка считает все действия людей за период и время суток — без отбора по типу, тексту и воронке
  const jq = journalQuery({ ...query, people: '1' }, { scope, ignore: ['types', 'q', 'pipelines'] });
  if (jq.error) return jq;
  const rows = db
    .prepare(`SELECT j.user_id,j.type,j.created_at ${jq.from} WHERE ${jq.where} ORDER BY j.created_at`)
    .all(jq.params);
  const workStart = hm(settings.work_start) ?? 600,
    workEnd = hm(settings.work_end) ?? 1140,
    workDays = settings.work_days || [1, 2, 3, 4, 5];
  const from = String(query.from || ''),
    to = String(query.to || '');
  // присутствие: минуты, когда вкладка CRM была открыта и человек что-то делал в ней (src/presence.js)
  const presence = new Map();
  if (from && to) {
    const lo = minuteKey(Date.parse(from + 'T00:00:00Z') - MSK),
      hi = minuteKey(Date.parse(to + 'T23:59:59Z') - MSK);
    for (const p of db.prepare('SELECT user_id,minute FROM user_presence WHERE minute>=? AND minute<=?').all(lo, hi)) {
      if (!presence.has(p.user_id)) presence.set(p.user_id, new Set());
      presence.get(p.user_id).add(p.minute);
    }
  }
  const byUser = new Map();
  for (const r of rows) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push(r);
  }
  // строки сводки: запрошенные (в пределах видимых); без запроса — у кого были действия или присутствие; «свои» —
  // всегда я
  const { picked, limit } = scopedUsers(query, scope);
  const wanted = picked.length ? picked : limit?.length === 1 ? limit : [];
  const people = users.filter(
    u =>
      (!limit || limit.includes(u.id)) &&
      (wanted.length ? wanted.includes(u.id) : byUser.has(u.id) || presence.has(u.id)),
  );
  const singleDay = from && from === to;
  return {
    types: TYPES,
    work: { start: settings.work_start, end: settings.work_end, days: workDays },
    users: people.map(u => {
      const list = byUser.get(u.id) || [];
      const times = list.map(r => parseUtc(r.created_at));
      const byType = Object.fromEntries(TYPES.map(([key]) => [key, 0]));
      for (const r of list) byType[r.type] = (byType[r.type] || 0) + 1;
      const actionMinutes = new Set(times.map(t => minuteKey(t)));
      const seen = presence.get(u.id) || new Set();
      // без действий: присутствие, когда ни в эту минуту, ни в четыре до неё действий не было
      let idle = 0;
      for (const m of seen) {
        const t = Date.parse(m.replace(' ', 'T') + ':00Z');
        let busy = false;
        for (let k = 0; k <= 4 && !busy; k++) busy = actionMinutes.has(minuteKey(t - k * 60000));
        if (!busy) idle++;
      }
      // по дням (Москва): первое и последнее действие, самая длинная пауза в рабочее время
      const days = new Map();
      for (const t of times) {
        const local = new Date(t + MSK),
          dayKey = local.toISOString().slice(0, 10),
          minute = local.getUTCHours() * 60 + local.getUTCMinutes();
        if (!days.has(dayKey)) days.set(dayKey, []);
        days.get(dayKey).push(minute);
      }
      let longest = 0,
        longestDay = null,
        longestFrom = null;
      const activeHours = new Set();
      for (const [dayKey, minutes] of days) {
        for (const m of minutes) activeHours.add(`${dayKey} ${Math.floor(m / 60)}`);
        const weekday = new Date(dayKey + 'T12:00:00Z').getUTCDay();
        if (!workDays.includes(weekday)) continue;
        const nowLocal = new Date(now + MSK),
          isToday = nowLocal.toISOString().slice(0, 10) === dayKey,
          end = isToday ? Math.min(workEnd, nowLocal.getUTCHours() * 60 + nowLocal.getUTCMinutes()) : workEnd;
        if (end <= workStart) continue; // рабочий день ещё не начался — паузы нет
        const points = [workStart, ...minutes.filter(m => m > workStart && m < end), end].sort((a, b) => a - b);
        for (let i = 1; i < points.length; i++)
          if (points[i] - points[i - 1] > longest) {
            longest = points[i] - points[i - 1];
            longestDay = dayKey;
            longestFrom = points[i - 1];
          }
      }
      const first = times.length ? times[0] : null,
        last = times.length ? times[times.length - 1] : null;
      const result = {
        user_id: u.id,
        name: u.name,
        actions: list.length,
        first_at: first ? new Date(first).toISOString() : null,
        last_at: last ? new Date(last).toISOString() : null,
        days: days.size,
        active_hours: activeHours.size,
        longest_pause_min: longest,
        longest_pause_day: longestDay,
        longest_pause_from:
          longestFrom == null
            ? null
            : `${String(Math.floor(longestFrom / 60)).padStart(2, '0')}:${String(longestFrom % 60).padStart(2, '0')}`,
        by_type: byType,
        presence_min: seen.size,
        idle_min: idle,
      };
      // один день — лента по часам: действия и минуты в CRM
      if (singleDay) {
        const hours = Array.from({ length: 24 }, (_, h) => ({ h, actions: 0, presence: 0 }));
        for (const t of times) hours[new Date(t + MSK).getUTCHours()].actions++;
        for (const m of seen) hours[new Date(Date.parse(m.replace(' ', 'T') + ':00Z') + MSK).getUTCHours()].presence++;
        result.hours = hours;
      }
      return result;
    }),
  };
}

// «Этап изменён: Б» → «Этап изменён: А → Б»: прежний этап — из истории этапов сделки, запись
// которой триггер делает в ту же секунду (±2 с — запас на медленный запрос). Нашлось несколько — берётся ближайшая.
export function withStageFrom(db, items) {
  const find = db.prepare(
    `SELECT from_stage_name name FROM deal_stage_history
     WHERE deal_id=? AND from_stage_name IS NOT NULL AND created_at BETWEEN datetime(?,'-2 seconds') AND datetime(?,'+2 seconds')
     ORDER BY abs(julianday(created_at)-julianday(?)),id DESC LIMIT 1`,
  );
  return items.map(item => {
    if (item.type !== 'stage' || item.entity_type !== 'deal' || !String(item.key).startsWith('a')) return item;
    const match = /^(Этап изменён(?: через API)?: )(.*)$/s.exec(item.event);
    if (!match) return item;
    const from = find.get(item.entity_id, item.created_at, item.created_at, item.created_at)?.name;
    return from ? { ...item, from_stage: from, event: `${match[1]}${from} → ${match[2]}` } : item;
  });
}
