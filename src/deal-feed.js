import { intlLocale, t, tn } from './i18n.js';
export const parseStamp = s => (s ? new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z') : null);

const IMPORTANCE = /^Задача (отмечена важной|больше не важная)$/;
const sameDay = (a, b) => parseStamp(a).toDateString() === parseStamp(b).toDateString();

// записи ленты по порядку (старые сверху) → те же записи, но две и больше подряд идущих правок важности за один день
// собраны в { type: 'group', items, …последняя правка }: в ленте одна строка с итогом и «показать»
export function groupImportance(items) {
  const out = [];
  for (const item of items) {
    const prev = out[out.length - 1];
    const fits = item.type === 'activity' && IMPORTANCE.test(item.event || '');
    const prevFits = prev && (prev.type === 'group' || (prev.type === 'activity' && IMPORTANCE.test(prev.event || '')));
    if (fits && prevFits && sameDay(prev.sort_at, item.sort_at)) {
      const items2 = prev.type === 'group' ? [...prev.items, item] : [prev, item];
      out[out.length - 1] = { ...item, type: 'group', id: `g${items2[0].id}`, items: items2 };
    } else out.push(item);
  }
  return out;
}

// «Этап изменён: Отправили КП · Перенос в воронку «Партнёры» · Дорого» → { name, pipeline, note }
export function stageChange(event) {
  const match = /^Этап изменён(?: через API)?: (.+)$/.exec(event || '');
  if (!match) return null;
  const [name, ...rest] = match[1].split(' · ');
  let pipeline = '';
  const note = rest
    .filter(part => {
      const moved = /^Перенос в воронку «(.+)»$/.exec(part);
      if (moved) pipeline = moved[1];
      return !moved;
    })
    .join(' · ');
  return { name, pipeline, note };
}

// заголовок месяца: «Июль», в другом году — «Июль 2025»
export function monthLabel(stamp, now = new Date()) {
  const d = parseStamp(stamp);
  const month = d.toLocaleString(intlLocale(), { month: 'long' });
  const name = month.charAt(0).toLocaleUpperCase('ru-RU') + month.slice(1);
  return d.getFullYear() === now.getFullYear() ? name : `${name} ${d.getFullYear()}`;
}
export const monthKey = stamp => {
  const d = parseStamp(stamp);
  return d.getFullYear() * 12 + d.getMonth();
};

// Открытые задачи сделки — блоком коротких строк над формой (вариант А):
// «Сегодня 21:00–21:30», «Завтра», «20.02.2027 11:30–12:00»; ближайшая сверху, без срока — в конце.
const parseDue = value => (value ? new Date(String(value).replace(' ', 'T')) : null);
const dayStart = date => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

export function taskWhen(task, now = new Date()) {
  const due = parseDue(task.due_at);
  if (!due || !Number.isFinite(due.getTime())) return t('Без срока');
  const offset = Math.round((dayStart(due) - dayStart(now)) / 86400000);
  const label =
    offset === -1
      ? t('Вчера')
      : offset === 0
        ? t('Сегодня')
        : offset === 1
          ? t('Завтра')
          : due.toLocaleDateString(intlLocale(), { day: '2-digit', month: '2-digit', year: 'numeric' });
  if (task.all_day) return label;
  const clock = date => date.toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' });
  const minutes = Number(task.duration_minutes) || 0;
  return minutes > 0
    ? `${label} ${clock(due)}–${clock(new Date(due.getTime() + minutes * 60000))}`
    : `${label} ${clock(due)}`;
}

// короткий срок для строки быстрого окна: «Вчера», «Сегодня», «Завтра» или «25.11» (другой год — «25.11.25»);
// время и длительность — в полной подписи taskWhen
export function taskDay(task, now = new Date()) {
  const due = parseDue(task.due_at);
  if (!due || !Number.isFinite(due.getTime())) return t('Без срока');
  const offset = Math.round((dayStart(due) - dayStart(now)) / 86400000);
  if (offset === -1) return t('Вчера');
  if (offset === 0) return t('Сегодня');
  if (offset === 1) return t('Завтра');
  const sameYear = due.getFullYear() === now.getFullYear();
  return due.toLocaleDateString(intlLocale(), {
    day: '2-digit',
    month: '2-digit',
    ...(sameYear ? {} : { year: '2-digit' }),
  });
}

// overdue — срок прошёл (у задачи «на весь день» — прошёл день), today — сегодня, future — позже, none — без срока
export function taskState(task, now = new Date()) {
  const due = parseDue(task.due_at);
  if (!due || !Number.isFinite(due.getTime())) return 'none';
  const day = dayStart(due),
    today = dayStart(now);
  if (task.all_day ? day < today : due < now) return 'overdue';
  return day === today ? 'today' : 'future';
}

// на сколько дней просрочена задача, «(123 дня)»: подпись после срока или пусто —
// у непросроченной и просроченной сегодня
export function overdueLabel(task, now = new Date()) {
  if (taskState(task, now) !== 'overdue') return '';
  const days = Math.round((dayStart(now) - dayStart(parseDue(task.due_at))) / 86400000);
  return days > 0 ? `(${days} ${tn(days, 'день', 'дня', 'дней')})` : '';
}

export function openTasksOrder(tasks) {
  return tasks
    .filter(task => !task.completed_at)
    .sort((a, b) => {
      const da = parseDue(a.due_at)?.getTime() ?? Infinity,
        db = parseDue(b.due_at)?.getTime() ?? Infinity;
      return da - db || a.id - b.id;
    });
}
