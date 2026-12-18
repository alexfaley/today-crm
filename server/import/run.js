// Один расчёт загрузки в открытом подключении: транзакция BEGIN IMMEDIATE, движок, откат для
// плана и фиксация для применения. «План» и «применение» гоняют один и тот же код, поэтому числа совпадают по
// построению. Проблемы плана (в том числе остановки вроде «нет колонки», «нет этапа») — откат в любом режиме: с
// ошибками ничего не записывается. Вызывает поток записи (server/import-worker.js) и тесты движков.
import { runNewDeals } from './new-deals.js';
import { runUpdateDeals } from './update-deals.js';

const ENGINES = { new_deals: runNewDeals, update_deals: runUpdateDeals };

// → { summary, problems, problemTotal, warnings, samples, blocked, committed }
// verify(result) → текст расхождения или null: проверка перед фиксацией применения (числа плана и применения).
// beforeCommit(db, result) — внутри той же транзакции, перед COMMIT (метка «применён» и удаление строк плана:
// данные и метка фиксируются вместе). afterEngine(result) — только для тестов (замедлить или уронить поток)
export function computePlan({
  db,
  kind,
  planId = null,
  settings,
  grant,
  rows,
  columns,
  apply = false,
  verify,
  beforeCommit,
  afterEngine,
}) {
  const engine = ENGINES[kind];
  if (!engine) throw new Error(`Неизвестный вид загрузки: ${kind}`);
  // план: отложенная транзакция только на чтение (снимок WAL), блокировки записи нет, движок пишет в слой памяти;
  // применение: BEGIN IMMEDIATE, запись одной транзакцией
  db.exec(apply ? 'BEGIN IMMEDIATE' : 'BEGIN');
  let done = false;
  try {
    const result = engine({ db, planId, settings, grant, rows, columns, apply });
    afterEngine?.(result);
    const blocked = result.problemTotal > 0;
    if (apply && !blocked) {
      const mismatch = verify?.(result) ?? null;
      if (mismatch) {
        db.exec('ROLLBACK');
        done = true;
        return { ...result, blocked: false, committed: false, mismatch };
      }
      beforeCommit?.(db, result);
      db.exec('COMMIT');
    } else db.exec('ROLLBACK');
    done = true;
    return { ...result, blocked, committed: apply && !blocked };
  } finally {
    // непредвиденная ошибка: транзакция не должна остаться открытой
    if (!done && db.inTransaction) db.exec('ROLLBACK');
  }
}
