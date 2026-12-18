// today CRM: срок задачи с клавиатуры — для строки ввода в окне срока (DueTimePicker.jsx).
// Чистые функции, их проверяет tests/due-input.test.js.

const pad = n => String(n).padStart(2, '0');
const key = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

// «24.11.2026», «24.11.26», «24.11», «24 11», «241126», «24112026», «24» (день этого месяца) → ГГГГ-ММ-ДД или null
export function parseDateText(text, now = new Date()) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  let parts = raw.split(/[^\d]+/).filter(Boolean);
  if (parts.length === 1 && /^\d{4,8}$/.test(parts[0])) {
    const s = parts[0];
    parts = [s.slice(0, 2), s.slice(2, 4), s.slice(4)].filter(Boolean);
  }
  if (!parts.length || parts.length > 3) return null;
  const day = Number(parts[0]),
    month = parts[1] ? Number(parts[1]) : now.getMonth() + 1;
  let year = parts[2] ? Number(parts[2]) : now.getFullYear();
  if (parts[2] && parts[2].length <= 2) year += 2000;
  if (parts[2] && parts[2].length === 3) return null;
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return key(year, month, day);
}

// «10:30», «10.30», «10 30», «1030», «930», «9» → ЧЧ:ММ; пусто → '' (весь день); неверное → null
export function parseTimeText(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  let parts = raw.split(/[^\d]+/).filter(Boolean);
  if (parts.length === 1 && parts[0].length > 2) {
    const s = parts[0];
    if (s.length > 4) return null;
    parts = [s.slice(0, s.length - 2), s.slice(-2)];
  }
  if (!parts.length || parts.length > 2) return null;
  const hours = Number(parts[0]),
    minutes = parts[1] ? Number(parts[1]) : 0;
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours > 23 || minutes > 59) return null;
  return `${pad(hours)}:${pad(minutes)}`;
}

// ГГГГ-ММ-ДД → ДД.ММ.ГГГГ для поля ввода
export const dateText = value => (value ? value.split('-').reverse().join('.') : '');

export const toMinutes = time => {
  const [h, m] = String(time || '0:0')
    .split(':')
    .map(Number);
  return (h || 0) * 60 + (m || 0);
};
export const fromMinutes = total => `${pad(Math.floor(total / 60) % 24)}:${pad(total % 60)}`;

// выбор в окне срока → поля задачи для сервера: «весь день» — 23:59 местного дня без длительности
export function dueFromPick({ date, time }, durationMinutes = 0) {
  const [y, m, d] = date.split('-').map(Number),
    local = new Date(y, m - 1, d);
  if (time) {
    const [h, min] = time.split(':').map(Number);
    local.setHours(h, min, 0, 0);
  } else local.setHours(23, 59, 0, 0);
  return { due_at: local.toISOString(), all_day: !time, duration_minutes: time ? Number(durationMinutes) || 0 : 0 };
}

// срок задачи → { date, time } для окна срока (местное время); «весь день» — без времени
export function pickFromDue(task) {
  const due = task?.due_at ? new Date(String(task.due_at).replace(' ', 'T')) : null;
  if (!due || !Number.isFinite(due.getTime())) return { date: '', time: '' };
  return {
    date: `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}`,
    time: task.all_day ? '' : `${pad(due.getHours())}:${pad(due.getMinutes())}`,
  };
}
