// today CRM: маска бюджета: цифры группами по три через пробел — «1 234 567», до 13 цифр
// (x xxx xxx xxx xxx), без копеек; ноль в поле не показываем — пустое поле значит «бюджета нет».
import { lang } from './i18n.js';

export const MONEY_DIGITS = 13;

// разделитель групп по языку: «1 234 567», «1,234,567», «1.234.567»
const GROUP_SEP = { en: ',', sr: '.' };
const groupSep = () => GROUP_SEP[lang()] || ' ';

export const moneyDigits = raw =>
  String(raw ?? '')
    .replace(/\D/g, '')
    .replace(/^0+/, '')
    .slice(0, MONEY_DIGITS);

export const formatMoneyInput = raw => moneyDigits(raw).replace(/\B(?=(\d{3})+(?!\d))/g, groupSep());

// значение для сервера: целое число, пустое поле — 0
export const moneyValue = raw => Number(moneyDigits(raw)) || 0;
