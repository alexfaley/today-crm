// Инструменты MCP на сервере: порт один к одному mcp/today_crm_mcp.py 0.5.0 — те же имена,
// описания, схемы и те же запросы к CRM. Инструмент ничего не читает из базы сам: каждый его запрос идёт через
// io.call в существующий маршрут CRM с ключом сотрудника, поэтому права, видимость и скрытие полей — те же, что у
// маршрута. Сверка с Python — tests/mcp-tools.json (снимок), после намеренной правки инструментов:
// команда в шапке scripts/mcp-snapshot.mjs
//
// io.call(method, path, body?) → { status, text }: path — от /api/… со строкой запроса; 429 и 503 с Retry-After
// пережидает сам io. routes — маршруты Express, которые инструмент вызывает: запрос мимо них не уходит.
import { match } from 'path-to-regexp';
import { RpcError } from './protocol.js';

export const MAX_PAGES = 200;
// предел ответа all_pages: страницы собирает сервер с 512 МБ, раньше — компьютер сотрудника
export const MAX_BYTES = 4 * 1024 * 1024;
const ERROR_BODY_BYTES = 300;
// код ошибки «вышел общий срок вызова» (server/mcp/loopback.js): all_pages отдаёт собранное с _truncated
export const TIME_UP = 'mcp-time-up';
// код ошибки «одна страница не ответила за 60 с» (loopback.js): общий срок ещё не вышел, пометка у all_pages своя
export const PAGE_TIME_UP = 'mcp-page-time-up';

// --- поведение Python там, где JS думает иначе: истинность, str(), int(), a[key] ---

const none = v => v === undefined || v === null;
const isDict = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// истинность Python: пустые список, словарь и строка, 0, False и None — ложь
function truthy(v) {
  if (none(v) || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isDict(v)) return Object.keys(v).length > 0;
  return true;
}
// str() Python для значений из JSON: True/False/None, числа и строки как есть
function str(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (none(v)) return 'None';
  if (typeof v === 'number') return String(v);
  return JSON.stringify(v);
}
// a.get(key, default): значения нет в аргументах — default (null у JSON — это None, а не «нет»)
const get = (a, key, fallback = null) => (isDict(a) && Object.hasOwn(a, key) ? a[key] : fallback);
// a[key]: нет обязательного значения — понятная ошибка вместо KeyError
function need(a, key) {
  if (!isDict(a) || !Object.hasOwn(a, key)) throw new Error(`${key}: нужно значение`);
  return a[key];
}
// int(): число усекается, строка из цифр — число, остальное — ошибка. Только точные целые (Number.isSafeInteger):
// 1e300 иначе ушло бы в путь запроса как «1e+300»
function int(v, key) {
  let n = null;
  if (typeof v === 'boolean') n = Number(v);
  else if (typeof v === 'number' && Number.isFinite(v)) n = Math.trunc(v);
  else if (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v)) n = Number.parseInt(v, 10);
  if (!Number.isSafeInteger(n)) throw new Error(`${key}: нужно целое число`);
  return n;
}
// for x in (value or []): список или строка (по буквам, как в Python)
function each(v) {
  if (!truthy(v)) return [];
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return [...v];
  if (isDict(v)) return Object.keys(v);
  throw new Error(`нужен список: ${str(v)}`);
}

// --- даты: unix-секунды или ГГГГ-ММ-ДД[ ЧЧ:ММ[:СС]] / ДД.ММ.ГГГГ по Москве (datetime.strptime) ---

const MSK_OFFSET = 3 * 3600;
const Y = '(\\d{4})';
const MO = '(1[0-2]|0[1-9]|[1-9])';
const D = '(3[01]|[12]\\d|0[1-9]|[1-9]| [1-9])';
const H = '(2[0-3]|[0-1]\\d|\\d)';
const MI = '([0-5]\\d|\\d)';
const S = '(6[0-1]|[0-5]\\d|\\d)';
const DATE_FORMATS = [
  [`${Y}-${MO}-${D}\\s+${H}:${MI}:${S}`, ['y', 'm', 'd', 'H', 'M', 'S']],
  [`${Y}-${MO}-${D}\\s+${H}:${MI}`, ['y', 'm', 'd', 'H', 'M']],
  [`${Y}-${MO}-${D}`, ['y', 'm', 'd']],
  [`${D}\\.${MO}\\.${Y}`, ['d', 'm', 'y']],
].map(([re, names]) => [new RegExp(`^${re}$`, 'i'), names]);

function parseMoscow(text) {
  for (const [re, names] of DATE_FORMATS) {
    const m = re.exec(text);
    if (!m) continue;
    const p = { H: 0, M: 0, S: 0 };
    names.forEach((name, i) => (p[name] = Number(m[i + 1])));
    if (p.y < 1 || p.S > 59) continue;
    const date = new Date(0);
    date.setUTCFullYear(p.y, p.m - 1, p.d);
    date.setUTCHours(p.H, p.M, p.S, 0);
    // 30 февраля и прочие несуществующие дни datetime не принимает
    if (date.getUTCFullYear() !== p.y || date.getUTCMonth() !== p.m - 1 || date.getUTCDate() !== p.d) continue;
    return date.getTime() / 1000 - MSK_OFFSET;
  }
  return null;
}

export function unix(value) {
  if (none(value) || value === '') return null;
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'number') return Math.trunc(value);
  const text = str(value).trim();
  if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
  const seconds = parseMoscow(text);
  if (seconds === null) throw new Error(`не понял дату: ${str(value)}`);
  return seconds;
}

// --- запросы к CRM ---

class HttpFailure extends Error {
  constructor(status, text) {
    super(`${status}: ${text}`);
    this.status = status;
    this.text = text;
  }
}
// тело ошибки — первые 300 байт, как error.read()[:300] в Python
const cut = text =>
  Buffer.from(String(text ?? ''), 'utf8')
    .subarray(0, ERROR_BODY_BYTES)
    .toString('utf8');

// один запрос: 2xx — разобранный JSON (204 — null) и размер ответа в байтах; иначе HttpFailure
async function request(io, method, path, body) {
  const res = await io.call(method, path, body);
  if (res.status < 200 || res.status >= 300) throw new HttpFailure(res.status, cut(res.text));
  if (res.status === 204) return { data: null, bytes: 0 };
  const text = res.text ?? '';
  return { data: JSON.parse(text || 'null'), bytes: Buffer.byteLength(text) };
}

// текст ошибки из тела ответа ({ "error": "…" }) или сам ответ
function serverMessage(text) {
  try {
    const data = JSON.parse(text);
    if (isDict(data) && typeof data.error === 'string') return data.error;
  } catch {}
  return text;
}

// чтение API v4: параметры без None и пустых строк, порядок — как в urlencode
async function page(io, path, params = []) {
  const query = new URLSearchParams(params.filter(([, v]) => !none(v) && v !== '').map(([k, v]) => [k, str(v)]));
  const qs = query.toString();
  try {
    return await request(io, 'GET', `/api/v4${path}${qs ? `?${qs}` : ''}`);
  } catch (error) {
    if (error instanceof HttpFailure)
      throw new Error(`today CRM ответила ${error.status}: ${error.text}`, { cause: error });
    throw error;
  }
}
const api = async (io, path, params) => (await page(io, path, params)).data;

// запись через обычные маршруты /api с тем же ключом; ошибки сервера — понятным текстом
async function call(io, method, path, body) {
  try {
    return (await request(io, method, path, body)).data;
  } catch (error) {
    if (!(error instanceof HttpFailure)) throw error;
    const message = serverMessage(error.text);
    if (error.status === 401) throw new Error(`Ключ не действует: ${message}`, { cause: error });
    if (error.status === 403) throw new Error(`Нет прав: ${message}`, { cause: error });
    if (error.status === 404) throw new Error('Не найдено или нет доступа', { cause: error });
    throw new Error(`today CRM ответила ${error.status}: ${message}`, { cause: error });
  }
}

// одна страница или все сразу (all_pages): до MAX_PAGES страниц и MAX_BYTES текста ответов. На пределе — _truncated:
// агент видит, что записей больше. Страница, на которой ответ перешёл предел, в ответ не входит
// Ruling 7: сборов all_pages разом на весь сервер — не больше MAX_COLLECTING (страницы держит память сервера); сверх —
// ошибка инструмента. Место освобождается при любом исходе: ответ, ошибка, отмена клиентом, общий срок вызова
export const MAX_COLLECTING = 4;
const COLLECT_BUSY = 'Подождите: CRM уже собирает много данных, попробуйте через минуту';
let collecting = 0;

