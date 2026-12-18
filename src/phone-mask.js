import { t } from './i18n.js';
// today CRM: маски телефона и почты контакта.
//
// Телефон: два поля — «Мобильный» (contacts.phone) и «Рабочий» (contacts.work_phone, с «доб.»).
// Российский номер пишем как +7 (___) ___-__-__: городской и мобильный одной длины. Номер с «+» и другим кодом
// страны — без маски, как ввели. Что не распознали (несколько номеров в строке, буквы, не та длина) — как есть.
// Почта: пробелы убираем, буквы строчные; без «@» или без точки после «@» — «Проверьте почту», сохранить нельзя.
// Модуль общий: им пользуются поля ввода в браузере и сервер при сохранении (server/routes/*.js).

export const PHONE_PLACEHOLDER = '+7 (___) ___-__-__';
export const EMAIL_ERROR = t('Проверьте почту');

const EXT = /\s*[,;]?\s*(?:доб(?:авочный)?|вн(?:утр(?:енний)?)?|ext|x)\.?\s*:?\s*(\d{1,6})\s*$/i;
const PHONE_CHARS = /^[\d\s+()\-.]*$/;

// цифры номера без кода страны; null — номер другой страны («+» и код не 7)
export function nationalDigits(raw) {
  const text = String(raw ?? '').trim(),
    d = text.replace(/\D/g, '');
  if (text.startsWith('+')) return d && d[0] !== '7' ? null : d.slice(1);
  return d[0] === '7' || d[0] === '8' ? d.slice(1) : d;
}

// маска по набранным цифрам: без хвостовых скобок и дефисов, чтобы стирание шло по цифрам
const masked = d => {
  let s = '+7';
  if (d.length) s += ' (' + d.slice(0, 3);
  if (d.length > 3) s += ') ' + d.slice(3, 6);
  if (d.length > 6) s += '-' + d.slice(6, 8);
  if (d.length > 8) s += '-' + d.slice(8, 10);
  return s;
};

// отделить добавочный: «+7 495 123-45-67 доб. 12» → { main: '+7 495 123-45-67', ext: '12' }
export function splitExt(raw) {
  const text = String(raw ?? '').trim(),
    m = text.match(EXT);
  return m ? { main: text.slice(0, m.index).trim(), ext: m[1] } : { main: text, ext: '' };
}

// номер для сохранения: российский — по маске (с «доб.», если был), остальное — как ввели, без лишних пробелов
export function formatPhone(raw) {
  const text = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  const { main, ext } = splitExt(text);
  if (!PHONE_CHARS.test(main)) return text;
  const d = nationalDigits(main);
  if (d === null || d.length !== 10 || !/^[3489]/.test(d)) return text;
  return masked(d) + (ext ? t(' доб. {0}', { 0: ext }) : '');
}

// номер распознан как российский по маске
export const isMaskedPhone = value => /^\+7 \(\d{3}\) \d{3}-\d{2}-\d{2}( доб\. \d{1,6})?$/.test(String(value ?? ''));
// мобильный: российский, код начинается с 9
export const isMobile = value => isMaskedPhone(value) && String(value)[4] === '9';

export function placePhone(raw) {
  const phone = formatPhone(raw);
  return isMaskedPhone(phone) && !isMobile(phone) ? { phone: '', work_phone: phone } : { phone, work_phone: '' };
}

export function splitPhones(raw) {
  const parts = String(raw ?? '')
    .split(/[,;\n]+/)
    .map(p => p.trim())
    .filter(Boolean);
  if (!parts.length) return { phone: '', work_phone: '' };
  const out = { phone: '', work_phone: '' };
  for (const part of parts) {
    const f = formatPhone(part);
    if (!isMaskedPhone(f)) return parts.length === 1 ? { phone: f, work_phone: '' } : null;
    const key = isMobile(f) ? 'phone' : 'work_phone';
    if (out[key] && out[key] !== f) return null;
    out[key] = f;
  }
  return out;
}

// ввод в поле: маска по мере набора. paste — вставка (длинную вставку не режем, оставляем как есть).
// prev — прежнее значение: лишняя цифра после полного номера не набирается.
export function typePhone(raw, prev = '', { paste = false } = {}) {
  const text = String(raw ?? '');
  if (!/\d/.test(text)) return text.trim() === '+' ? '+' : '';
  const d = nationalDigits(text);
  if (d === null || !PHONE_CHARS.test(text)) return text;
  if (d.length > 10) {
    if (paste) return text;
    const before = nationalDigits(prev);
    if (before !== null && before.length === 10 && PHONE_CHARS.test(prev)) return prev;
    return text;
  }
  return masked(d);
}

// курсор после маски: столько же цифр слева, сколько было до неё
export function caretAfter(value, digitsBefore) {
  if (digitsBefore <= 0) return 0;
  let seen = 0;
  for (let i = 0; i < value.length; i++) if (/\d/.test(value[i]) && ++seen === digitsBefore) return i + 1;
  return value.length;
}

export const normalizeEmail = raw =>
  String(raw ?? '')
    .replace(/\s+/g, '')
    .toLowerCase();
// пустая почта — можно; иначе одна «@», до неё что-то есть, после неё точка и что-то за ней
export const validEmail = raw => {
  const e = normalizeEmail(raw);
  return e === '' || /^[^@]+@[^@.][^@]*\.[^@.]+$/.test(e);
};

// список почт через запятую («Почта 3» хранит четвёртую и следующие почты): пусто — можно, иначе каждая почта верна
export const validEmailList = raw =>
  String(raw ?? '')
    .split(/[\s,;]+/)
    .filter(Boolean)
    .every(validEmail);

// ссылка «позвонить»: цифры номера, добавочный — после паузы (запятая), как набирает телефон
export function telLink(value) {
  const { main, ext } = splitExt(value);
  const number = main.replace(/[^+\d]/g, '');
  return number ? `tel:${number}${ext ? `,${ext}` : ''}` : '';
}
