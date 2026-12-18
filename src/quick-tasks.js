// today CRM: быстрые сроки задач для панели сделки и списка задач. Рабочие дни — пн–пт,
// праздников CRM не знает. Время — местное время браузера.
export const DEFAULT_PING_DAYS = 3;
export const PING_DAYS = [1, 2, 3, 4, 5, 7, 10];

const at = (date, hours, minutes = 0) => {
  const d = new Date(date);
  d.setHours(hours, minutes, 0, 0);
  return d;
};
// через n рабочих дней (пн–пт) от даты, время — 10:00
export function addWorkdays(from, n, hours = 10) {
  const d = new Date(from);
  let left = Math.max(1, Math.round(n));
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    if (d.getDay() !== 0 && d.getDay() !== 6) left--;
  }
  return at(d, hours);
}
// ближайший понедельник после сегодняшнего дня, 10:00
export function nextMonday(from) {
  const d = new Date(from);
  d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7));
  return at(d, 10);
}
// варианты «Перенести»: [{ key, label, due }]
export function rescheduleOptions(now = new Date(), pingDays = DEFAULT_PING_DAYS) {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return [
    { key: 'hour', due: new Date(now.getTime() + 3600000) },
    { key: 'tomorrow', due: at(tomorrow, 10) },
    { key: 'monday', due: nextMonday(now) },
    { key: 'workdays', due: addWorkdays(now, pingDays), days: pingDays },
  ];
}
// «Перенести:» в блоке задачи: завтра, через неделю, через месяц — 10:00, как в быстрых
// действиях; через месяц — то же число, в коротком месяце — его последний день
export function blockMoveOptions(now = new Date()) {
  const plus = days => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    return at(d, 10);
  };
  const month = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  month.setDate(Math.min(now.getDate(), new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()));
  return [
    { key: 'tomorrow', due: plus(1) },
    { key: 'week', due: plus(7) },
    { key: 'month', due: at(month, 10) },
  ];
}