async function collect(io, path, params, key, allPages) {
  if (!truthy(allPages)) return api(io, path, params);
  if (collecting >= MAX_COLLECTING) throw new Error(COLLECT_BUSY);
  collecting++;
  try {
    return await collectPages(io, path, params, key);
  } finally {
    collecting--;
  }
}

async function collectPages(io, path, params, key) {
  const items = [];
  const base = params.filter(([k]) => k !== 'page');
  if (!base.some(([k]) => k === 'limit')) base.push(['limit', path === '/events' ? '100' : '250']);
  let bytes = 0;
  for (let n = 1; ; n++) {
    if (n > MAX_PAGES)
      return {
        _total_items: items.length,
        _truncated: true,
        _note: `забрано ${MAX_PAGES} страниц, записей больше: сузьте фильтр или считайте через aggregate`,
        _embedded: { [key]: items },
      };
    let got;
    try {
      got = await page(io, path, [...base, ['page', String(n)]]);
    } catch (error) {
      // вышел общий срок вызова: собранное — с пометкой, что записей больше; ничего не собрано — ошибка
      if ((error?.code !== TIME_UP && error?.code !== PAGE_TIME_UP) || n === 1) throw error;
      if (error.code === PAGE_TIME_UP)
        return {
          _total_items: items.length,
          _truncated: true,
          _note: `забрано страниц: ${n - 1}, страница ${n} не ответила за ${error.seconds ?? 60} с: записей больше, сузьте фильтр или считайте через aggregate`,
          _embedded: { [key]: items },
        };
      return {
        _total_items: items.length,
        _truncated: true,
        _note: `забрано страниц: ${n - 1}, время вызова вышло: записей больше, сузьте фильтр или считайте через aggregate`,
        _embedded: { [key]: items },
      };
    }
    const data = got.data;
    if (!truthy(data)) break;
    bytes += got.bytes;
    if (bytes > MAX_BYTES)
      return {
        _total_items: items.length,
        _truncated: true,
        _note: `забрано страниц: ${n - 1}, дальше ответ больше 4 МБ: записей больше, сузьте фильтр или считайте через aggregate`,
        _embedded: { [key]: items },
      };
    const list = get(get(data, '_embedded', {}), key, []);
    if (Array.isArray(list)) for (const item of list) items.push(item);
    if (!Object.hasOwn(get(data, '_links', {}) ?? {}, 'next')) break;
  }
  return { _total_items: items.length, _embedded: { [key]: items } };
}

function rangeParams(prefix, from, to) {
  const out = [];
  if (!none(from)) out.push([`filter[${prefix}][from]`, str(unix(from))]);
  if (!none(to)) out.push([`filter[${prefix}][to]`, str(unix(to))]);
  return out;
}

function idsParams(name, value) {
  if (none(value)) return [];
  return (Array.isArray(value) ? value : [value]).map(v => [`${name}[]`, str(v)]);
}

// --- схемы, как в Python ---

const PAGE = {
  page: { type: 'integer', description: 'Страница (с 1)' },
  limit: { type: 'integer', description: 'Записей на странице (до 250, у событий до 100)' },
  all_pages: { type: 'boolean', description: 'Забрать все страницы одним ответом' },
};
const DATE = { type: ['integer', 'string'], description: 'unix-секунды или дата «ГГГГ-ММ-ДД [ЧЧ:ММ]» по Москве' };
const IDS = { type: ['integer', 'array'], items: { type: 'integer' } };
const ENTITY = { type: 'string', enum: ['leads', 'contacts', 'companies'] };
const REPORT_ARGS = {
  pipeline_id: {
    type: ['integer', 'array'],
    items: { type: 'integer' },
    description: 'Воронка или список; по умолчанию все неархивные',
  },
  from: { type: ['integer', 'string'], description: 'Начало периода ГГГГ-ММ-ДД (Москва); по умолчанию 30 дней назад' },
  to: { type: ['integer', 'string'], description: 'Конец периода ГГГГ-ММ-ДД включительно; по умолчанию сегодня' },
  responsible_user_id: { type: ['integer', 'array'], items: { type: 'integer' }, description: 'Только эти менеджеры' },
  abandon_days: {
    type: 'integer',
    description: 'Сколько дней без движения считать брошенной (по умолчанию из настроек)',
  },
};
const LEAD_WITH = { type: 'array', items: { type: 'string', enum: ['contacts', 'stage_times', 'loss_reason'] } };
// одна сделка: ещё и переписка (последние 30 звонков, сообщений и писем, дальше — list_communications)
const LEAD_GET_WITH = {
  type: 'array',
  items: { type: 'string', enum: ['contacts', 'stage_times', 'loss_reason', 'communications'] },
};

const LEAD_FILTERS = {
  query: {
    type: 'string',
    description:
      'Поиск, как строка «Поиск и фильтр» на доске: сделка, её поля, контакты, компания, примечания, письма и звонки; телефон в любом написании',
  },
  pipeline_id: { ...IDS, description: 'Воронка или список; без него — все воронки, и архивные тоже' },
  statuses: {
    type: 'array',
    items: {
      type: 'object',
      properties: { pipeline_id: { type: 'integer' }, status_id: { type: 'integer' } },
      required: ['pipeline_id'],
    },
    description: 'Этапы; без status_id — вся воронка',
  },
  responsible_user_id: { ...IDS, description: 'Ответственный: id или список' },
  created_by: { ...IDS, description: 'Кто создал: id или список (0 — не указан)' },
  updated_by: { ...IDS, description: 'Кто менял последним' },
  price_from: { type: 'number' },
  price_to: { type: 'number' },
  created_from: DATE,
  created_to: DATE,
  updated_from: DATE,
  updated_to: DATE,
  closed_from: { ...DATE, description: 'Закрыта (успех или отказ) не раньше; unix или ГГГГ-ММ-ДД по Москве' },
  closed_to: DATE,
  tags: { type: 'array', items: { type: 'string' }, description: 'Любой из тегов' },
  sources: { type: 'array', items: { type: 'string' }, description: "Источники, точное значение; '' — без источника" },
  custom_fields: {
    type: 'object',
    description: 'Свои поля: {"<id поля>": "часть текста"} или {"<id>": ["значение", …]}',
  },
  tasks: {
    type: 'string',
    enum: ['none', 'open', 'overdue'],
    description: 'Без открытых задач, с открытыми, с просроченными',
  },
  preset: {
    type: 'string',
    enum: ['open', 'won', 'lost', 'noTasks', 'overdue'],
    description: 'Быстрый фильтр доски: открытые, успешные, отказ, без задач, с просроченными',
  },
  name: { type: 'string', description: 'Часть названия' },
  contact_id: { ...IDS, description: 'Сделки этого контакта (основной или привязан)' },
  company_id: { ...IDS, description: 'Сделки этой компании' },
  only_deleted: { type: 'boolean', description: 'Сделки в корзине' },
};
const TASK_FILTERS = {
  query: { type: 'string', description: 'Поиск по задаче, сделке, контакту, компании, ответственному' },
  state: {
    type: 'string',
    enum: ['open', 'overdue', 'done', 'all'],
    description: 'Вкладка экрана задач; по умолчанию все (или по is_completed)',
  },
  ids: { type: 'array', items: { type: 'integer' } },
  entity_type: { type: 'string', enum: ['leads', 'contacts', 'companies'] },
  entity_id: { ...IDS, description: 'id записей entity_type (без entity_type — сделки)' },
  is_completed: { type: 'boolean' },
  responsible_user_id: { ...IDS, description: 'Ответственный: id или список' },
  created_by: { ...IDS, description: 'Кто поставил' },
  pipeline_id: { ...IDS, description: 'Задачи сделок этих воронок' },
  status_id: { type: 'integer', description: 'Задачи сделок на этом этапе' },
  task_type: { type: 'array', items: { type: 'string' }, description: 'Типы задач, например Звонок, Встреча' },
  is_important: { type: 'boolean' },
  created_from: DATE,
  created_to: DATE,
  due_from: { ...DATE, description: 'Срок не раньше' },
  due_to: DATE,
  completed_from: { ...DATE, description: 'Выполнена не раньше' },
  completed_to: DATE,
  only_deleted: { type: 'boolean', description: 'Задачи в корзине' },
};
const ENTITY_FILTERS = {
  query: {
    type: 'string',
    description:
      'Поиск: имя, телефон в любом написании, почта, должность, сайт, адрес, теги, свои поля; контакт — и по названию своей компании',
  },
  ids: { type: 'array', items: { type: 'integer' } },
  responsible_user_id: {
    type: ['integer', 'array', 'string'],
    items: { type: 'integer' },
    description: 'id, список или "unassigned" — без ответственного',
  },
  tags: { type: 'array', items: { type: 'string' }, description: 'Любой из тегов' },
  preset: {
    type: 'string',
    enum: ['no_tasks', 'overdue', 'no_deals'],
    description: 'Без открытых задач, с просроченными, без сделок',
  },
  created_from: DATE,
  created_to: DATE,
  only_deleted: { type: 'boolean', description: 'Записи в корзине' },
};
const UNSORTED_FILTERS = {
  query: { type: 'string', description: 'Поиск по названию, имени, компании, почте, сайту; телефон в любом написании' },
  pipeline_id: { ...IDS, description: 'Воронка или список; без него — все' },
  state: {
    type: 'string',
    enum: ['pending', 'suspicious', 'accepted', 'rejected', 'all'],
    description: 'По умолчанию pending — ждут разбора; suspicious — под подозрением (спам?), причина в поле suspicious',
  },
  source: { type: 'string', description: 'Источник заявки, точное значение' },
  created_from: DATE,
  created_to: DATE,
  resolved_from: DATE,
  resolved_to: DATE,
};
const WITH_TOTAL = {
  with_total: { type: 'boolean', description: 'Добавить _total_items — сколько записей под фильтром всего' },
};

