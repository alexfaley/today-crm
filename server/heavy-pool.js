// today CRM: очередь отчётов в отдельных потоках (скорость). Отчёт по большой базе занимает ядро
// на секунды и держит сотни мегабайт; в основном потоке он останавливал ответы всем остальным, а отчёт по всем
// воронкам ронял CRM по памяти. Здесь каждый расчёт идёт в своём потоке (server/heavy-worker.js) со своим
// подключением к базе только на чтение (WAL: правки основного потока видны сразу) и пределом памяти. Поток живёт
// один расчёт: память отчёта сразу возвращается, а не копится до предела (замер: живой поток держал
// ~170 МБ, и контейнер на 512 МБ убивал CRM). Вышел за предел или упал — запросу 503, CRM работает дальше.
// Образец очереди — server/image-clean.js. Проверка — tests/heavy-pool.speed.js.
//   HEAVY_POOL_SIZE      сколько отчётов считается одновременно (по умолчанию 1: у CRM одно ядро)
//   HEAVY_POOL_WAITING   сколько ждут очереди (по умолчанию 8), дальше — «сервер занят»
//   HEAVY_POOL_MEMORY_MB предел памяти потока (по умолчанию 128). Тестовый сервер: контейнер на 512 МБ
//                        в покое держит ~244 МБ (основной поток и поток поиска), с пределом 224 под тяжёлым
//                        участником CRM перезапускалась, со 128 — ни разу.
import { Worker } from 'node:worker_threads';
import { db } from './core.js';

const num = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};
const SIZE = num('HEAVY_POOL_SIZE', 1),
  WAITING = num('HEAVY_POOL_WAITING', 8),
  MEMORY_MB = num('HEAVY_POOL_MEMORY_MB', 128);

export class HeavyBusyError extends Error {}
export class HeavyFailedError extends Error {}

const queue = [];
let active = 0,
  threads = 0,
  restarts = 0;
// active — расчёты в работе, threads — живые потоки (ещё не завершились), restarts — сколько потоков упало
export const heavyPoolStats = () => ({ active, waiting: queue.length, threads, restarts });

// один расчёт в новом потоке: ответ — { result } или { error }; упал или вышел за память — 'error' / 'exit'
function work(job) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./heavy-worker.js', import.meta.url), {
      workerData: { path: db.name, test: process.env.NODE_ENV === 'test', job },
      execArgv: [], // флаги родителя потоку не передаём
      // Промежуточные события живут одну порцию из 512 сделок. В большой молодой куче
      // они накапливались между сборками мусора и добавляли около 20 МиБ к пику отчёта.
      resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB, maxYoungGenerationSizeMb: job.kind === 'report' ? 8 : 32 },
    });
    threads++;
    let answered = false;
    worker.once('message', message => {
      answered = true;
      worker.terminate();
      if ('error' in message) reject(new Error(message.error));
      else if (message.bytes) {
        const body = Buffer.from(message.bytes.buffer, message.bytes.byteOffset, message.bytes.length);
        resolve(message.lists ? { body, lists: message.lists } : body);
      } else resolve(message.result);
    });
    worker.once('error', () => {}); // причину сообщит 'exit' без ответа
    worker.once('exit', () => {
      threads--;
      if (answered) return;
      restarts++;
      reject(new HeavyFailedError('Отчёт не построился, повторите'));
    });
  });
}

function next() {
  while (queue.length && active < SIZE) {
    const { job, resolve, reject } = queue.shift();
    active++;
    // сначала учёт и следующая работа, потом ответ: иначе ответивший запрос ещё числится в работе
    const finish = () => {
      active--;
      next();
    };
    work(job).then(
      result => {
        finish();
        resolve(result);
      },
      error => {
        finish();
        reject(error);
      },
    );
  }
}

// kind: 'report' | 'compare' | 'day' | 'journal' | 'journalSummary' | 'rows' — те же аргументы, что у computeReport,
// computeCompare, computeDay, journalPage и journalSummary (server/journal.js).
// 'rows' — { queries: [{ sql, args }] }: выполняет собранные основным потоком запросы на чтение, ответ — массив строк
// по запросам (лента истории и события v4, server/api-v4.js; рассчитывает видимость сам основной поток).
// { json: 'all' | 'drill' } — вместо объекта байты JSON для ответа (весь отчёт или сделки за цифрой, нет — null);
// { json: 'screen', token } — { body, lists }: отчёт экрану частями и полные списки для страниц (report-screen.js)
export function runHeavy(kind, args, { json, token } = {}) {
  if (queue.length >= WAITING && active >= SIZE)
    return Promise.reject(new HeavyBusyError('Сервер занят отчётами, повторите через пару секунд'));
  return new Promise((resolve, reject) => {
    queue.push({ job: { kind, args, json, token }, resolve, reject });
    next();
  });
}

// ответ маршрута на ошибки очереди; остальные ошибки — обработчику Express
export function sendHeavyError(res, error, next) {
  if (error instanceof HeavyBusyError) {
    res.set('Retry-After', '2');
    return res.status(503).json({ error: error.message });
  }
  if (error instanceof HeavyFailedError) return res.status(503).json({ error: error.message });
  return next(error);
}

// строки готовых запросов в потоке отчётов. HEAVY_ROWS_INLINE=1 — в основном потоке (так считалось раньше;
// эталон для tests/heavy-rows.test.js).
// busyInline (смотрящий с ограниченной видимостью): слот занят — считается в основном потоке сразу, а не ждёт за отчётами
// 10–12 с. Компромисс: у такого смотрящего выборка узкая (условие видимости режет её по индексам, десятки миллисекунд
// на боевом ядре), поэтому основной поток она почти не держит; отдельный поток ради неё не заводим (память 512 МБ).
// Администратор и «все сделки» ждут поток: их выборка по всей базе.
export function heavyRows(queries, { busyInline = false } = {}) {
  if (process.env.HEAVY_ROWS_INLINE === '1' || (busyInline && active >= SIZE))
    return Promise.resolve(queries.map(({ sql, args }) => db.prepare(sql).all(...args)));
  return runHeavy('rows', { queries });
}
