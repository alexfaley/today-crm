// Общий замок писателя (переезд из ОМА): поток записи в процессе один. Его берут применение
// загрузки таблиц (server/import-pool.js) и перенос воронки переезда (server/migration/runner.js) на всё время своей
// транзакции. Кто пришёл вторым, ждёт в очереди по порядку прихода, отказа нет. Основной поток замок не берёт: его записи
// задерживают ворота (server/write-gate.js).
// Флаг «поток записи держит базу» (server/write-state.js) ведёт сам замок: он поднят, пока замок у кого-то, и опускается,
// только когда замок свободен и никто его не ждёт. Расчёт плана загрузки замка не берёт и флаг не трогает (доработка N1).
import { setWriting } from './write-state.js';

const waiters = [];
let holder = null;

function grant(name) {
  holder = { name, since: Date.now() };
  setWriting(true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holder = null;
    const next = waiters.shift();
    if (next) next(grant(next.writer));
    else setWriting(false);
  };
}

/** Взять замок сразу: функция «отпустить» или null, если замок занят. */
export function tryAcquireWriter(name) {
  return holder || waiters.length ? null : grant(name);
}

/** Взять замок: Promise с функцией «отпустить». Ждёт, пока предыдущие писатели отпустят. */
export function acquireWriter(name) {
  const now = tryAcquireWriter(name);
  if (now) return Promise.resolve(now);
  return new Promise(resolve => {
    resolve.writer = name;
    waiters.push(resolve);
  });
}

/** Кто держит замок сейчас ('import' | 'migration' | null) и сколько ждут. */
export const writerState = () => ({ holder: holder?.name ?? null, waiting: waiters.length });