// --- инструменты чтения ---

const listUsers = (a, io) =>
  collect(
    io,
    '/users',
    [
      ['page', get(a, 'page')],
      ['limit', get(a, 'limit')],
    ],
    'users',
    get(a, 'all_pages', true),
  );

function statusParams(statuses) {
  const params = [];
  each(statuses).forEach((s, i) => {
    params.push([`filter[statuses][${i}][pipeline_id]`, str(need(s, 'pipeline_id'))]);
    if (truthy(get(s, 'status_id'))) params.push([`filter[statuses][${i}][status_id]`, str(s.status_id)]);
  });
  return params;
}

function priceParams(a) {
  const params = [];
  if (!none(get(a, 'price_from'))) params.push(['filter[price][from]', str(a.price_from)]);
  if (!none(get(a, 'price_to'))) params.push(['filter[price][to]', str(a.price_to)]);
  return params;
}

// фильтры доски сделок: теги, источники, свои поля, задачи, быстрые фильтры, контакт и компания
function leadScreenFilters(a) {
  const params = [];
  for (const tag of each(get(a, 'tags'))) params.push(['filter[tags][]', tag]);
  for (const source of each(get(a, 'sources'))) params.push(['filter[sources][]', source]);
  const fields = get(a, 'custom_fields');
  if (truthy(fields)) {
    if (!isDict(fields)) throw new Error('custom_fields: нужен объект');
    for (const [fieldId, value] of Object.entries(fields)) {
      if (Array.isArray(value)) for (const v of value) params.push([`filter[custom_fields][${fieldId}][]`, str(v)]);
      else params.push([`filter[custom_fields][${fieldId}]`, str(value)]);
    }
  }
  for (const key of ['tasks', 'preset', 'name']) if (truthy(get(a, key))) params.push([`filter[${key}]`, a[key]]);
  params.push(...idsParams('filter[contact_id]', get(a, 'contact_id')));
  params.push(...idsParams('filter[company_id]', get(a, 'company_id')));
  params.push(...idsParams('filter[updated_by]', get(a, 'updated_by')));
  return params;
}

const joinWith = list => each(list).map(str).join(',');

function listLeads(a, io) {
  const params = [
    ['page', get(a, 'page')],
    ['limit', get(a, 'limit')],
    ['query', get(a, 'query')],
  ];
  params.push(...idsParams('filter[pipeline_id]', get(a, 'pipeline_id')));
  params.push(...statusParams(get(a, 'statuses')));
  params.push(...idsParams('filter[id]', get(a, 'ids')));
  params.push(...idsParams('filter[responsible_user_id]', get(a, 'responsible_user_id')));
  params.push(...idsParams('filter[created_by]', get(a, 'created_by')));
  params.push(...priceParams(a));
  params.push(...rangeParams('updated_at', get(a, 'updated_from'), get(a, 'updated_to')));
  params.push(...rangeParams('created_at', get(a, 'created_from'), get(a, 'created_to')));
  params.push(...rangeParams('closed_at', get(a, 'closed_from'), get(a, 'closed_to')));
  params.push(...leadScreenFilters(a));
  if (truthy(get(a, 'order_by'))) params.push([`order[${str(a.order_by)}]`, get(a, 'order', 'asc')]);
  const withList = [...each(get(a, 'with')), ...(truthy(get(a, 'only_deleted')) ? ['only_deleted'] : [])];
  if (withList.length) params.push(['with', joinWith(withList)]);
  if (truthy(get(a, 'with_total'))) params.push(['with_total', '1']);
  return collect(io, '/leads', params, 'leads', get(a, 'all_pages'));
}

function getLead(a, io) {
  const params = truthy(get(a, 'with')) ? [['with', joinWith(a.with)]] : [];
  return api(io, `/leads/${int(need(a, 'lead_id'), 'lead_id')}`, params);
}

function listEvents(a, io) {
  const params = [
    ['page', get(a, 'page')],
    ['limit', get(a, 'limit')],
  ];
  if (truthy(get(a, 'entity'))) params.push(['filter[entity][]', a.entity]);
  params.push(...idsParams('filter[entity_id]', get(a, 'entity_id')));
  if (truthy(get(a, 'type'))) params.push(['filter[type]', a.type]);
  if (truthy(get(a, 'pipeline_id'))) params.push(['filter[pipeline_id]', str(a.pipeline_id)]);
  if (truthy(get(a, 'to_status_id')))
    params.push(['filter[value_after][leads_statuses][0][status_id]', str(a.to_status_id)]);
  if (truthy(get(a, 'from_status_id')))
    params.push(['filter[value_before][leads_statuses][0][status_id]', str(a.from_status_id)]);
  params.push(...rangeParams('created_at', get(a, 'created_from'), get(a, 'created_to')));
  if (truthy(get(a, 'order'))) params.push(['order[created_at]', a.order]);
  return collect(io, '/events', params, 'events', get(a, 'all_pages'));
}

function listNotes(a, io) {
  const entity = get(a, 'entity', 'leads');
  const params = [
    ['page', get(a, 'page')],
    ['limit', get(a, 'limit')],
  ];
  params.push(...idsParams('filter[entity_id]', get(a, 'entity_id', get(a, 'lead_id'))));
  params.push(...idsParams('filter[note_type]', get(a, 'note_type')));
  params.push(...rangeParams('updated_at', get(a, 'created_from'), get(a, 'created_to')));
  return collect(io, `/${str(entity)}/notes`, params, 'notes', get(a, 'all_pages'));
}

const listTags = (a, io) =>
  collect(io, `/${str(get(a, 'entity', 'leads'))}/tags`, [['query', get(a, 'query')]], 'tags', true);

// фильтры экрана задач: вкладка, ответственные, авторы, типы, воронка, этап, важные, сроки, поиск
function taskFilters(a) {
  const params = [['query', get(a, 'query')]];
  if (truthy(get(a, 'state'))) params.push(['filter[state]', a.state]);
  params.push(...idsParams('filter[id]', get(a, 'ids')));
  params.push(...idsParams('filter[responsible_user_id]', get(a, 'responsible_user_id')));
  params.push(...idsParams('filter[created_by]', get(a, 'created_by')));
  params.push(...idsParams('filter[pipeline_id]', get(a, 'pipeline_id')));
  if (truthy(get(a, 'status_id'))) params.push(['filter[status_id]', str(a.status_id)]);
  for (const type of each(get(a, 'task_type'))) params.push(['filter[task_type][]', type]);
  if (truthy(get(a, 'is_important'))) params.push(['filter[is_important]', '1']);
  params.push(...rangeParams('created_at', get(a, 'created_from'), get(a, 'created_to')));
  params.push(...rangeParams('complete_till', get(a, 'due_from'), get(a, 'due_to')));
  params.push(...rangeParams('completed_at', get(a, 'completed_from'), get(a, 'completed_to')));
  return params;
}

