// Поток записи копирования сделок и воронок (server/deal-copy.js). Копия воронки на 10 000 сделок
// пишет около 2 с на машине разработчика (замер: на каждую сделку срабатывают триггеры истории этапов, вебхуков, поиска
// и автора) — на боевом ядре это около 25 с. В основном потоке это остановило бы ответы всем, поэтому копия пишется,
// как применение загрузки таблиц и перенос воронки переезда: свой поток (server/copy-worker.js) со своим подключением,
// одна транзакция, общий замок писателя (server/writer-lock.js). Пока поток пишет, флаг «пишет» поднят, ворота записи
// (server/write-gate.js) задерживают записи основного потока, чтения идут как обычно (WAL).
// Копирование ждёт ответа: маршрут отвечает, когда транзакция зафиксирована (или откатилась с ошибкой).
// Маршруты копии ворота записи не ждут (server/index.js): второе копирование того же сотрудника получает отказ сразу,
// а не после первого; в очередь замка они встают здесь.
//   COPY_POOL_WAITING    сколько копирований ждёт очереди (по умолчанию 2), дальше — «сервер занят»
//   COPY_POOL_MEMORY_MB  предел памяти потока (по умолчанию 128, как у загрузки: номера сделок и пачка по 500 строк)
//   COPY_LIMIT_MS        предел времени одного копирования (по умолчанию 600 000: воронка на 200 000 сделок
//                        на боевом ядре — около 8 минут); вышел — поток остановлен, транзакция откатилась
import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';
import { acquireWriter, tryAcquireWriter } from './writer-lock.js';

const num = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

export class CopyBusyError extends Error {}
// у сотрудника уже идёт или ждёт копирование: 409 без Retry-After, повтор браузера создал бы вторую копию
export class CopyUserBusyError extends Error {}
export class CopyFailedError extends Error {}
export const COPY_BUSY_TEXT = 'Сервер занят копированием, повторите через минуту';
export const COPY_USER_BUSY_TEXT = 'У вас уже идёт копирование. Дождитесь его конца';
export const COPY_FAILED_TEXT = 'Копирование не удалось, ничего не записано. Повторите';
export const COPY_TIMEOUT_TEXT = 'Копирование заняло слишком много времени и остановлено, ничего не записано';

// db — основное подключение (на время записи потока у него короткое ожидание блокировки); path — файл базы для потока
export function createCopyPool({
  db,
  path = db?.name,
  waiting = num('COPY_POOL_WAITING', 2),
  memoryMb = num('COPY_POOL_MEMORY_MB', 128),
  busyMs = 200,
  limitMs = num('COPY_LIMIT_MS', 600_000),
  testMode = process.env.NODE_ENV === 'test',
} = {}) {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const queue = [];
  const byUser = new Set();
  let active = null,
    restarts = 0;
  const initialTimeout = db.pragma('busy_timeout', { simple: true });

  function work(job) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./copy-worker.js', import.meta.url), {
        workerData: { path, test: testMode, job },
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: 32 },
      });
      let answer = null,
        timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        worker.terminate();
      }, limitMs);
      timer.unref?.();
      worker.once('message', message => {
        answer = message;
      });
      worker.once('error', () => {}); // причину сообщит 'exit' без ответа
      worker.once('exit', () => {
        clearTimeout(timer);
        if (!answer) {
          restarts++;
          return reject(new CopyFailedError(timedOut ? COPY_TIMEOUT_TEXT : COPY_FAILED_TEXT));
        }
        // ошибка данных (этап удалили, пока ждали очереди) — текст потока; прочее — общий текст
        if ('error' in answer) {
          if (!answer.known) console.error('copy-worker:', answer.error);
          return reject(new CopyFailedError(answer.known ? answer.error : COPY_FAILED_TEXT));
        }
        resolve(answer.result);
      });
    });
  }

  function next() {
    if (active || !queue.length) return;
    const entry = queue.shift();
    active = entry;
    const release = tryAcquireWriter('copy');
    if (release) return start(entry, release);
    acquireWriter('copy').then(r => start(entry, r));
  }
  function start(entry, release) {
    entry.release = release;
    entry.locked = true;
    db.pragma(`busy_timeout = ${busyMs}`);
    entry.startedAt = Date.now();
    work(entry.job).then(
      result => finish(entry, result, null),
      error => finish(entry, null, error),
    );
  }
  function finish(entry, result, error) {
    const release = entry.release;
    entry.release = null;
    try {
      active = null;
      byUser.delete(entry.job.userId);
      db.pragma(`busy_timeout = ${initialTimeout}`);
      try {
        events.emit('idle');
      } catch (e) {
        console.error('copy-pool: слушатель конца копирования:', e.message);
      }
    } finally {
      // замок писателя (и с ним флаг ворот) отпускается при любом исходе
      release?.();
    }
    if (error) entry.reject(error);
    else entry.resolve(result);
    setTimeout(next, 0).unref?.();
  }

  return {
    // job: { kind: 'pipeline' | 'deals', userId, … } → Promise<результат потока>
    run(job) {
      if (job.userId != null && byUser.has(job.userId))
        return Promise.reject(new CopyUserBusyError(COPY_USER_BUSY_TEXT));
      if (active && queue.length >= waiting) return Promise.reject(new CopyBusyError(COPY_BUSY_TEXT));
      if (job.userId != null) byUser.add(job.userId);
      const promise = new Promise((resolve, reject) => queue.push({ job, resolve, reject }));
      next();
      return promise;
    },
    // базу держит только копирование, получившее замок писателя
    writing: () => active !== null && active.locked === true,
    // чем занята база — для текста ворот записи и браузера (server/write-gate.js)
    kind: () => 'copy',
    // через сколько секунд вернуться задержанному воротами: остаток предела, не меньше 5 и не больше 60
    retryAfter() {
      if (!active?.startedAt) return 5;
      const left = Math.ceil((limitMs - (Date.now() - active.startedAt)) / 1000);
      return Math.min(60, Math.max(5, left));
    },
    stats: () => ({ active: active ? 1 : 0, waiting: queue.length, restarts }),
    onIdle: cb => events.on('idle', cb),
    offIdle: cb => events.off('idle', cb),
  };
}
