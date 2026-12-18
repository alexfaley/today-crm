// Рабочее время между двумя моментами: только рабочие дни и часы из «Настройки отчётов» (work_days, work_start,
// work_end), по Москве. Праздники не учитываются: производственного календаря в CRM нет.
const MSK = 3 * 3600000,
  DAY = 86400000;
const minutesOf = text => {
  const [h, m] = String(text || '')
    .split(':')
    .map(Number);
  return Number.isFinite(h) ? (h * 60 + (Number.isFinite(m) ? m : 0)) * 60000 : null;
};

// миллисекунды рабочего времени в отрезке [fromMs, toMs)
export function workingMs(fromMs, toMs, { work_days: days = [], work_start: start, work_end: end } = {}) {
  if (fromMs == null || toMs == null || !(toMs > fromMs)) return 0;
  const open = minutesOf(start),
    close = minutesOf(end);
  if (open == null || close == null || close <= open || !days.length) return 0;
  let total = 0;
  for (let day = Math.floor((fromMs + MSK) / DAY) * DAY - MSK; day < toMs; day += DAY) {
    if (!days.includes(new Date(day + MSK).getUTCDay())) continue;
    const a = Math.max(fromMs, day + open),
      b = Math.min(toMs, day + close);
    if (b > a) total += b - a;
  }
  return total;
}

// то же в секундах для отрезка в unix-секундах
export const workingSeconds = (from, to, settings) =>
  from == null || to == null ? null : Math.round(workingMs(from * 1000, to * 1000, settings) / 1000);

// попадает ли момент в рабочее время
export function isWorkingTime(ms, { work_days: days = [], work_start: start, work_end: end } = {}) {
  const local = new Date(ms + MSK),
    minute = (local.getUTCHours() * 60 + local.getUTCMinutes()) * 60000;
  const open = minutesOf(start),
    close = minutesOf(end);
  return days.includes(local.getUTCDay()) && open != null && close != null && minute >= open && minute < close;
}
