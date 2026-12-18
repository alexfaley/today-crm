// Подставляем за один проход: фигурные скобки в имени клиента не становятся командами.
export function fillMessageTemplate(text, { contact, manager, deal }) {
  const values = { имя: contact, менеджер: manager, сделка: deal };
  return text.replace(/\{(имя|менеджер|сделка)\}/gu, (_, key) => values[key] || '');
}