function listTasks(a, io) {
  const params = [
    ['page', get(a, 'page')],
    ['limit', get(a, 'limit')],
  ];
  if (truthy(get(a, 'entity_type'))) params.push(['filter[entity_type]', a.entity_type]);
  params.push(...idsParams('filter[entity_id]', get(a, 'entity_id')));
  if (!none(get(a, 'is_completed'))) params.push(['filter[is_completed]', truthy(a.is_completed) ? '1' : '0']);
  params.push(...taskFilters(a));
  const withList = [
    ...(truthy(get(a, 'only_deleted')) ? ['only_deleted'] : []),
    ...(truthy(get(a, 'with_checklist')) ? ['checklist'] : []),
  ];
  if (withList.length) params.push(['with', withList.join(',')]);
  if (truthy(get(a, 'with_total'))) params.push(['with_total', '1']);
  return collect(io, '/tasks', params, 'tasks', get(a, 'all_pages'));
}

function ownerParams(owner) {
  return owner === 'unassigned'
    ? [['filter[responsible_user_id][]', 'unassigned']]
    : idsParams('filter[responsible_user_id]', owner);
}

const entityList = path => (a, io) => {
  const params = [
    ['page', get(a, 'page')],
    ['limit', get(a, 'limit')],
    ['query', get(a, 'query')],
  ];
  params.push(...idsParams('filter[id]', get(a, 'ids')));
  params.push(...ownerParams(get(a, 'responsible_user_id')));
  for (const tag of each(get(a, 'tags'))) params.push(['filter[tags][]', tag]);
  if (truthy(get(a, 'preset'))) params.push(['filter[preset]', a.preset]);
  params.push(...rangeParams('created_at', get(a, 'created_from'), get(a, 'created_to')));
  const withList = [
    ...(truthy(get(a, 'with_leads')) ? ['leads'] : []),
    ...(truthy(get(a, 'only_deleted')) ? ['only_deleted'] : []),
  ];
  if (withList.length) params.push(['with', withList.join(',')]);
  if (truthy(get(a, 'with_total'))) params.push(['with_total', '1']);
  return collect(io, `/${path}`, params, path, get(a, 'all_pages'));
};

const entityGet = (path, key) => (a, io) => api(io, `/${path}/${int(need(a, key), key)}`, [['with', 'leads']]);

async function search(a, io) {
  const q = need(a, 'query');
  const out = {};
  for (const kind of ['leads', 'contacts', 'companies']) {
    const data = await api(io, `/${kind}`, [
      ['query', q],
      ['limit', '25'],
    ]);
    out[kind] = get(get(truthy(data) ? data : {}, '_embedded', {}), kind, []);
  }
  return out;
}

function stageTimes(a, io) {
  const params = [['pipeline_id', str(int(need(a, 'pipeline_id'), 'pipeline_id'))]];
  if (!none(get(a, 'from'))) params.push(['from', str(unix(a.from))]);
  if (!none(get(a, 'to'))) params.push(['to', str(unix(a.to))]);
  params.push(...idsParams('responsible_user_id', get(a, 'responsible_user_id')));
  return api(io, '/today/stage_times', params);
}

// дата отчёта: ГГГГ-ММ-ДД как есть, остальное — через unix (Москва)
function day(value) {
  if (none(value) || value === '') return null;
  const text = str(value).trim();
  if (text.length === 10 && text[4] === '-' && text[7] === '-') return text;
  return str(unix(value));
}

function reportParams(a) {
  const params = idsParams('pipeline_id', get(a, 'pipeline_id'));
  params.push(['from', day(get(a, 'from'))], ['to', day(get(a, 'to'))]);
  params.push(...idsParams('responsible_user_id', get(a, 'responsible_user_id')));
  if (truthy(get(a, 'abandon_days'))) params.push(['abandon_days', str(int(a.abandon_days, 'abandon_days'))]);
  return params;
}

function report(a, io) {
  const params = reportParams(a);
  if (truthy(get(a, 'with_deals'))) params.push(['with', 'deals']);
  // как экран: по умолчанию «Все сделки», new — только новые лиды периода (API v4 без scope — прежний new)
  params.push(['scope', get(a, 'scope') === 'new' ? 'new' : 'all']);
  return api(io, '/today/report', params);
}

function unsortedFilters(a) {
  const params = idsParams('filter[pipeline_id]', get(a, 'pipeline_id'));
  if (truthy(get(a, 'state'))) params.push(['filter[state]', a.state]);
  if (truthy(get(a, 'source'))) params.push(['filter[source]', a.source]);
  params.push(...rangeParams('created_at', get(a, 'created_from'), get(a, 'created_to')));
  params.push(...rangeParams('resolved_at', get(a, 'resolved_from'), get(a, 'resolved_to')));
  return params;
}

function listUnsorted(a, io) {
  const params = [
    ['page', get(a, 'page')],
    ['limit', get(a, 'limit')],
    ['query', get(a, 'query')],
  ];
  params.push(...unsortedFilters(a));
  if (truthy(get(a, 'order'))) params.push(['order[created_at]', a.order]);
  return collect(io, '/leads/unsorted', params, 'unsorted', get(a, 'all_pages'));
}

function listHistory(a, io) {
  const params = [
    ['page', get(a, 'page')],
    ['limit', get(a, 'limit')],
    ['query', get(a, 'query')],
  ];
  if (truthy(get(a, 'entity_type'))) params.push(['filter[entity_type]', a.entity_type]);
  params.push(...idsParams('filter[entity_id]', get(a, 'entity_id')));
  params.push(...idsParams('filter[pipeline_id]', get(a, 'pipeline_id')));
  params.push(...idsParams('filter[created_by]', get(a, 'created_by')));
  params.push(...rangeParams('created_at', get(a, 'created_from'), get(a, 'created_to')));
  return collect(io, '/today/history', params, 'history', get(a, 'all_pages'));
}

function aggregate(a, io) {
  const entity = need(a, 'entity');
  const params = [
    ['entity', entity],
    ['page', get(a, 'page')],
    ['limit', get(a, 'limit')],
  ];
  for (const g of each(get(a, 'group_by'))) params.push(['group_by[]', g]);
  if (!none(get(a, 'tz_offset'))) params.push(['tz_offset', str(int(a.tz_offset, 'tz_offset'))]);
  const f = truthy(get(a, 'filter')) ? a.filter : {};
  if (!isDict(f)) throw new Error('filter: нужен объект');
  if (entity === 'leads') {
    params.push(['query', get(f, 'query')]);
    params.push(...idsParams('filter[pipeline_id]', get(f, 'pipeline_id')));
    params.push(...statusParams(get(f, 'statuses')));
    params.push(...idsParams('filter[responsible_user_id]', get(f, 'responsible_user_id')));
    params.push(...idsParams('filter[created_by]', get(f, 'created_by')));
    params.push(...priceParams(f));
    for (const name of ['created', 'updated', 'closed'])
      params.push(...rangeParams(`${name}_at`, get(f, `${name}_from`), get(f, `${name}_to`)));
    params.push(...leadScreenFilters(f));
    if (truthy(get(f, 'only_deleted'))) params.push(['with', 'only_deleted']);
  } else if (entity === 'tasks') {
    if (!none(get(f, 'is_completed'))) params.push(['filter[is_completed]', truthy(f.is_completed) ? '1' : '0']);
    if (truthy(get(f, 'entity_type'))) params.push(['filter[entity_type]', f.entity_type]);
    params.push(...taskFilters(f));
  } else if (entity === 'contacts' || entity === 'companies') {
    params.push(['query', get(f, 'query')]);
    params.push(...ownerParams(get(f, 'responsible_user_id')));
    for (const tag of each(get(f, 'tags'))) params.push(['filter[tags][]', tag]);
    if (truthy(get(f, 'preset'))) params.push(['filter[preset]', f.preset]);
    params.push(...rangeParams('created_at', get(f, 'created_from'), get(f, 'created_to')));
  } else if (entity === 'unsorted') {
    params.push(['query', get(f, 'query')]);
    params.push(...unsortedFilters(f));
  }
  return api(io, '/today/aggregate', params);
}

// --- инструменты записи: обычные маршруты /api, права роли сотрудника ---

function needId(a, name) {
  const value = get(a, name);
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0)
    throw new Error(`${name}: нужен номер записи`);
  return value;
}

