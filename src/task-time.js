import { intlLocale, t } from './i18n.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

// срок приходит строкой «ГГГГ-ММ-ДД ЧЧ:ММ»; битая или пустая строка даёт null
function readDue(raw) {
  if (!raw) return null;
  const date = new Date(String(raw).replace(' ', 'T'));
  return Number.isNaN(date.getTime()) ? null : date;
}

function midnight(date, shiftDays = 0) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + shiftDays);
}

function hhmm(date) {
  return date.toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' });
}

function fullDate(date) {
  return date.toLocaleDateString(intlLocale(), { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function taskTime(task) {
  const start = readDue(task.due_at);
  if (!start) return '';
  if (task.all_day) return t('Весь день');
  const minutes = Number(task.duration_minutes) || 0;
  if (minutes <= 0) return hhmm(start);
  return hhmm(start) + '–' + hhmm(new Date(start.getTime() + minutes * MINUTE_MS));
}

export function taskSchedule(task) {
  const due = readDue(task.due_at);
  if (!due) return t('Без срока');
  return fullDate(due) + ' ' + taskTime(task);
}

export function taskBoardSchedule(task, now = new Date()) {
  const due = readDue(task.due_at);
  if (!due) return t('Без срока');
  const daysAway = Math.round((midnight(due) - midnight(now)) / DAY_MS);
  const named = { '-1': t('Вчера'), 0: t('Сегодня'), 1: t('Завтра') };
  const dayLabel = named[daysAway] ?? fullDate(due);
  return `${dayLabel}, ${taskTime(task).replace('–', ' - ')}`;
}

export function isUpcomingTask(task, now = new Date()) {
  if (task.completed_at) return false;
  const due = readDue(task.due_at);
  return due !== null && due >= midnight(now, 1);
}
