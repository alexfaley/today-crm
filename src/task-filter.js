import { t as tr, tn } from './i18n.js';
export const emptyTaskFilter = {
  preset: '',
  owner: '',
  type: '',
  dueFrom: '',
  dueTo: '',
  duePeriods: [],
  types: [],
  owners: [],
  authors: [],
  pipeline: '',
  stage: '',
  important: false,
  pipelines: [],
};

// значение по умолчанию на экране «Задачи»: мои задачи, как на значке меню. Пустой список менеджеров
// — все; он остаётся явным выбором «Все менеджеры»
export const myTaskFilter = userId => ({ ...emptyTaskFilter, owners: userId == null ? [] : [String(userId)] });
const onlyMe = (owners, userId) => userId != null && owners?.length === 1 && String(owners[0]) === String(userId);

// сколько условий фильтра включено (пустые списки не считаются; «только я» среди менеджеров — значение по умолчанию)
export const taskFilterCount = (filter, userId) => {
  const f = { ...emptyTaskFilter, ...filter };
  return Object.entries(f).filter(([key, v]) =>
    key === 'owners' && onlyMe(v, userId) ? false : Array.isArray(v) ? v.length : !!v,
  ).length;
};

const localDay = d =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// важная открытая задача со сроком сегодня — первой в списке
export const importantToday = (task, now = new Date()) => {
  if (!task.important || task.completed_at || !task.due_at) return false;
  const due = new Date(String(task.due_at).replace(' ', 'T'));
  return Number.isFinite(due.getTime()) && localDay(due) === localDay(now);
};
export const sortImportantFirst = (tasks, now = new Date()) => {
  const top = [],
    rest = [];
  for (const t of tasks) (importantToday(t, now) ? top : rest).push(t);
  return top.length ? [...top, ...rest] : tasks;
};

// вкладки над списком задач: активные, просроченные (открытые со сроком в прошлом), на сегодня (открытые со сроком сегодня), завершённые, все
// быстрые периоды срока задачи; в фильтре хранятся ключи, поэтому «Сегодня» завтра означает уже завтрашний день
export const taskPeriods = [
  ['today', tr('Сегодня')],
  ['tomorrow', tr('Завтра')],
  ['week', tr('Эта неделя')],
  ['nextweek', tr('Следующая неделя')],
  ['month', tr('Этот месяц')],
];
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
export function periodOf(key, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()),
    monday = addDays(today, -((today.getDay() + 6) % 7));
  if (key === 'today') return [localDay(today), localDay(today)];
  if (key === 'tomorrow') return [localDay(addDays(today, 1)), localDay(addDays(today, 1))];
  if (key === 'week') return [localDay(monday), localDay(addDays(monday, 6))];
  if (key === 'nextweek') return [localDay(addDays(monday, 7)), localDay(addDays(monday, 13))];
  if (key === 'month')
    return [
      localDay(new Date(today.getFullYear(), today.getMonth(), 1)),
      localDay(new Date(today.getFullYear(), today.getMonth() + 1, 0)),
    ];
  return ['', ''];
}

export function matchTaskState(task, state, now = new Date()) {
  if (state === 'all' || state === 'deleted') return true;
  if (state === 'done') return !!task.completed_at;
  if (task.completed_at) return false;
  const due = task.due_at ? new Date(String(task.due_at).replace(' ', 'T')) : null,
    ok = !!due && Number.isFinite(due.getTime());
  if (state === 'overdue') return ok && due < now;
  if (state === 'today') return ok && localDay(due) === localDay(now);
  return true;
}

export function matchTaskFilter(task, filter, currentUserId, now = new Date()) {
  const f = { ...emptyTaskFilter, ...filter };
  if (f.owner && String(task.owner_id) !== String(f.owner)) return false;
  if (f.owners.length && !f.owners.map(String).includes(String(task.owner_id))) return false;
  if (f.authors.length && !f.authors.map(String).includes(String(task.created_by))) return false;
  if (f.type && task.task_type !== f.type) return false;
  if (f.types.length && !f.types.includes(task.task_type || tr('Связаться'))) return false;
  if (f.pipeline && String(task.pipeline_id) !== String(f.pipeline)) return false;
  if (f.pipelines.length && !f.pipelines.map(String).includes(String(task.pipeline_id))) return false;
  if (f.important && !task.important) return false;
  if (f.stage && String(task.deal_stage_id) !== String(f.stage)) return false;
  const due = task.due_at ? new Date(`${task.due_at}`.replace(' ', 'T')) : null;
  const date =
    due && Number.isFinite(due.getTime())
      ? `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`
      : '';
  // срок: подходит любой из отмеченных периодов или свои даты (мультивыбор в меню «Дата»)
  const periods = (f.duePeriods || []).filter(k => taskPeriods.some(([p]) => p === k)),
    range = !!(f.dueFrom || f.dueTo);
  if (periods.length || range) {
    const inRange = range && !!date && !(f.dueFrom && date < f.dueFrom) && !(f.dueTo && date > f.dueTo);
    const inPeriod =
      !!date &&
      periods.some(k => {
        const [a, b] = periodOf(k, now);
        return date >= a && date <= b;
      });
    if (!inRange && !inPeriod) return false;
  }
  if (f.preset === 'mine' && String(task.owner_id) !== String(currentUserId)) return false;
  if (f.preset === 'overdue' && (task.completed_at || !due || due >= now)) return false;
  return true;
}