function needText(a, what) {
  const text = get(a, 'text');
  if (typeof text !== 'string' || !text.trim()) throw new Error(`text: нужен текст ${what}`);
  return text;
}

async function moveLeadStage(a, io) {
  const body = { stage_id: needId(a, 'status_id') };
  if (!none(get(a, 'loss_reason'))) body.loss_reason = a.loss_reason;
  await call(io, 'PATCH', `/api/deals/${needId(a, 'lead_id')}`, body);
  return { ok: true, lead_id: a.lead_id, status_id: a.status_id };
}

function addTask(a, io) {
  const text = needText(a, 'задачи');
  const due = unix(get(a, 'complete_till'));
  if (due === null) throw new Error('complete_till: нужен срок задачи');
  const body = { title: text.trim(), due_at: new Date(due * 1000).toISOString().replace(/\.\d{3}Z$/, '.000Z') };
  for (const [field, key] of [
    ['lead_id', 'deal_id'],
    ['contact_id', 'contact_id'],
    ['company_id', 'company_id'],
    ['responsible_user_id', 'owner_id'],
  ])
    if (!none(get(a, field))) body[key] = needId(a, field);
  if (truthy(get(a, 'task_type'))) body.task_type = a.task_type;
  return call(io, 'POST', '/api/tasks', body);
}

function completeTask(a, io) {
  const body = { completed: true };
  if (truthy(get(a, 'result'))) body.result = a.result;
  return call(io, 'PATCH', `/api/tasks/${needId(a, 'task_id')}`, body);
}

function addNote(a, io) {
  const text = needText(a, 'примечания');
  return call(io, 'POST', `/api/deals/${needId(a, 'lead_id')}/notes`, { body: text });
}

// --- список: порядок, имена, описания и схемы — как в today_crm_mcp.py ---

const v4 = (...paths) => paths.map(p => `GET /api/v4${p}`);
const ENTITIES = ['leads', 'contacts', 'companies'];
const tool = (name, description, properties, required, routes, run, write = false) => ({
  name,
  description,
  properties,
  required,
  write,
  routes,
  run,
});

