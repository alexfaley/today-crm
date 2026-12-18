// Поток записи загрузки таблиц. Расчёт плана и применение идут в отдельном потоке
// (server/import-worker.js) со своим подключением на запись: основной поток не блокируется на секунды, пока пишутся
// тысячи строк. Писатель один (SQLite пишет одной транзакцией за раз), ждущих не больше IMPORT_POOL_WAITING (по
// умолчанию 2), дальше — «сервер занят» (503 с Retry-After). Поток живёт один расчёт. Вышел за память, упал или
// ошибся — транзакция откатывается, план становится failed, ворота записи открываются, остальным идёт работа.
//   IMPORT_POOL_WAITING    сколько ждёт очереди (по умолчанию 2)
//   IMPORT_POOL_MEMORY_MB  предел памяти потока (по умолчанию 128, как у отчётов: контейнер на 512 МБ). Замер на
//                          200 000 сделок, 10 000 строк: куча потока 51 МБ (новые сделки) и 26 МБ (обновление); план
//                          предельного размера (40 МБ строк) ещё укладывается
// Пока поток держит транзакцию, флаг «пишет» поднят (его ведёт замок писателя, server/writer-lock.js): ворота записи (server/write-gate.js) задерживают записи основного
// потока, таймеры пропускают такт, а у основного подключения короткое ожидание блокировки, чтобы случайная запись
// мимо ворот не заморозила цикл событий.
// Применение берёт общий замок писателя (server/writer-lock.js): пока воронку переезда пишет его поток, применение ждёт
// в очереди замка (статус плана не меняется, отказа нет) и стартует после.
import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';
import { setStatus, setStatusIf } from './import/plans.js';
import { acquireWriter, tryAcquireWriter } from './writer-lock.js';

const num = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

export class ImportBusyError extends Error {}
export class UserBusyError extends ImportBusyError {}
export class ImportFailedError extends Error {}

export const FAILED_TEXT = 'Расчёт не удался, повторите. Если повторяется, пришлите меньше строк';
export const TIMEOUT_TEXT =
  'Расчёт занял слишком много времени и остановлен, ничего не записано. Пришлите меньше строк или загрузите таблицу вне часов пик';
export const USER_BUSY_TEXT = 'У вас уже идёт расчёт или применение загрузки. Дождитесь его конца';

