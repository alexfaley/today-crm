// Общее для движков загрузки (new-deals.js, update-deals.js): сбор проблем с номерами строк, образцы, проверки допуска.
import { SheetError } from './sheet.js';

export const MAX_PROBLEMS = 50;
export const MAX_SAMPLES = 20;

// остановка строки: проблема записана, строка дальше не обрабатывается
export class RowSkip extends Error {}

export function createReport() {
  const problems = [];
  const warnings = [];
  const samples = {};
  let problemTotal = 0;
  return {
    problems,
    warnings,
    samples,
    get problemTotal() {
      return problemTotal;
    },
    problem(row, text) {
      problemTotal++;
      if (problems.length < MAX_PROBLEMS) problems.push({ row, text });
    },
    // строка отклонена: записать проблему и перейти к следующей строке
    deny(row, text) {
      this.problem(row, text);
      throw new RowSkip();
    },
    sample(kind, item) {
      const list = (samples[kind] ??= []);
      if (list.length < MAX_SAMPLES) list.push(item);
    },
    warn(text) {
      if (!warnings.includes(text)) warnings.push(text);
    },
    done: () => ({ problems, problemTotal, warnings, samples }),
  };
}

// колонки, на которые ссылаются настройки: все должны быть в таблице (иначе остановка плана с перечнем колонок)
export function requireColumns(used, columns) {
  for (const column of used)
    if (!columns.includes(column))
      throw new SheetError(`В таблице нет колонки «${column}». Есть: ${columns.join(', ')}`);
}

export const NO_DETAILS =
  'Роль не видит телефоны и почты контактов: загрузка не заполняет их и не ищет по ним. Уберите из настроек телефон и почту';

// «Только из API»: личный ключ поле не пишет. Скрытые от роли поля сюда не доходят: ops.field отвечает о них «нет поля»
export function readOnlyField(grant, field, entity) {
  if (grant.apiOnlyFields.includes(field.id))
    throw new SheetError(
      `Поле «${field.name}» ${entity} заполняется только общим ключом интеграции: личный ключ его не пишет`,
    );
}

// список номеров строк для сообщения: «3, 7, 9 и ещё 4»
export function rowList(rows, max = 5) {
  const head = rows.slice(0, max).join(', ');
  return rows.length > max ? `${head} и ещё ${rows.length - max}` : head;
}