const READ_TOOLS = [
  tool('get_account', 'Аккаунт today CRM: название, типы задач, группы', {}, [], v4('/account'), (a, io) =>
    api(io, '/account', [['with', 'users_groups,task_types']]),
  ),
  tool('list_users', 'Пользователи CRM (по умолчанию все сразу)', { ...PAGE }, [], v4('/users'), listUsers),
  tool(
    'list_pipelines',
    'Воронки и их этапы (statuses), как GET /leads/pipelines; is_archive — воронка в архиве',
    {},
    [],
    v4('/leads/pipelines'),
    (a, io) => api(io, '/leads/pipelines'),
  ),
  tool(
    'get_pipeline',
    'Одна воронка с этапами',
    { pipeline_id: { type: 'integer' } },
    ['pipeline_id'],
    v4('/leads/pipelines/:id'),
    (a, io) => api(io, `/leads/pipelines/${int(need(a, 'pipeline_id'), 'pipeline_id')}`),
  ),
  tool(
    'list_leads',
    'Сделки, как GET /leads, с фильтрами доски today CRM (теги, источники, свои поля, задачи, быстрые фильтры) — отбор тот же, что на экране. У сделки created_by/updated_by — кто создал и кто менял последним, closest_task_at — срок ближайшей открытой задачи, closed_at — дата закрытия, loss_reason — причина отказа. with: contacts, stage_times (время на каждом этапе и путь по этапам), loss_reason',
    {
      ...PAGE,
      ...LEAD_FILTERS,
      ids: { type: 'array', items: { type: 'integer' } },
      order_by: {
        type: 'string',
        enum: [
          'id',
          'created_at',
          'updated_at',
          'price',
          'name',
          'status_id',
          'pipeline_id',
          'responsible_user_id',
          'source',
          'loss_reason',
          'tags',
          'contact',
          'company',
        ],
      },
      order: { type: 'string', enum: ['asc', 'desc'] },
      with: LEAD_WITH,
      ...WITH_TOTAL,
    },
    [],
    v4('/leads'),
    listLeads,
  ),
  tool(
    'get_lead',
    'Одна сделка; with: contacts, stage_times, loss_reason, communications (последние 30 звонков, сообщений и писем; дальше — list_communications с before_id из communications_next_before_id)',
    { lead_id: { type: 'integer' }, with: LEAD_GET_WITH },
    ['lead_id'],
    v4('/leads/:id'),
    getLead,
  ),
  tool(
    'list_events',
    'События сделок, как GET /events: попадание в воронку и смена этапа, смена суммы, ответственного, названия, тегов, контакта и компании, причины отказа, доп. полей, удаление и восстановление (value_before/value_after). Без type — все. Новые сверху, order=asc — старые сверху',
    {
      ...PAGE,
      entity: { type: 'string', enum: ['lead'] },
      entity_id: { type: ['integer', 'array'], items: { type: 'integer' }, description: 'id сделки или список' },
      type: {
        type: 'string',
        description:
          'Через запятую: lead_added, lead_status_changed, sale_field_changed (сумма), entity_responsible_changed, name_field_changed, entity_tag_added, entity_tag_deleted, entity_linked, entity_unlinked (контакт, компания), loss_reason_changed, lead_deleted, lead_restored, custom_field_value_changed или custom_field_<id>_value_changed',
      },
      pipeline_id: { type: 'integer', description: 'Только сделки, которые сейчас в этой воронке' },
      to_status_id: { type: 'integer', description: 'Переход В этот этап' },
      from_status_id: { type: 'integer', description: 'Переход ИЗ этого этапа' },
      created_from: DATE,
      created_to: DATE,
      order: { type: 'string', enum: ['asc', 'desc'] },
    },
    [],
    v4('/events'),
    listEvents,
  ),
  tool(
    'list_notes',
    'Примечания, как GET /{entity}/notes. Сделки: common, call_in/call_out, message_in/message_out, email_in/email_out, attachment; контакты и компании: common, attachment. Файлы заметки или сообщения — в params.attachments, закреп — is_pinned, важное — is_important',
    {
      ...PAGE,
      entity: { ...ENTITY, description: 'Чьи примечания, по умолчанию leads' },
      entity_id: { ...IDS, description: 'id записи или список' },
      lead_id: { ...IDS, description: 'Старое имя entity_id для сделок' },
      note_type: { type: ['string', 'array'], items: { type: 'string' } },
      created_from: DATE,
      created_to: DATE,
    },
    [],
    v4(...ENTITIES.map(e => `/${e}/notes`)),
    listNotes,
  ),
  tool(
    'list_loss_reasons',
    'Справочник причин отказа, как GET /leads/loss_reasons; is_hidden — скрыта из выбора',
    {},
    [],
    v4('/leads/loss_reasons'),
    (a, io) => api(io, '/leads/loss_reasons'),
  ),
  tool(
    'list_tags',
    'Теги, которые стоят на записях (сделки, контакты или компании), все сразу',
    {
      entity: { ...ENTITY, description: 'По умолчанию leads' },
      query: { type: 'string', description: 'Часть названия' },
    },
    [],
    v4(...ENTITIES.map(e => `/${e}/tags`)),
    listTags,
  ),
  tool(
    'list_tasks',
    'Задачи, как GET /tasks, с фильтрами экрана задач — отбор тот же, что на экране (задачи удалённых сделок, контактов и компаний не видны). created_by — кто поставил, is_important — важная; with_checklist — пункты чек-листа задачи и кто их отметил',
    {
      ...PAGE,
      ...TASK_FILTERS,
      ...WITH_TOTAL,
      with_checklist: {
        type: 'boolean',
        description:
          'Пункты чек-листа задачи и кто их отметил: _embedded.checklist — id, text, is_done, done_at (unix-секунды), done_by (id сотрудника); у задач корзины пусто',
      },
    },
    [],
    v4('/tasks'),
    listTasks,
  ),
  tool(
    'list_contacts',
    'Контакты, отбор как в списке «Контакты и компании»; телефоны и почты в custom_fields_values (PHONE, EMAIL)',
    { ...PAGE, ...ENTITY_FILTERS, with_leads: { type: 'boolean' }, ...WITH_TOTAL },
    [],
    v4('/contacts'),
    entityList('contacts'),
  ),
  tool(
    'get_contact',
    'Один контакт со сделками',
    { contact_id: { type: 'integer' } },
    ['contact_id'],
    v4('/contacts/:id'),
    entityGet('contacts', 'contact_id'),
  ),
  tool(
    'list_companies',
    'Компании, отбор как в списке «Контакты и компании»',
    { ...PAGE, ...ENTITY_FILTERS, with_leads: { type: 'boolean' }, ...WITH_TOTAL },
    [],
    v4('/companies'),
    entityList('companies'),
  ),
  tool(
    'get_company',
    'Одна компания со сделками',
    { company_id: { type: 'integer' } },
    ['company_id'],
    v4('/companies/:id'),
    entityGet('companies', 'company_id'),
  ),
  tool(
    'list_custom_fields',
    'Дополнительные поля',
    { entity: { type: 'string', enum: ['leads', 'contacts', 'companies'] } },
    ['entity'],
    v4(...ENTITIES.map(e => `/${e}/custom_fields`)),
    (a, io) => api(io, `/${str(need(a, 'entity'))}/custom_fields`),
  ),
  tool(
    'list_unsorted',
    'Неразобранное: входящие заявки, как GET /leads/unsorted, отбор как на экране заявок. status — pending (ждёт), accepted (принята, _embedded.leads — созданная сделка), rejected; metadata — название, имя, компания, телефон, почта, сайт, сообщение; _total_items — сколько всего',
    { ...PAGE, ...UNSORTED_FILTERS, order: { type: 'string', enum: ['asc', 'desc'] } },
    [],
    v4('/leads/unsorted'),
    listUnsorted,
  ),
  tool(
    'list_history',
    'Журнал изменений сделок, контактов и компаний — строки ленты карточки, как их видит человек (то же, что вкладка «События» в «Аналитике»). Новые сверху; _total_items — сколько всего. Удалённые записи не попадают',
    {
      ...PAGE,
      entity_type: { type: 'string', enum: ['leads', 'contacts', 'companies'], description: 'Без него — все три' },
      entity_id: { ...IDS, description: 'id записей entity_type' },
      pipeline_id: { ...IDS, description: 'Только сделки этих воронок' },
      created_by: { ...IDS, description: 'Кто менял; 0 — система' },
      created_from: DATE,
      created_to: DATE,
      query: { type: 'string', description: 'Часть текста строки' },
    },
    [],
    v4('/today/history'),
    listHistory,
  ),
  tool(
    'aggregate',
    'Подсчёт с группировкой для любых отчётов: число записей (у сделок ещё price_sum, price_avg, price_min, price_max) по группам при любом фильтре, который понимает список этой сущности. Сделки: status_id, pipeline_id, status_kind (active|won|lost), responsible_user_id, created_by, updated_by, source, loss_reason, company_id, contact_id, tag, custom_field_<id>, created_|updated_|closed_ + day|week|month|quarter|year. Задачи: responsible_user_id, created_by, task_type, is_completed, is_overdue, is_important, entity_type, lead_id, pipeline_id, status_id, created_|complete_till_|completed_ + день…год. Контакты и компании: responsible_user_id, company_id (контакты), tag, custom_field_<id>, created_*. Неразобранное: pipeline_id, status, source, resolved_by, lead_id, created_|resolved_ + день…год. До трёх группировок; без group_by — только итог _total. По tag запись входит в группу каждого своего тега, поэтому сумма групп может быть больше итога. _total_groups и _has_more — групп всего и есть ли ещё страница',
    {
      entity: { type: 'string', enum: ['leads', 'tasks', 'contacts', 'companies', 'unsorted'] },
      group_by: { type: 'array', items: { type: 'string' }, maxItems: 3 },
      filter: {
        type: 'object',
        description:
          'Те же поля, что у list_leads, list_tasks, list_contacts/list_companies или list_unsorted для этой сущности',
      },
      tz_offset: { type: 'integer', description: 'Часовой пояс для дат в минутах от UTC, по умолчанию 180 (Москва)' },
      page: { type: 'integer' },
      limit: { type: 'integer', description: 'Групп на странице, по умолчанию 500, до 5000' },
    },
    ['entity'],
    v4('/today/aggregate'),
    aggregate,
  ),
  tool(
    'search',
    'Поиск по сделкам, контактам и компаниям сразу',
    { query: { type: 'string' } },
    ['query'],
    v4(...ENTITIES.map(e => `/${e}`)),
    search,
  ),
  tool(
    'stage_times',
    'Время на этапах по воронке: сколько сделок на этапе сейчас, сколько зашло за период, медиана и среднее время на этапе календарно и в рабочие часы (*_business_seconds), куда уходили с этапа (exits: forward, back, won, lost, other_pipeline; forward_pct, lost_pct), кто застрял дольше всех. С периодом время и выходы — по сделкам, ушедшим с этапа за период, как «Время на этапе» в отчёте',
    {
      pipeline_id: { type: 'integer' },
      from: DATE,
      to: DATE,
      responsible_user_id: { ...IDS, description: 'Только сделки этих ответственных' },
    },
    ['pipeline_id'],
    v4('/today/stage_times'),
    stageTimes,
  ),
  tool(
    'report',
    'Отчёт, как в разделе «Отчёты», те же цифры, что на экране: лиды, реакция в рабочее и нерабочее время, воронка с конверсией из этапа в этап (funnel), выигранные и проигранные, цикл сделки, средний чек, выручка, причины отказа, брошенные, по менеджерам, выводы директору (ceo). Работа — только действия людей: действия сотрудника через его личный ключ MCP или API считаются его работой, записи без автора (загрузка, перенос) и служебных учёток — нет. В исходящих воронках (outbound: база, холодные сообщения) leads — сколько загружено в базу, объём работы — first_touches; этапы базы до первого касания не считаются брошенными и без задачи. with_deals — ещё и каждая сделка периода',
    {
      ...REPORT_ARGS,
      scope: {
        type: 'string',
        enum: ['new', 'all'],
        description:
          'all (по умолчанию, как экран) — вся работа за период во всех сделках, как «Все сделки»: воронка — сколько сделок пришло на этап, won_pct — успешные из закрытых за период, worked — сделок в работе; new — только новые лиды периода',
      },
      with_deals: { type: 'boolean' },
    },
    [],
    v4('/today/report'),
    report,
  ),
  tool(
    'compare_managers',
    'Сравнение менеджеров, как «Отчёты → Сравнение»: те же метрики по каждому менеджеру и прошлый период',
    REPORT_ARGS,
    [],
    v4('/today/report/compare'),
    (a, io) => api(io, '/today/report/compare', reportParams(a)),
  ),
  tool(
    'reaction',
    'Скорость реакции: от появления сделки до первого касания человеком по каждой сделке и по менеджерам, календарно и в рабочие часы; сколько ждут нетронутые; разбор входящих заявок; просроченные задачи по ответственным. В исходящих воронках (outbound_pipeline_id) это время от загрузки в базу до первого сообщения, смотрите median_seconds календарно: экран показывает его в днях',
    REPORT_ARGS,
    [],
    v4('/today/reaction'),
    (a, io) => api(io, '/today/reaction', reportParams(a)),
  ),
];

const WRITE_TOOLS = [
  tool(
    'move_lead_stage',
    'Перенести сделку на другой этап. Для этапа «Закрыто и не реализовано» нужна причина отказа из справочника (list_loss_reasons). Работает в пределах прав сотрудника-владельца ключа',
    {
      lead_id: { type: 'integer' },
      status_id: { type: 'integer', description: 'id этапа (list_pipelines)' },
      loss_reason: { type: 'string', description: 'Причина отказа, только для этапа отказа' },
    },
    ['lead_id', 'status_id'],
    ['PATCH /api/deals/:id'],
    moveLeadStage,
    true,
  ),
  tool(
    'add_task',
    'Поставить задачу. Привязка — к сделке, контакту или компании (lead_id, contact_id, company_id; компания только без сделки и контакта). Без responsible_user_id исполнитель — владелец ключа. Возвращает id задачи',
    {
      text: { type: 'string', description: 'Что сделать' },
      complete_till: DATE,
      lead_id: { type: 'integer' },
      contact_id: { type: 'integer' },
      company_id: { type: 'integer' },
      responsible_user_id: { type: 'integer', description: 'Исполнитель; по умолчанию владелец ключа' },
      task_type: { type: 'string', description: 'Тип задачи из get_account, по умолчанию «Связаться»' },
    },
    ['text', 'complete_till'],
    ['POST /api/tasks'],
    addTask,
    true,
  ),
  tool(
    'complete_task',
    'Отметить задачу выполненной, по желанию с результатом',
    { task_id: { type: 'integer' }, result: { type: 'string', description: 'Результат задачи' } },
    ['task_id'],
    ['PATCH /api/tasks/:id'],
    completeTask,
    true,
  ),
  tool(
    'add_note',
    'Добавить примечание в сделку. В журнале действие подписано «через MCP»',
    { lead_id: { type: 'integer' }, text: { type: 'string' } },
    ['lead_id', 'text'],
    ['POST /api/deals/:id/notes'],
    addNote,
    true,
  ),
];

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

