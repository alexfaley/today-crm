// Значения своих полей: варианты списка и проверка значения по типу поля. Общее правило ручного ввода, API и загрузки
// таблиц (server/import/): значение, которое поле не принимает, не записывается молча, а даёт ошибку с понятным текстом.
import { parseJsonList } from '../src/json.js';

// варианты списка из ввода: от 1 до 50, до 120 знаков, без повторов без учёта регистра; не прошло — null
export const fieldOptions = input => {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) return null;
  const options = input.map(item => (typeof item === 'string' ? item.trim() : ''));
  if (
    options.some(item => !item || item.length > 120) ||
    new Set(options.map(item => item.toLocaleLowerCase('ru-RU'))).size !== options.length
  )
    return null;
  return options;
};
export const storedOptions = field => parseJsonList(field.options_json);
export const customValueError = (field, fieldValue) => {
  if (field.field_type === 'number' && fieldValue !== '' && !Number.isFinite(Number(fieldValue)))
    return 'Введите число';
  if (field.field_type === 'date' && fieldValue !== '' && !isCalendarDate(fieldValue)) return 'Введите дату';
  if (field.field_type === 'url' && fieldValue !== '' && !/^https?:\/\//i.test(fieldValue))
    return 'Нужен адрес с http:// или https://';
  if (field.field_type === 'select' && fieldValue !== '' && !storedOptions(field).includes(fieldValue))
    return 'Выберите вариант из списка';
  return null;
};

// ГГГГ-ММ-ДД, существующий день календаря: 2026-02-30 не дата
export function isCalendarDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  // setUTCFullYear: Date.UTC читает годы 0–99 как 1900–1999, а 0001–0099 — допустимые годы
  const d = new Date(0);
  d.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}
