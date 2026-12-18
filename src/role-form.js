// Экран «Роли» (src/RolesSettings.jsx): раскладка прав каталога по таблице «Действия» и рядам кнопок, черновик роли.
// Чистые функции без React: их проверяет tests/role-form.test.js. Каталог (коды, подписи, «можно гостю») — с сервера,
// GET /api/rights; здесь только где какое право стоит на экране.
import { t } from './i18n.js';

// столбцы таблицы «Действия»
export const ACTION_COLUMNS = [
  ['create', t('Создавать')],
  ['edit', t('Править')],
  ['delete', t('Удалять')],
  ['export', t('Выгружать')],
  ['import', t('Загружать')],
];
const cells = (create, edit = null, del = null, exp = null, imp = null) => ({
  create,
  edit,
  delete: del,
  export: exp,
  import: imp,
});
// строки таблицы: клетка — код права или null («—», такого права нет)
export const ACTION_ROWS = [
  { label: t('Сделки'), cells: cells('deals.create', 'deals.edit', 'deals.delete', 'deals.export', 'deals.import') },
  {
    label: t('Контакты и компании'),
    cells: cells('contacts.create', 'contacts.edit', 'contacts.delete', 'contacts.export', 'contacts.import'),
  },
  { label: t('Задачи'), cells: cells('tasks.create', 'tasks.edit', 'tasks.delete') },
  { label: t('Примечания'), cells: cells('notes.create') },
  { label: t('Файлы'), cells: cells('files.upload') },
];

// ряды кнопок-переключателей: группа — раздел каталога с тем же названием
export const CHIP_GROUPS = [
  { title: t('Разделы'), codes: ['section.base', 'section.inbox', 'section.files'] },
  {
    title: t('Отчёты'),
    codes: ['reports.day', 'reports.ceo', 'reports.rop', 'reports.compare', 'reports.control', 'reports.journal'],
  },
  { title: t('Внутри сделки'), codes: ['see.contact_details', 'see.files', 'see.notes'] },
  {
    title: t('Настройки CRM'),
    codes: ['settings.pipelines', 'settings.users', 'settings.roles', 'settings.integrations', 'settings.maintenance'],
  },
  { title: t('API и MCP'), codes: ['api.mcp', 'api.personal'] },
];

// права, которые экран показывает роли этого вида: гостевой — только с признаком «можно гостю».
// catalog — ответ /api/rights; порядок каталога
export const visibleCodes = (kind, catalog) =>
  (catalog || []).filter(right => kind !== 'guest' || right.guest === true).map(right => right.code);

// черновик правки: роль из /api/roles или null — новая роль (как у сервера: без прав, свои сделки, все воронки)
export const draftOf = role =>
  role
    ? {
        name: role.name,
        rights: [...(role.rights || [])],
        deal_scope: role.deal_scope,
        pipeline_scope: role.pipeline_scope,
      }
    : { name: '', rights: [], deal_scope: 'own', pipeline_scope: 'all' };

const sameRights = (a, b) => a.length === b.length && a.every(code => b.includes(code));

// есть ли несохранённые правки: пробелы по краям названия и порядок прав правкой не считаются
export function draftChanged(draft, role) {
  const base = draftOf(role);
  return (
    draft.name.trim() !== base.name.trim() ||
    draft.deal_scope !== base.deal_scope ||
    draft.pipeline_scope !== base.pipeline_scope ||
    !sameRights(draft.rights, base.rights)
  );
}

// порядок прав — как на экране: таблица по строкам, потом ряды кнопок (сервер всё равно хранит в порядке каталога)
const SCREEN_ORDER = [
  ...ACTION_ROWS.flatMap(row => Object.values(row.cells).filter(Boolean)),
  ...CHIP_GROUPS.flatMap(group => group.codes),
];
const position = code => {
  const at = SCREEN_ORDER.indexOf(code);
  return at < 0 ? SCREEN_ORDER.length : at;
};

// тело POST и PATCH /api/roles
export const bodyOf = draft => ({
  name: draft.name.trim(),
  rights: [...new Set(draft.rights)].sort((a, b) => position(a) - position(b)),
  deal_scope: draft.deal_scope,
  pipeline_scope: draft.pipeline_scope,
});