// --- загрузка таблиц: расширение сервера, в Python-скрипте mcp/today_crm_mcp.py их нет ---
// Три инструмента зовут маршруты /api/import/… тем же ключом: ни одной своей проверки прав здесь нет. Тексты ошибок
// маршрута отдаются как есть (400, 403, 404, 409, 503), у 409 «в плане есть ошибки» — вместе с проблемами плана.

async function importCall(io, method, path, body, { read = false } = {}) {
  const res = await io.call(method, path, body);
  const text = res.text ?? '';
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // не JSON — текст как есть
  }
  if (res.status >= 200 && res.status < 300) return data;
  const message = isDict(data) && typeof data.error === 'string' ? data.error : cut(text);
  if (res.status === 401) throw new Error(`Ключ не действует: ${message}`);
  // чтение отвечает, как прежние инструменты чтения: «today CRM ответила 403: …»; запись — «Нет прав: …»
  if (res.status === 403) throw new Error(read ? `today CRM ответила 403: ${cut(text)}` : `Нет прав: ${message}`);
  // у плана с ошибками (409) агенту нужны сами проблемы: номер строки и причина
  if (res.status === 409 && isDict(data) && Array.isArray(data.problems))
    throw new Error(
      `${message}\n${JSON.stringify({ status: data.status, problems: data.problems, problems_total: data.problems_total, warnings: data.warnings })}`,
    );
  throw new Error(message);
}

const planPath = id => `/api/import/plans/${int(id, 'plan_id')}`;

async function importPreview(a, io) {
  const planId = get(a, 'plan_id');
  if (truthy(get(a, 'cancel'))) {
    if (none(planId)) throw new Error('plan_id: нужен номер плана, который снять');
    return importCall(io, 'POST', `${planPath(planId)}/cancel`, {});
  }
  const rows = get(a, 'rows');
  const body = {};
  if (!none(rows)) body.rows = rows;
  if (!none(get(a, 'columns'))) body.columns = get(a, 'columns');
  if (truthy(get(a, 'done'))) body.done = true;
  if (none(planId)) {
    if (none(get(a, 'kind')) || none(get(a, 'settings')))
      throw new Error('Для нового плана нужны kind и settings (справка: import_help). Для существующего — plan_id');
    return importCall(io, 'POST', '/api/import/plans', { kind: a.kind, settings: a.settings, ...body });
  }
  if (!none(get(a, 'settings')) || !none(get(a, 'kind')))
    throw new Error('Настройки задаются только в первом вызове: другие настройки — новый план (без plan_id)');
  if (!none(rows)) return importCall(io, 'POST', `${planPath(planId)}/rows`, body);
  if (body.done) return importCall(io, 'POST', `${planPath(planId)}/compute`, {});
  return importCall(io, 'GET', planPath(planId));
}

const importApply = (a, io) => importCall(io, 'POST', `${planPath(need(a, 'plan_id'))}/apply`, {});
const importHelp = (_a, io) => importCall(io, 'GET', '/api/import/help', undefined, { read: true });

// копирование: request_id — защита от повтора (server/routes/copy.js, onceRoute). Тот же request_id второй
// раз ничего не копирует и возвращает прежний итог с repeated: true
function needRequestId(a) {
  const value = get(a, 'request_id');
  if (typeof value !== 'string' || !value.trim() || value.length > 100)
    throw new Error('request_id: нужна строка до 100 знаков, своя на каждое новое копирование');
  return value;
}
function copyOwner(a) {
  return none(get(a, 'responsible_user_id')) ? null : needId(a, 'responsible_user_id');
}
function copyPipelineTool(a, io) {
  const id = needId(a, 'pipeline_id');
  const owner = copyOwner(a);
  const assign = get(a, 'assign') !== false;
  if (get(a, 'preview') === true)
    return call(io, 'GET', `/api/pipelines/${id}/copy-preview?owner_id=${owner ?? 'source'}&assign=${assign ? 1 : 0}`);
  const body = { owner_id: owner, assign, request_id: needRequestId(a) };
  const name = get(a, 'name');
  if (!none(name)) {
    if (typeof name !== 'string' || !name.trim()) throw new Error('name: нужно название копии');
    body.name = name;
  }
  return call(io, 'POST', `/api/pipelines/${id}/copy`, body);
}
function copyLeads(a, io) {
  const raw = get(a, 'lead_ids');
  const ids = Array.isArray(raw) ? raw : [raw];
  if (!ids.length || ids.some(id => typeof id !== 'number' || !Number.isInteger(id) || id <= 0))
    throw new Error('lead_ids: нужны номера сделок');
  const body = { ids, stage_id: needId(a, 'status_id'), request_id: needRequestId(a) };
  if (!none(get(a, 'loss_reason'))) body.loss_reason = a.loss_reason;
  const owner = copyOwner(a);
  if (owner != null) body.owner_id = owner;
  return call(io, 'POST', '/api/deals/bulk-copy', body);
}
const REQUEST_ID = {
  type: 'string',
  description:
    'Своя строка на каждое новое копирование (например, случайная). Повтор вызова с тем же request_id ничего не копирует второй раз и возвращает прежний итог',
};

// звонки, сообщения и письма: только чтение. Звонить и писать клиенту
// агент не может: это только из браузера (COMMS_BROWSER_ONLY в policy.js). Чужая или несуществующая запись по номеру —
// «Не найдено или нет доступа»; отказ права (без see.notes) — как у прежних чтений, «today CRM ответила 403»
const COMMS_TARGETS = ['lead_id', 'contact_id', 'unsorted_id'];
async function listCommunications(a, io) {
  const given = COMMS_TARGETS.filter(key => !none(get(a, key)));
  if (given.length > 1) throw new Error('Укажите что-то одно: lead_id, contact_id или unsorted_id');
  if (!given.length && none(get(a, 'date_from')))
    throw new Error('Укажите lead_id, contact_id, unsorted_id или date_from');
  const params = given.map(key => [`filter[${key}]`, str(int(a[key], key))]);
  params.push(...rangeParams('created_at', get(a, 'date_from'), get(a, 'date_to')));
  if (truthy(get(a, 'kind'))) params.push(['filter[kind]', a.kind]);
  if (!none(get(a, 'before_id'))) params.push(['before_id', str(int(a.before_id, 'before_id'))]);
  if (truthy(get(a, 'cursor'))) params.push(['cursor', str(a.cursor)]);
  if (!none(get(a, 'limit'))) params.push(['limit', str(int(a.limit, 'limit'))]);
  try {
    return await api(io, '/today/communications', params);
  } catch (error) {
    if (error.cause instanceof HttpFailure && error.cause.status === 404)
      throw new Error('Не найдено или нет доступа', { cause: error });
    throw error;
  }
}

