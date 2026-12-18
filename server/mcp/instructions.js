// Инструкция агенту (поле instructions в initialize и server/discover): что умеет CRM, порядок
// вызовов, сценарии, предел ответа, что значат ошибки, и часть по ключу — от чьего имени агент работает и что ему видно.
// Права здесь не решаются: охват и воронки берутся из политики (visibilityOf, historyPipelineNames), список
// недоступных инструментов — от маршрута /api/mcp (mcpToolAllowed). Значения ключа и почты в тексте нет.
import { historyPipelineNames, visibilityOf } from '../access/policy.js';
import { TOOLS } from './tools.js';

const MAX_LENGTH = 4000;
const NAMES_SHOWN = 20;
const DEALS = { own: 'свои сделки', group: 'сделки отдела', all: 'все сделки' };
const ORDER = TOOLS.map(t => t.name);
// не длиннее 600 знаков (проверяет tests/mcp-instructions.test.js)
export const IMPORT_PARAGRAPH =
  'Загрузка таблицы: сначала import_help (сценарии и пределы). Таблицу вы читаете сами и присылаете строки кусками ' +
  'по 100–200 в import_preview, на последнем куске done: true. Покажите сотруднику сводку и только потом вызовите ' +
  'import_apply. План ничего не пишет, применение идёт в правах сотрудника: чужого оно не видит.';

// одна строка без переносов и лишних пробелов, не длиннее max: имя сотрудника, роли и воронки пишут люди
const clean = (value, max) => {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
};

function pipelinesText(req) {
  const names = historyPipelineNames(req);
  if (names === null) return 'все воронки';
  if (!names.size) return 'воронок не назначено';
  const sorted = [...names].map(name => clean(name, 60)).sort((a, b) => a.localeCompare(b, 'ru'));
  const shown = sorted.slice(0, NAMES_SHOWN).join(', ');
  return `воронки: ${shown}${sorted.length > NAMES_SHOWN ? ` и ещё ${sorted.length - NAMES_SHOWN}` : ''}`;
}

function keyLine(req) {
  const deals = DEALS[visibilityOf(req)?.deals] ?? DEALS.own;
  return (
    `Вы работаете от имени сотрудника ${clean(req.user.name, 80)}, роль «${clean(req.user.role_name, 60)}». ` +
    `Видно то же, что ему: ${deals}, ${pipelinesText(req)}.`
  );
}

// req — запрос /api/mcp после входа по личному ключу MCP (req.user и req.access; общий ключ интеграции в /api/mcp не
// входит). allowed — инструменты, которые агенту стоит предлагать; denied — недоступные роли (строка «Недоступно вашей
// роли»)
export function instructionsFor(req, { allowed, denied = [] } = {}) {
  const off = new Set(denied);
  const on = new Set(allowed ?? ORDER.filter(name => !off.has(name)));
  const pick = names => names.filter(name => on.has(name));

  const steps = [
    ['Справочники', pick(['list_pipelines', 'list_users', 'get_account', 'list_loss_reasons']).join(', ')],
    ['Поиск', [...pick(['search']), ...pick(['list_leads']).map(n => `${n} с query`)].join(' или ')],
    [
      'Подробности',
      [...pick(['get_lead']).map(n => `${n} с with`), ...pick(['list_notes', 'list_history'])].join(', '),
    ],
    ['Запись', pick(['move_lead_stage', 'add_task', 'complete_task', 'add_note']).join(', ')],
  ].filter(([, tools]) => tools);
  const scenarios = [
    ['сводка по воронке', pick(['report', 'aggregate']).join(' или ')],
    ['где застряли сделки', pick(['stage_times']).join(', ')],
    ['скорость реакции', pick(['reaction']).join(', ')],
    ['кто что менял', pick(['list_history', 'list_events']).join(', ')],
    // копирование: copy_pipeline сначала с preview: true, copy_leads — с request_id против повтора
    ['копия воронки или сделок', pick(['copy_pipeline', 'copy_leads']).join(', ')],
    // звонки и переписка (звонки): только чтение, клиенту звонит и пишет сотрудник из браузера
    [
      'звонки, сообщения и письма',
      pick(['list_communications'])
        .map(n => `${n} по сделке, контакту или за период; звонить и писать клиенту агент не может`)
        .join(''),
    ],
  ].filter(([, tools]) => tools);
  const deniedNames = ORDER.filter(name => off.has(name));

  const parts = [
    'today CRM: сделки, контакты, компании, задачи, отчёты. Ответы в формате API v4 (amoCRM), время — unix-секунды ' +
      'UTC; даты в параметрах можно писать «ГГГГ-ММ-ДД» по Москве.',
    keyLine(req),
    ['Порядок работы:', ...steps.map(([label, tools], i) => `${i + 1}. ${label}: ${tools}.`)].join('\n'),
    ['Сценарии:', ...scenarios.map(([what, tools]) => `- ${what} — ${tools};`)].join('\n').replace(/;$/, '.'),
    'Большие выборки: all_pages собирает до 200 страниц и до 4 МБ ответа. Если записей больше, в ответе будет ' +
      '_truncated: сузьте фильтр или посчитайте через aggregate.',
    // загрузка таблиц: сценарии живут в import_help, здесь только порядок и ссылка
    pick(['import_preview', 'import_apply', 'import_help']).length === 3 ? IMPORT_PARAGRAPH : null,
    deniedNames.length ? `Недоступно вашей роли: ${deniedNames.join(', ')}.` : null,
    [
      'Ошибки:',
      '- «Нет прав» — у роли сотрудника нет этого права, повтор не поможет.',
      '- «Не найдено или нет доступа» — записи нет или сотрудник её не видит; номера не перебирайте.',
    ].join('\n'),
  ];
  const text = parts.filter(Boolean).join('\n\n');
  return text.length > MAX_LENGTH ? text.slice(0, MAX_LENGTH - 1) + '…' : text;
}
