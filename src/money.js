// today CRM: валюта бюджета — настройка установки: ₽, $, €, RSD. Формат — по языку интерфейса:
// «1 234 ₽», «$1,234», «1.234 RSD». Валюта запоминается в браузере, чтобы суммы были верными с первого кадра.
import { intlLocale, lang } from './i18n.js';
import { readLocal, writeLocal } from './storage.js';

export const CURRENCIES = [
  ['RUB', '₽'],
  ['USD', '$'],
  ['EUR', '€'],
  ['RSD', 'RSD'],
];
const DEFAULT_BY_LANG = { ru: 'RUB', en: 'USD', sr: 'RSD' };
const KEY = 'today-crm-currency';
let current = (() => {
  const v = readLocal(KEY);
  return CURRENCIES.some(([k]) => k === v) ? v : DEFAULT_BY_LANG[lang()] || 'RUB';
})();
export const currency = () => current;
export function setCurrency(code) {
  if (!CURRENCIES.some(([k]) => k === code)) return;
  current = code;
  writeLocal(KEY, code);
}
// неразрывные пробелы Intl (обычный и узкий) — обычным: суммы копируются и сравниваются как текст
const NBSP = new RegExp('[\\u00a0\\u202f]', 'g');
export const currencySign = () => CURRENCIES.find(([k]) => k === current)?.[1] || current;
// сумма с валютой, без копеек
export const money = n =>
  new Intl.NumberFormat(intlLocale(), {
    style: 'currency',
    currency: current,
    maximumFractionDigits: 0,
    minimumFractionDigits: 0,
  })
    .format(Number(n) || 0)
    .replace(NBSP, ' ');
// только число группами — для полей ввода
export const moneyNumber = n =>
  new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: 0 }).format(Number(n) || 0);