const SERVER_ONLY_TOOLS = [
  tool(
    'import_preview',
    'Загрузка таблицы в CRM, шаг «план» (ничего не пишет). Без plan_id создаёт план: kind (new_deals или update_deals), settings и первый кусок rows. С plan_id дописывает куски (rows). done: true на последнем куске считает план и возвращает сводку, образцы и проблемы. Строки: объекты «колонка: значение» или columns + rows списками. Не больше 500 строк за вызов (лучше 100–200), в плане до 10 000. cancel: true снимает план. Сценарии и пределы: import_help',
    {
      kind: {
        type: 'string',
        enum: ['new_deals', 'update_deals'],
        description: 'Вид загрузки, только в первом вызове',
      },
      settings: { type: 'object', description: 'Настройки загрузки (пример в import_help), только в первом вызове' },
      rows: {
        type: 'array',
        items: { type: ['object', 'array'] },
        description: 'Строки таблицы: объекты {"Колонка": "значение"} или списки значений при columns',
      },
      columns: { type: 'array', items: { type: 'string' }, description: 'Названия колонок для строк-списков' },
      plan_id: { type: 'integer', description: 'Номер плана из первого ответа' },
      done: { type: 'boolean', description: 'Строки закончились: посчитать план' },
      cancel: { type: 'boolean', description: 'Снять план (нужен plan_id)' },
    },
    [],
    [
      'POST /api/import/plans',
      'POST /api/import/plans/:id/rows',
      'POST /api/import/plans/:id/compute',
      'GET /api/import/plans/:id',
      'POST /api/import/plans/:id/cancel',
    ],
    importPreview,
    true,
  ),
  tool(
    'import_apply',
    'Загрузка таблицы, шаг «применить»: записывает посчитанный план одной транзакцией в правах сотрудника. Вызывайте после того, как сводка плана показана сотруднику. Ответ «applying» значит, что применение идёт: вызовите import_apply с тем же plan_id ещё раз. Повторный вызов готового плана второй раз ничего не пишет',
    { plan_id: { type: 'integer' } },
    ['plan_id'],
    ['POST /api/import/plans/:id/apply'],
    importApply,
    true,
  ),
  tool(
    'import_help',
    'Справка по загрузке таблиц: порядок работы, настройки двух сценариев (новые сделки из таблицы, перевод сделок по списку на этап с тегом), пределы, что видно и что можно',
    {},
    [],
    ['GET /api/import/help'],
    importHelp,
  ),
  tool(
    'copy_pipeline',
    'Копия воронки: новая воронка с теми же этапами и копиями всех живых сделок на первом рабочем этапе (до 10 000). Контакты и компании общие; задачи, примечания и файлы не копируются; вебхуков копии не шлют. Только администратор. Сначала preview: true — сколько сделок, первый этап и кто из ответственных копию не увидит (ничего не пишет); покажите это сотруднику, потом вызов без preview',
    {
      pipeline_id: { type: 'integer', description: 'Какую воронку копировать (list_pipelines)' },
      name: { type: 'string', description: 'Название копии, по умолчанию «<имя> (копия)»' },
      responsible_user_id: {
        type: 'integer',
        description: 'Один ответственный на все копии; без него — как в исходной',
      },
      assign: {
        type: 'boolean',
        description: 'Открыть копию тем же сотрудникам, кому назначена исходная (по умолчанию да)',
      },
      preview: { type: 'boolean', description: 'Только посчитать, ничего не копировать' },
      request_id: REQUEST_ID,
    },
    ['pipeline_id'],
    ['GET /api/pipelines/:id/copy-preview', 'POST /api/pipelines/:id/copy'],
    copyPipelineTool,
    true,
  ),
  tool(
    'copy_leads',
    'Копировать сделки на этап любой воронки («Копировать в»): копии — новые сделки с теми же названием, бюджетом, тегами, полями, контактами и компанией; задачи и примечания не копируются; триггеры этапа срабатывают, как у новой сделки. До 10 000 за вызов, нужно право создавать сделки. Возвращает copied и first_id',
    {
      lead_ids: { ...IDS, description: 'Номера сделок' },
      status_id: { type: 'integer', description: 'Этап, куда встанут копии (list_pipelines)' },
      loss_reason: { type: 'string', description: 'Причина отказа, только для этапа отказа' },
      responsible_user_id: {
        type: 'integer',
        description: 'Один ответственный на все копии; без него — как в исходной',
      },
      request_id: REQUEST_ID,
    },
    ['lead_ids', 'status_id', 'request_id'],
    ['POST /api/deals/bulk-copy'],
    copyLeads,
    true,
  ),
  tool(
    'list_communications',
    'Звонки, сообщения и письма: по сделке (lead_id), контакту (contact_id), заявке «Входящих» (unsorted_id) или за период (date_from, date_to; не длиннее 31 дня, без date_to — до сейчас). Новые сверху, до 100 на странице. Следующая страница — cursor из _page.next_cursor, с теми же lead_id, contact_id, unsorted_id или date_from. За период страница бывает короче limit и даже пустой: пока в _page есть next_cursor, продолжайте. Запись звонка и ссылки сервиса не отдаются, есть has_recording. Без права видеть телефоны и почты собеседник и номера в тексте — «скрыто». Звонить и писать клиенту можно только из браузера',
    {
      lead_id: { type: 'integer', description: 'Сделка' },
      contact_id: { type: 'integer', description: 'Контакт: его звонки и переписка во всех видимых сделках' },
      unsorted_id: { type: 'integer', description: 'Заявка «Входящих» (list_unsorted): звонок с незнакомого номера' },
      date_from: { ...DATE, description: 'Не раньше: unix-секунды или «ГГГГ-ММ-ДД [ЧЧ:ММ]» по Москве' },
      date_to: {
        ...DATE,
        description:
          'До этого времени: unix-секунды или «ГГГГ-ММ-ДД [ЧЧ:ММ]» по Москве; дата без времени — её начало, сам день не входит',
      },
      kind: { type: 'string', enum: ['call', 'message', 'email'], description: 'Только звонки, сообщения или письма' },
      cursor: { type: 'string', description: 'Следующая страница: _page.next_cursor прошлого ответа, как есть' },
      before_id: {
        type: 'integer',
        description: 'Строки старше этой: номер из ответа (например, communications_next_before_id у get_lead)',
      },
      limit: { type: 'integer', description: 'Записей на странице, до 100 (по умолчанию 50)' },
    },
    [],
    ['GET /api/v4/today/communications'],
    listCommunications,
  ),
];
export const SERVER_ONLY = Object.freeze(SERVER_ONLY_TOOLS.map(t => t.name));
// 28 инструментов Python-скрипта (эталон — снимок tests/mcp-tools.json) и шесть расширений сервера (загрузка,
// копирование, переписка)
export const PYTHON_TOOLS = deepFreeze([...READ_TOOLS, ...WRITE_TOOLS]);
export const TOOLS = deepFreeze([...READ_TOOLS, ...WRITE_TOOLS, ...SERVER_ONLY_TOOLS]);
const BY_NAME = new Map(TOOLS.map(t => [t.name, t]));

// маршруты инструмента: method + шаблон Express → проверка пути запроса (без нормализации «..» и без раскодирования)
const MATCHERS = new Map(
  TOOLS.map(t => [
    t.name,
    t.routes.map(route => {
      const [method, template] = route.split(' ');
      return { method, test: match(template, { decode: false }) };
    }),
  ]),
);

// io инструмента: запрос мимо его маршрутов не уходит (значение аргумента, попавшее в путь, не уводит в чужой маршрут)
function boundIo(io, t) {
  const matchers = MATCHERS.get(t.name);
  return {
    call(method, path, body) {
      const pathname = path.split('?')[0];
      if (!matchers.some(m => m.method === method && m.test(pathname) !== false))
        throw new Error(`запрос ${method} ${pathname} не входит в инструмент ${t.name}`);
      return io.call(method, path, body);
    },
  };
}

export const toolList = (tools = TOOLS) =>
  tools.map(t => ({
    name: t.name,
    description: t.description,
    inputSchema: { type: 'object', properties: t.properties, required: t.required, additionalProperties: false },
    annotations: { readOnlyHint: !t.write, openWorldHint: false },
  }));

const textResult = (text, isError) => ({ content: [{ type: 'text', text }], isError });

// вызов инструмента: ответ CRM — текстом JSON; ошибка — isError с текстом для агента. Неизвестное имя — ошибка
// JSON-RPC −32602 (её отдаёт протокол). Общий ключ интеграции в /api/mcp не входит
export async function runTool(name, args, io) {
  const t = typeof name === 'string' ? BY_NAME.get(name) : undefined;
  if (!t) throw new RpcError(-32602, `Нет инструмента ${name}`);
  const input = isDict(args) ? { ...args } : {};
  // entity попадает в путь запроса: только значение из перечня схемы; null — как нет значения (по умолчанию)
  const choices = t.properties.entity?.enum;
  if (choices) {
    if (none(input.entity)) delete input.entity;
    else if (!choices.includes(input.entity)) return textResult(`Ошибка: entity: одно из ${choices.join(', ')}`, true);
  }
  try {
    const data = await t.run(input, boundIo(io, t));
    return textResult(JSON.stringify(data ?? { _embedded: {}, empty: true }), false);
  } catch (error) {
    return textResult(`Ошибка: ${error?.message ?? error}`, true);
  }
}
