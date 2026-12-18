// Дни «ГГГГ-ММ-ДД» в фильтрах — московские (так их видит человек и так их пишет агент). В базе время лежит в UTC
// текстом «ГГГГ-ММ-ДД ЧЧ:ММ:СС» (CURRENT_TIMESTAMP): московский день D — это [D-1 21:00, D 21:00) по UTC. Сервер
// работает по UTC (TZ в образе не задан), поэтому границу считаем сами, а не часами процесса.
const MSK = 3 * 3600000,
  DAY = 86400000;

// начало московского дня в мс UTC; day проверен регуляркой ГГГГ-ММ-ДД
const startMs = day => Date.parse(`${day}T00:00:00Z`) - MSK;
const sqlText = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

// граница «с этого дня» и «до конца этого дня» (не включая) текстом, как в базе
export const mskDayFrom = day => sqlText(startMs(day));
export const mskDayUntil = day => sqlText(startMs(day) + DAY);
// то же в ISO с миллисекундами: «по конец дня включительно» — последний миг дня
export const mskDayStartIso = day => new Date(startMs(day)).toISOString();
export const mskDayEndIso = day => new Date(startMs(day) + DAY - 1).toISOString();
// сегодняшний московский день
export const mskToday = (now = Date.now()) => new Date(now + MSK).toISOString().slice(0, 10);
