// Единственный пул потока записи загрузки в процессе CRM и уборка планов по сроку.
import { db, searchIndex } from './core.js';
import { createImportPool } from './import-pool.js';
import { purgeExpired } from './import/plans.js';
import { isWriting } from './write-state.js';

export const importPool = createImportPool({ db });

// после применения тысячи записей помечены «пересчитать» для поиска: разбираем отметки кусками по 500 с отдачей цикла
// событий, пока никто не искал (первый поиск за один проход стоил >1 с на 50 000 записей)
let draining = false;
export function drainSearchMarks({ slice = 500, pauseMs = 10 } = {}) {
  if (draining) return;
  draining = true;
  const step = () => {
    let done = 0;
    try {
      done = searchIndex.refreshSlice(slice);
    } catch (error) {
      console.error('поиск: фоновый пересчёт отметок:', error.message);
    }
    if (done && !isWriting()) setTimeout(step, pauseMs).unref();
    else draining = false;
  };
  setTimeout(step, pauseMs).unref();
}
importPool.onIdle(() => drainSearchMarks());

// просроченные планы и их строки: при старте и раз в час (в тестах таймер не нужен: уборку вызывают напрямую)
export function startPlanPurge() {
  // процесс перезапускали посреди расчёта: поток умер, транзакция откатилась, планы остались «считается»
  db.prepare("UPDATE import_plans SET status='failed' WHERE status IN ('computing','applying')").run();
  const run = () => {
    if (isWriting()) return;
    try {
      purgeExpired(db);
    } catch (error) {
      console.error('уборка планов загрузки:', error.message);
    }
  };
  run();
  setInterval(run, 3600e3).unref();
}
