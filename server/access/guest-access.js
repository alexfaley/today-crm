// Срок доступа гостя: из тела запроса — в users.access_until (unix-секунды), и обратно — в подпись.
//   { days } — 7 / 14 / 30 / 90 дней от now;
//   { until: 'ГГГГ-ММ-ДД' } — до конца этого дня по Москве (23:59:59 МСК), не раньше завтрашнего дня;
//   { forever: true } — без срока (null).
// Решение «можно ли задать срок» — в политике и маршруте; здесь только разбор и подпись.

export const ACCESS_DAYS = Object.freeze([7, 14, 30, 90]);
const DAY = 86400;
// Москва без перехода на летнее время: UTC+3
const MSK_OFFSET = 3 * 3600;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// дата по Москве для unix-секунд: 'ГГГГ-ММ-ДД'
const moscowDate = sec => new Date((sec + MSK_OFFSET) * 1000).toISOString().slice(0, 10);

// тело срока → unix-секунды, null (без срока) или undefined (ошибка: 400 «Проверьте срок доступа»).
// Ровно один ключ: два способа сразу — ошибка, а не выбор одного из них
export function accessUntilOf(access, now) {
  if (!access || typeof access !== 'object' || Array.isArray(access)) return undefined;
  if (!Number.isSafeInteger(now)) return undefined;
  const keys = Object.keys(access);
  if (keys.length !== 1) return undefined;
  if (keys[0] === 'forever') return access.forever === true ? null : undefined;
  if (keys[0] === 'days') return ACCESS_DAYS.includes(access.days) ? now + access.days * DAY : undefined;
  if (keys[0] === 'until') {
    const until = access.until;
    if (typeof until !== 'string' || !DATE_RE.test(until)) return undefined;
    const ms = Date.parse(until + 'T23:59:59+03:00');
    // 2026-02-30 Date.parse переносит на март: такая дата — ошибка
    if (!Number.isFinite(ms) || moscowDate(ms / 1000) !== until) return undefined;
    // не раньше завтрашнего дня по Москве: срок «до сегодня» закрыл бы вход через несколько часов
    if (until <= moscowDate(now)) return undefined;
    return ms / 1000;
  }
  return undefined;
}

const dayMonth = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });

// подпись срока: «до 15 декабря» (день по Москве) или «без срока»
export const accessText = accessUntil =>
  accessUntil == null ? 'без срока' : `до ${dayMonth.format(new Date(accessUntil * 1000))}`;

// срок гостя при принятии приглашения: дни — от принятия, дата — конец того дня по Москве (проверена при
// создании; приглашение с датой живёт не дольше неё, поэтому дата ещё не прошла), без срока — null
export const acceptedUntil = (access, now) =>
  typeof access?.until === 'string' ? Date.parse(access.until + 'T23:59:59+03:00') / 1000 : accessUntilOf(access, now);

// срок в строке журнала о приглашении: «срок 14 дней», «срок до 15 декабря», «без срока»
export function inviteTermText(access, now) {
  if (access?.forever === true) return 'без срока';
  if (Object.hasOwn(access ?? {}, 'days')) return `срок ${access.days} дней`;
  return `срок ${accessText(acceptedUntil(access, now))}`;
}