// db — основное подключение (статусы планов). path — файл базы для потока. Фабрика: тесты берут свой пул
export function createImportPool({
  db,
  path = db?.name,
  waiting = num('IMPORT_POOL_WAITING', 2),
  memoryMb = num('IMPORT_POOL_MEMORY_MB', 128),
  busyMs = 200,
  planLimitMs = num('IMPORT_PLAN_LIMIT_MS', 90_000),
  applyLimitMs = num('IMPORT_APPLY_LIMIT_MS', 150_000),
  pauseMs = num('IMPORT_POOL_PAUSE_MS', 3000),
  testMode = process.env.NODE_ENV === 'test',
} = {}) {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const queue = [];
  const inflight = new Map(); // «план:режим» → Promise: повторный запуск того же расчёта не стартует второй
  const byUser = new Map(); // сотрудник → расчёт в очереди или в работе: у одного сотрудника не больше одного
  let active = null,
    startedAt = 0,
    restarts = 0;
  const initialTimeout = db.pragma('busy_timeout', { simple: true });

  const key = job => `${job.planId}:${job.apply ? 'apply' : 'plan'}`;

  function work(job) {
    return new Promise((resolve, reject) => {
      const limit = job.apply ? applyLimitMs : planLimitMs;
      const worker = new Worker(new URL('./import-worker.js', import.meta.url), {
        workerData: { path, test: testMode, job },
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: 32 },
      });
      let answer = null,
        timedOut = false;
      // предел времени: поток останавливается, транзакция откатывается вместе с его подключением
      const timer = setTimeout(() => {
        timedOut = true;
        worker.terminate();
      }, limit);
      timer.unref?.();
      worker.once('message', message => {
        answer = message;
      });
      worker.once('error', () => {}); // причину сообщит 'exit' без ответа
      worker.once('exit', () => {
        clearTimeout(timer);
        if (timedOut && !answer) {
          restarts++;
          return reject(new ImportFailedError(TIMEOUT_TEXT));
        }
        if (!answer) {
          restarts++;
          return reject(new ImportFailedError(FAILED_TEXT));
        }
        if ('error' in answer) {
          console.error('import-worker:', answer.error);
          return reject(new ImportFailedError(FAILED_TEXT));
        }
        resolve(answer.result);
      });
    });
  }

  // итог в статус плана (основной поток, поток уже завершён и держит базу не он)
  // итог в статус плана; «применён» (его ставит сам поток вместе с данными) расчёт не затирает
  const RUNNING = ['computing', 'applying'];
  function settle(job, result, error) {
    if (error) return setStatusIf(db, job.planId, 'failed', RUNNING);
    const summary = JSON.stringify({
      summary: result.summary,
      problems: result.problems,
      problemTotal: result.problemTotal,
      warnings: result.warnings,
      samples: result.samples,
    });
    if (job.apply) {
      if (result.committed) return; // метку «применён» поставил сам поток вместе с данными
      if (result.mismatch)
        return setStatusIf(db, job.planId, 'blocked', RUNNING, {
          summary_json: JSON.stringify({
            ...JSON.parse(summary),
            problems: [{ row: null, text: result.mismatch }],
            problemTotal: 1,
          }),
        });
      return setStatusIf(db, job.planId, 'blocked', RUNNING, { summary_json: summary });
    }
    setStatusIf(db, job.planId, result.blocked ? 'blocked' : 'ready', RUNNING, { summary_json: summary });
  }

  function next() {
    if (active || !queue.length) return;
    const entry = queue.shift();
    active = entry;
    if (!entry.job.apply) return start(entry);
    // применение пишет только с замком писателя; свободный берётся сразу, занятый — после того, кто его держит
    const release = tryAcquireWriter('import');
    if (release) return start(entry, release);
    acquireWriter('import')
      .then(r => start(entry, r))
      .catch(error => console.error('import-pool: применение не запущено:', error.message));
  }
  function start(entry, release = null) {
    entry.release = release;
    entry.locked = release !== null;
    try {
      // статус плана: считается или применяется (пишем до потока: потом база у него, а ждущим планам пишет только он)
      setStatus(db, entry.job.planId, entry.job.apply ? 'applying' : 'computing');
      // план читает снимок базы и записи не держит; блокировка и ворота записи — только у применения (флаг ворот
      // поднимает замок писателя, server/writer-lock.js)
      if (entry.job.apply) {
        db.pragma(`busy_timeout = ${busyMs}`);
        startedAt = Date.now();
      }
      entry.startedAt = Date.now();
    } catch (error) {
      // поток не запущен: замок отпускает finish, расчёт получает ошибку
      return finish(entry, null, error);
    }
    work(entry.job).then(
      result => finish(entry, result, null),
      error => finish(entry, null, error),
    );
  }
  function finish(entry, result, error) {
    // замок писателя (и с ним флаг ворот) отпускается при любом исходе, даже если сломался шаг ниже
    const release = entry.release;
    entry.release = null;
    try {
      active = null;
      inflight.delete(key(entry.job));
      if (entry.job.apply) db.pragma(`busy_timeout = ${initialTimeout}`);
      byUser.delete(entry.job.grant?.userId);
      try {
        settle(entry.job, result, error);
      } catch (e) {
        console.error('import-pool: статус плана не записан:', e.message);
      }
      try {
        events.emit('idle');
      } catch (e) {
        console.error('import-pool: слушатель конца расчёта:', e.message);
      }
    } finally {
      release?.();
    }
    // ожидающие записи успевают пройти до следующего расчёта: между задачами пауза с открытыми воротами
    if (error) entry.reject(error);
    else entry.resolve(result);
    setTimeout(next, queue.length ? pauseMs : 0).unref?.();
  }

  return {
    // job: { kind, planId, settings, grant, columns, rowsCount, apply, expect? } → Promise<результат расчёта>
    run(job) {
      const same = inflight.get(key(job));
      if (same) return same;
      if (active && queue.length >= waiting)
        return Promise.reject(new ImportBusyError('Сервер занят загрузками, повторите через минуту'));
      const user = job.grant?.userId;
      if (user != null && byUser.has(user)) return Promise.reject(new UserBusyError(USER_BUSY_TEXT));
      if (user != null) byUser.set(user, true);
      const promise = new Promise((resolve, reject) => queue.push({ job, resolve, reject }));
      inflight.set(key(job), promise);
      next();
      return promise;
    },
    // очередь полна: новый расчёт получил бы отказ (маршрут проверяет до смены статуса плана)
    full: () => active !== null && queue.length >= waiting,
    // у сотрудника уже идёт или ждёт расчёт (маршрут проверяет до смены статуса плана)
    busyUser: userId => byUser.has(userId),
    isRunning: (planId, apply) => inflight.has(`${planId}:${apply ? 'apply' : 'plan'}`),
    // запись держит только применение: у плана блокировки нет
    // ждущее замка применение базу ещё не держит
    writing: () => active !== null && active.job.apply === true && active.locked === true,
    // через сколько секунд вернуться тому, кого задержали ворота: остаток предела применения, не меньше 5 и не больше 60
    retryAfter() {
      if (!active) return 5;
      const left = Math.ceil((applyLimitMs - (Date.now() - startedAt)) / 1000);
      return Math.min(60, Math.max(5, left));
    },
    stats: () => ({ active: active ? 1 : 0, waiting: queue.length, restarts }),
    onIdle: cb => events.on('idle', cb),
    offIdle: cb => events.off('idle', cb),
  };
}
