// today CRM: плашки условий фильтра сделок в строке поиска, как у задач (src/task-filter.js).
// Крестик плашки снимает одно условие сразу, без окна фильтра; общий крестик строки — все условия и текст поиска.
import { money } from './money.js';
import { t } from './i18n.js';
import { emptyDealFilter } from './deal-filter-match.js';

export const dealPresets = [
  ['open', t('Открытые сделки')],
  ['mine', t('Только мои сделки')],
  ['won', t('Успешно завершенные')],
  ['lost', t('Нереализованные сделки')],
  ['noTasks', t('Сделки без задач')],
  ['overdue', t('Сделки с просроченными задачами')],
];
export const dealTaskOptions = [
  ['', t('Все значения')],
  ['none', t('Без открытых задач')],
  ['open', t('Есть открытые задачи')],
  ['overdue', t('С просроченными задачами')],
];

const shortDay = v => (v ? `${v.slice(8, 10)}.${v.slice(5, 7)}.${v.slice(2, 4)}` : '…');
const listLabel = (title, names, total) =>
  `${title}: ${names.length === 1 ? names[0] : total ? t('{0} из {1}', { 0: names.length, 1: total }) : names.length}`;

// [{ key, label, remove() → новый фильтр }]
export function dealFilterChips(filter, { stages = [], users = [], customFields = [], pipelines = [] } = {}) {
  const f = { ...emptyDealFilter, ...filter },
    chips = [];
  const without = patch => () => ({ ...f, ...patch });
  const userName = new Map([...users.map(u => [String(u.id), u.name]), ['0', t('Не указан')]]);
  if (Array.isArray(f.ids))
    chips.push({
      key: 'ids',
      label: t('Из отчёта: {0} — {1}', { 0: f.idsLabel || 'сделки', 1: f.ids.length }),
      remove: without({ ids: null, idsLabel: '' }),
    });
  const preset = dealPresets.find(([key]) => key === f.preset);
  if (preset) chips.push({ key: 'preset', label: preset[1], remove: without({ preset: '' }) });
  if (String(f.name || '').trim())
    chips.push({ key: 'name', label: t('Название: {0}', { 0: f.name.trim() }), remove: without({ name: '' }) });
  if (f.createdFrom || f.createdTo)
    chips.push({
      key: 'period',
      label: `${f.dateField === 'updated' ? t('Изменена') : t('Создана')}: ${
        f.createdFrom === f.createdTo
          ? shortDay(f.createdFrom)
          : `${shortDay(f.createdFrom)} – ${shortDay(f.createdTo)}`
      }`,
      remove: without({ createdFrom: '', createdTo: '', dateField: 'created' }),
    });
  if ((f.pipelineIds || []).length) {
    const names = f.pipelineIds.map(id => pipelines.find(p => String(p.id) === String(id))?.name).filter(Boolean);
    chips.push({
      key: 'pipelines',
      label: listLabel(t('Воронки'), names, pipelines.length),
      remove: without({ pipelineIds: [] }),
    });
  }
  if ((f.stageIds || []).length) {
    const names = f.stageIds.map(id => stages.find(s => String(s.id) === String(id))?.name).filter(Boolean);
    chips.push({
      key: 'stages',
      label: listLabel(t('Этапы'), names, stages.length),
      remove: without({ stageIds: [] }),
    });
  }
  const people = [
    ['owners', t('Менеджеры'), users.length],
    ['createdBy', t('Кем создана'), userName.size],
    ['updatedBy', t('Кем изменена'), userName.size],
  ];
  for (const [key, title, total] of people)
    if ((f[key] || []).length) {
      const names = f[key].map(id => userName.get(String(id)) || `#${id}`);
      chips.push({ key, label: listLabel(title, names, total), remove: without({ [key]: [] }) });
    }
  if (f.owner)
    chips.push({
      key: 'owner',
      label: t('Менеджер: {0}', { 0: userName.get(String(f.owner)) || f.owner }),
      remove: without({ owner: '' }),
    });
  if ((f.sources || []).length)
    chips.push({ key: 'sources', label: listLabel(t('Источник'), f.sources, 0), remove: without({ sources: [] }) });
  if (f.source)
    chips.push({ key: 'source', label: t('Источник: {0}', { 0: f.source }), remove: without({ source: '' }) });
  const tasks = dealTaskOptions.find(([key]) => key && key === f.tasks);
  if (tasks)
    chips.push({
      key: 'tasks',
      label: t('Задачи: {0}', { 0: tasks[1].toLocaleLowerCase('ru-RU') }),
      remove: without({ tasks: '' }),
    });
  if (f.priceFrom !== '' || f.priceTo !== '')
    chips.push({
      key: 'price',
      label: t('Бюджет: {0}', {
        0: [
          f.priceFrom !== '' && t('от {0}', { 0: money(f.priceFrom) }),
          f.priceTo !== '' && t('до {0}', { 0: money(f.priceTo) }),
        ]
          .filter(Boolean)
          .join(' '),
      }),
      remove: without({ priceFrom: '', priceTo: '' }),
    });
  for (const [id, value] of Object.entries(f.fields || {})) {
    const empty = Array.isArray(value) ? !value.length : !String(value || '').trim();
    if (empty) continue;
    const name = customFields.find(field => String(field.id) === String(id))?.name || t('Поле');
    chips.push({
      key: 'field:' + id,
      label: Array.isArray(value) ? listLabel(name, value, 0) : `${name}: ${String(value).trim()}`,
      remove: () => {
        const fields = { ...(f.fields || {}) };
        delete fields[id];
        return { ...f, fields };
      },
    });
  }
  if ((f.tags || []).length)
    chips.push({ key: 'tags', label: listLabel(t('Теги'), f.tags, 0), remove: without({ tags: [] }) });
  if (f.tag) chips.push({ key: 'tag', label: t('Тег: {0}', { 0: f.tag }), remove: without({ tag: '' }) });
  return chips;
}
