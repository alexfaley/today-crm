// today CRM: разбор JSON из базы и из памяти браузера. Испорченная или пустая строка даёт значение по умолчанию:
// настройка или поле, сохранённые с ошибкой, не должны ронять экран.
export function parseJson(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(raw) ?? fallback;
  } catch {
    return fallback;
  }
}
// разобранный JSON нужного вида: объект ({}), список ([]) — иначе значение по умолчанию
export const parseJsonObject = raw => {
  const value = parseJson(raw, {});
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
};
export const parseJsonList = raw => {
  const value = parseJson(raw, []);
  return Array.isArray(value) ? value : [];
};
// значения своих полей сделки, контакта, компании (колонка custom_values)
export const customValuesOf = item => parseJsonObject(item?.custom_values);
