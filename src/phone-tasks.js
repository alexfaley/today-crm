// today CRM, телефон: группа задачи по сроку для «Моих задач» (просрочено, сегодня, завтра, позже, без срока)
import { parseStamp } from './deal-feed.js';

// сервер хранит срок в UTC; строка без пояса («2026-11-28 19:27:36») — тоже UTC, как parseStamp во всей CRM
export const parseDue = value => (value ? parseStamp(String(value)) : null);

// группа задачи по сроку
export function taskGroup(task, now = new Date()) {
  const due = parseDue(task.due_at);
  if (!due || !Number.isFinite(due.getTime())) return 'none';
  if (due < now) return 'overdue';
  const day = new Date(due.getFullYear(), due.getMonth(), due.getDate());
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const offset = Math.round((day - today) / 864e5);
  return offset === 0 ? 'today' : offset === 1 ? 'tomorrow' : 'later';
}