// плашки выбранных условий для строки поиска; remove() возвращает {filter,state} без этого условия
const stateNames = {
  overdue: tr('Просроченные'),
  today: tr('На сегодня'),
  done: tr('Выполненные'),
  all: tr('Все задачи'),
  deleted: tr('Удалённые'),
};
const presetNames = { mine: tr('Только мои задачи'), overdue: tr('Просроченные задачи') };
const shortDay = v => (v ? `${v.slice(8, 10)}.${v.slice(5, 7)}` : '…');
function listChip(key, title, all, selected) {
  const raw = (selected || []).map(String),
    picked = raw.filter(v => v !== '∅');
  if (!raw.length) return null;
  if (!picked.length) return { key, label: tr('{0}: ничего', { 0: title }) };
  const names = picked.map(id => all.get(id)).filter(Boolean);
  if (names.length && names.length >= all.size && all.size > 0) return null;
  return {
    key,
    label: `${title}: ${names.length === 1 ? names[0] : names.length ? tr('{0} из {1}', { 0: names.length, 1: all.size }) : picked.length}`,
  };
}
export function taskFilterChips(
  filter,
  state,
  { users = [], pipelines = [], authors = [], types = [], userId = null } = {},
) {
  const f = { ...emptyTaskFilter, ...filter },
    chips = [];
  const without = patch => () => ({ filter: { ...f, ...patch }, state });
  if (f.preset && presetNames[f.preset])
    chips.push({
      key: 'preset',
      label: presetNames[f.preset],
      remove: () => ({ filter: { ...f, preset: '' }, state: 'open' }),
    });
  else if (state && state !== 'open' && stateNames[state])
    chips.push({ key: 'state', label: stateNames[state], remove: () => ({ filter: f, state: 'open' }) });
  if (f.important) chips.push({ key: 'important', label: tr('Важные'), remove: without({ important: false }) });
  const periods = taskPeriods.filter(([k]) => (f.duePeriods || []).includes(k)).map(([, n]) => n);
  if (f.dueFrom || f.dueTo)
    periods.push(f.dueFrom === f.dueTo ? shortDay(f.dueFrom) : `${shortDay(f.dueFrom)} – ${shortDay(f.dueTo)}`);
  if (periods.length)
    chips.push({
      key: 'due',
      label: tr('Срок: {0}', { 0: periods.join(', ') }),
      remove: without({ duePeriods: [], dueFrom: '', dueTo: '' }),
    });
  const typeChip = listChip('types', tr('Тип'), new Map(types.map(t => [t, t])), f.types);
  if (typeChip) chips.push({ ...typeChip, remove: without({ types: [] }) });
  if (f.type) chips.push({ key: 'type', label: tr('Тип: {0}', { 0: f.type }), remove: without({ type: '' }) });
  const pipelineMap = new Map(pipelines.map(p => [String(p.id), p.name]));
  const pipeChip = listChip('pipelines', tr('Воронка'), pipelineMap, f.pipelines);
  if (pipeChip) chips.push({ ...pipeChip, remove: without({ pipelines: [] }) });
  if (f.pipeline)
    chips.push({
      key: 'pipeline',
      label: tr('Воронка: {0}{1}', {
        0: pipelineMap.get(String(f.pipeline)) || f.pipeline,
        1: f.stage ? tr(' · этап') : '',
      }),
      remove: without({ pipeline: '', stage: '' }),
    });
  const userMap = new Map(users.map(u => [String(u.id), u.name]));
  const ownerChip = onlyMe(f.owners, userId) ? null : listChip('owners', tr('Ответственные'), userMap, f.owners);
  if (ownerChip) chips.push({ ...ownerChip, remove: without({ owners: [] }) });
  if (f.owner)
    chips.push({
      key: 'owner',
      label: tr('Ответственный: {0}', { 0: userMap.get(String(f.owner)) || f.owner }),
      remove: without({ owner: '' }),
    });
  const authorChip = listChip(
    'authors',
    tr('Авторы'),
    new Map(authors.map(([id, name]) => [String(id), name])),
    f.authors,
  );
  if (authorChip) chips.push({ ...authorChip, remove: without({ authors: [] }) });
  return chips;
}

// задачи, которые видны в списке: вкладка, фильтр и строка поиска (одно правило для списка и счётчика сверху)
export const visibleTasks = (tasks, { state, filter, search = '', userId, now = new Date() }) => {
  const q = search.toLowerCase();
  return tasks.filter(
    t =>
      matchTaskState(t, state, now) &&
      matchTaskFilter(t, filter, userId, now) &&
      [t.title, t.deal_name, t.contact_name, t.deal_contact_name, t.company_name, t.owner_name]
        .join(' ')
        .toLowerCase()
        .includes(q),
  );
};
export const taskNoun = n => tn(n, 'задача', 'задачи', 'задач');
// пустой список: где по тем же фильтрам и поиску задачи есть (подсказки «Показать»)
export const hintStates = [
  ['open', tr('активных')],
  ['overdue', tr('просроченных')],
  ['today', tr('на сегодня')],
  ['done', tr('завершённых')],
];
export const emptyTaskHints = (tasks, { state, filter, search, userId, now = new Date() }) =>
  hintStates
    .filter(([s]) => s !== state)
    .map(([s, label]) => ({
      state: s,
      label,
      count: visibleTasks(tasks, { state: s, filter, search, userId, now }).length,
    }))
    .filter(h => h.count > 0);
