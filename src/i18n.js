// today CRM: языки интерфейса — русский, английский, сербский (латиница с č ć ž š đ).
// Ключ перевода — сама русская строка: t('Новая сделка'). Нет перевода — показывается русский текст, поэтому экран
// переводится по частям и ничего не ломается. Подстановки — {имя}: t('Показано {n} из {total}', { n, total }).
// Числа с падежами — tn(n, 'сделка', 'сделки', 'сделок'): для английского и сербского формы берутся из словаря.
// Язык выбирается до первого кадра (public/theme-boot.js кладёт его в <html lang>); смена языка перезагружает страницу.
// Словари — отдельными файлами (~270 КБ, треть главного файла): браузер грузит только словарь своего
// языка (src/boot.js), русскому не нужен ни один; сервер подключает оба через src/i18n-dicts.js.
import { readLocal, writeLocal } from './storage.js';

export const LANGS = [
  ['ru', 'Русский'],
  ['en', 'English'],
  ['sr', 'Srpski'],
];
export const LANG_KEY = 'today-crm-lang';
const DICTS = {};
const LOADERS = { en: () => import('./i18n/en.js'), sr: () => import('./i18n/sr.js') };
export const addDict = (code, dict) => {
  DICTS[code] = dict;
};
const INTL = { ru: 'ru-RU', en: 'en-US', sr: 'sr-Latn-RS' };

const readLang = () => {
  const stored = readLocal(LANG_KEY);
  if (LANGS.some(([k]) => k === stored)) return stored;
  const html = typeof document !== 'undefined' ? document.documentElement.lang : '';
  return LANGS.some(([k]) => k === html) ? html : 'ru';
};
let current = readLang();
// словарь своего языка; src/boot.js ждёт его до загрузки остальных модулей — t() на уровне модуля тоже получает
// перевод. Словарь не загрузился (нет сети) — интерфейс на русском, работа не останавливается
export const loadLang = () =>
  LOADERS[current] && !DICTS[current]
    ? LOADERS[current]()
        .then(m => addDict(current, m.default))
        .catch(() => {})
    : Promise.resolve();
export const lang = () => current;
// язык только для этой страницы, без записи в браузер: окно отчётов на промо-сайте повторяет язык сайта (?lang=…).
// Звать до загрузки словаря и экранов: подписи, собранные раньше, остаются на прежнем языке
export function pinLang(code) {
  if (LANGS.some(([k]) => k === code)) current = code;
}
export const intlLocale = () => INTL[current] || 'ru-RU';

// язык, пришедший в адресе (?lang) в этой вкладке: его кладёт public/theme-boot.js; null — не было
export const URL_LANG_KEY = 'today-crm-lang-url';
export function urlLang() {
  try {
    const code = sessionStorage.getItem(URL_LANG_KEY);
    return LANGS.some(([k]) => k === code) ? code : null;
  } catch {
    return null;
  }
}

// сменить язык: запомнить в этом браузере и перезагрузить, чтобы все экраны собрались заново
export function setLang(next, { reload = true } = {}) {
  if (!LANGS.some(([k]) => k === next) || next === current) return false;
  writeLocal(LANG_KEY, next);
  // при перезагрузке язык страницы до неё прежний: иначе кадр, отрисованный в ожидании перезагрузки, выходит
  // наполовину на новом языке (и тест i18n.spec.js уходил со страницы раньше перезагрузки)
  if (reload && typeof window !== 'undefined') window.location.reload();
  else current = next;
  return true;
}

const fill = (text, params) =>
  params ? text.replace(/\{(\w+)\}/g, (all, k) => (params[k] == null ? all : String(params[k]))) : text;

// перевод на заданный язык — для сервера (язык приходит в заголовке X-Lang) и t()
export function translate(code, ru, params) {
  const dict = DICTS[code];
  return fill((dict && dict[ru]) || ru, params);
}
export const t = (ru, params) => translate(current, ru, params);
export const langCode = code => (LANGS.some(([k]) => k === code) ? code : 'ru');

// падежи: ru — три формы (1, 2–4, 5+); перевод — по правилам языка (Intl.PluralRules), формы — в словаре под ключом
// «одна|две|пять»: en — «one|other», sr — «one|few|other»
const rules = {};
export const tn = (n, one, few, many) => pluralFor(current, n, one, few, many);
// падеж на заданный язык — для сервера
export function pluralFor(code, n, one, few, many) {
  const value = Math.abs(Number(n) || 0);
  if (code === 'ru' || !DICTS[code]) {
    const mod10 = value % 10,
      mod100 = value % 100;
    return mod10 === 1 && mod100 !== 11 ? one : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
  }
  const forms = DICTS[code][`${one}|${few}|${many}`];
  if (!forms) return pluralFor('ru', value, one, few, many);
  const list = forms.split('|');
  rules[code] ||= new Intl.PluralRules(INTL[code]);
  const kind = rules[code].select(value);
  const order = code === 'en' ? ['one', 'other'] : ['one', 'few', 'other'];
  return list[order.indexOf(kind)] ?? list[list.length - 1];
}
export const intlFor = code => INTL[code] || 'ru-RU';

// числа и даты по языку
export const fmtNumber = (n, options) => new Intl.NumberFormat(intlLocale(), options).format(n);
export const fmtDate = (d, options) => new Date(d).toLocaleDateString(intlLocale(), options);
export const fmtTime = (d, options) => new Date(d).toLocaleTimeString(intlLocale(), options);
export const fmtDateTime = (d, options) => new Date(d).toLocaleString(intlLocale(), options);
