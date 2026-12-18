// today CRM: вкладки отчёта /api/reports на сервере (права). Вкладка получает только ключи, которые
// читает её компонент в src/Reports.jsx (CeoTab; RopTab с SourcesBlock, StageTimesBlock, CohortBlock, Reaction,
// ReasonDeals; ControlTab), и общие ключи. Сторож списков — tests/report-tabs.test.js: он сверяет их с исходником
// вкладок. Без вкладки ответ прежний, целиком (вкладка браузера, открытая до выпуска).

export const REPORT_TABS = ['ceo', 'rop', 'control'];

// общие для всех вкладок: период, настройки отчёта, имена воронок, режим «все / новые», все ли воронки исходящие
// (подписи «Загружено в базу»), номер снимка строк
export const COMMON_KEYS = ['period', 'settings', 'pipeline_names', 'scope', 'outbound', 'rows_token'];

// abandoned_total и control_facets добавляет экранный ответ (server/report-screen.js) по своим спискам
export const TAB_KEYS = {
  ceo: ['ceo', 'by_month'],
  rop: [
    'total',
    'managers',
    'funnel',
    'by_month',
    'reaction_by_pipeline',
    'lost_reasons',
    'abandoned',
    'abandoned_total',
    'sources',
    'stage_times',
    'cohort_weeks',
  ],
  control: ['control', 'control_facets', 'control_people', 'control_open'],
};

// длинные списки экранного ответа (/api/report-rows) и их вкладки
export const LIST_TABS = { abandoned: 'rop', reason: 'rop', control: 'control' };

// ответ отчёта → ключи вкладки и общие; null — тот же объект целиком
export function pickTab(body, tab) {
  if (tab == null) return body;
  const out = {};
  for (const key of [...COMMON_KEYS, ...TAB_KEYS[tab]]) if (Object.hasOwn(body, key)) out[key] = body[key];
  return out;
}

// вкладка цифры за карточкой: «Контроль менеджера» — ключи ctl.*, остальное — «Директору» и «Руководителю продаж»
export const drillTab = key => (String(key).startsWith('ctl.') ? 'control' : 'other');
