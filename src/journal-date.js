import { intlLocale, t } from './i18n.js';
// Журнал сделки и карточек: день пишется слева у первой записи дня, у самих записей — только время.
const parse = value =>
  value ? new Date(String(value).includes('T') ? value : String(value).replace(' ', 'T') + 'Z') : null;
const sameDay = (a, b) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export function journalDay(value, now = new Date()) {
  const date = parse(value);
  if (!date || !Number.isFinite(date.getTime())) return '';
  const shift = days => {
    const d = new Date(now);
    d.setDate(now.getDate() + days);
    return d;
  };
  if (sameDay(date, now)) return t('Сегодня');
  if (sameDay(date, shift(-1))) return t('Вчера');
  if (sameDay(date, shift(1))) return t('Завтра');
  return date.toLocaleDateString(intlLocale(), { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function journalTime(value) {
  const date = parse(value);
  return date && Number.isFinite(date.getTime())
    ? date.toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' })
    : '';
}
