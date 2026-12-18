import { t as tr } from './i18n.js';
import { api } from './api.js';
import { plainText } from './rich-text-html.js';

const pad = n => String(n).padStart(2, '0');

export async function ownerDayTasks(ownerId, day) {
  if (!ownerId || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
  const start = new Date(`${day}T00:00:00`),
    end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  const params = new URLSearchParams({
    state: 'open',
    owners: String(ownerId),
    due: `${start.toISOString()}~${new Date(end.getTime() - 1).toISOString()}`,
    limit: '200',
  });
  return (await api('/tasks?' + params)).map(t => {
    const due = new Date(String(t.due_at).replace(' ', 'T'));
    return {
      id: t.id,
      // текст без пометок ** и _…_: идёт в строки и подсказки расписания дня в окне срока (DueTimePicker)
      title: `${tr(t.task_type || 'Связаться')}${t.title ? `: ${plainText(t.title)}` : ''}`,
      time: t.all_day ? '' : `${pad(due.getHours())}:${pad(due.getMinutes())}`,
    };
  });
}
