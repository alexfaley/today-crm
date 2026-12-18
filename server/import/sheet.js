// Общие функции загрузки таблицы без базы: порт tools/import/crm_db.py (clean, is_empty,
// cell, render, match_key, merge_tags, clean_email, normalize) и раскладки телефонов. Телефон — src/phone-mask.js
// (первоисточник; tools/import/phones.py — его порт). Расхождения с Python записаны в docs/dev/import.md:
//  - регистр: везде toLocaleLowerCase('ru-RU') (Python смешивает SQL lower() и str.lower());
//  - городской номер вида «+7 (495) 1234567» (не по маске): Python кладёт в «Рабочий», JS (placePhone) — в «Мобильный».
import { formatPhone, isMaskedPhone, isMobile, placePhone } from '../../src/phone-mask.js';

export const EMPTY = new Set(['', '-', '—', '–', 'нет', 'не нашла', 'не нашли', 'n/a']);
// строчные буквы для сравнения: как в браузере, «ё» и «е» одно и то же (ключи поиска и ru_lower в SQL строятся этой функцией)
export const lower = value =>
  String(value ?? '')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е');

// ошибка плана: остановка, как SystemExit у Python-загрузчика. row — номер строки таблицы (с 1), если известен
export class SheetError extends Error {
  constructor(message, row = null) {
    super(message);
    this.row = row;
  }
}

// невидимые символы (нулевой ширины, мягкий перенос, метка порядка байт) из ячеек таблицы убираются: из-за них одинаковые
// на вид названия и номера не находили друг друга. Апостроф перед номером или ником — метка «текст» таблицы: так их
// выгружает amoCRM ('+79031041575, '@nick); с ним телефон не узнавался, а ник не совпадал (проба переезда)
export const clean = value =>
  String(value ?? '')
    .replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^'(?=[+\d@(])/, '');

export const isEmpty = (value, extra = []) => {
  const v = lower(clean(value));
  return EMPTY.has(v) || extra.some(x => lower(x) === v);
};

// значение колонки строки; колонки нет в таблице — ошибка плана. columns — все колонки плана (строка могла
// не прислать пустые ячейки), без них колонка должна быть в самой строке, как у Python
export function cell(row, column, columns = null) {
  const known = columns ? columns.includes(column) : Object.hasOwn(row, column);
  if (!known)
    throw new SheetError(`В таблице нет колонки «${column}». Есть: ${(columns ?? Object.keys(row)).join(', ')}`);
  return clean(row[column]);
}

// «{Компания} — {Имя}» → значения колонок; пустые части и лишние тире по краям убираются
export function render(template, row, columns = null) {
  const text = template.replace(/\{([^}]+)\}/g, (_, name) => cell(row, name, columns));
  return clean(text.replace(/^\s*[—–-]\s*|\s*[—–-]\s*$/g, ''));
}

// ключ поиска того же человека: ник Telegram без https://t.me/ и @, строчными; остальное — без пробелов
export function matchKey(value) {
  const v = lower(clean(value).replace(/\s+/g, ''));
  return v.replace(/^(https?:\/\/)?(www\.)?(t\.me\/|telegram\.me\/)?@?/, '').replace(/\/+$/, '');
}

export function mergeTagList(old, extra) {
  const out = [];
  for (const raw of [...String(old ?? '').split(','), ...extra]) {
    const tag = clean(raw);
    if (tag && !out.some(t => lower(t) === lower(tag))) out.push(tag);
  }
  return out;
}
// как у Python: переполнение молча обрезается (снимок golden); загрузка проверяет предел сама (mergeTagsStrict)
export const mergeTags = (old, extra) => mergeTagList(old, extra).join(', ').slice(0, 1000);
export function mergeTagsStrict(old, extra) {
  const text = mergeTagList(old, extra).join(', ');
  if (text.length > 1000) throw new SheetError('Теги сделки не помещаются в 1000 знаков');
  return text;
}
// строка не длиннее n знаков по кодовым точкам (эмодзи не режется пополам, как при .slice по UTF-16)
export const cut = (text, n) => {
  const list = Array.from(String(text ?? ''));
  return list.length > n ? list.slice(0, n).join('') : String(text ?? '');
};

export function cleanEmail(value) {
  const v = lower(clean(value)).replace(/ /g, '');
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : '';
}

// значение своего поля: дата ДД.ММ.ГГГГ → ГГГГ-ММ-ДД, ссылка на Telegram без пробелов
export function normalize(value, fieldType, name = '') {
  if (fieldType === 'date') {
    const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(value);
    if (m) return `${m[3]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[1])).padStart(2, '0')}`;
    return /^\d{4}(-\d{2}-\d{2})?$/.test(value) ? value : '';
  }
  if (/t\.me\/|^@/.test(value) || ['tg', 'telegram', 'телеграм', 'тг'].includes(lower(name)))
    return value.replace(/\s+/g, '');
  return value;
}

// телефон как в CRM: по маске; для phone городской номер уходит в work_phone. → { phone, work_phone }
export { formatPhone, isMaskedPhone, isMobile, placePhone };
