// today CRM: поток поиска (скорость). Поиск по большой базе занимает ядро на десятки и сотни миллисекунд;
// в основном потоке остальные запросы ждали его конца (на тестовом сервере — до 2,8 с). Здесь выдачу считает
// постоянный поток (server/search-worker.js, server/search-run.js) со своим подключением к базе только на чтение:
// пересчёт индекса основной поток делает до отправки, WAL показывает потоку все сохранённые правки. Поток один и
// живёт долго — поиск частый, запуск потока на каждый стоил бы ~35 мс ядра. Упал — ждущим запросам 503, следующий
// поиск поднимает новый поток.
// Очередь — здесь, поток получает поиски по одному. Новый поиск того же человека из той же вкладки заменяет его
// прежний, ещё не начатый (подсказки при наборе шлют поиск на каждое слово): прежний получает SearchSupersededError.
// Вкладка — заголовок X-Tab (src/api.js); у агента MCP и ключа API его нет, у них свой канал:
// поиск агента и подсказки в браузере того же сотрудника не вытесняют друг друга (так же мешали друг
// другу автотесты под одним сотрудником). Ждущих поисков одного сотрудника — не больше PER_USER: лишний вытесняет
// его самый старый, вкладками очередь не занять. Проверка — tests/search-speed.test.js (тот же ответ),
// tests/search-thread.speed.js, tests/search-limits.test.js.
//   SEARCH_WAITING    сколько поисков ждут потока (по умолчанию 32), дальше — «сервер занят»
//   SEARCH_MEMORY_MB  предел памяти потока (по умолчанию 96)
import { Worker } from 'node:worker_threads';
import { db } from './core.js';
import { HeavyBusyError, HeavyFailedError } from './heavy-pool.js';

const num = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};
const WAITING = num('SEARCH_WAITING', 32),
  MEMORY_MB = num('SEARCH_MEMORY_MB', 96);

export class SearchSupersededError extends Error {}

let worker = null,
  current = null,
  restarts = 0;
const queue = [];
export const searchThreadStats = () => ({ waiting: queue.length, running: !!current, restarts, alive: !!worker });
// замеры нагрузки (LOAD_METRICS): поток поиска отдаёт память кэшей SQLite своего подключения
export const shrinkSearchThread = () => (worker ? runSearchThread({ shrink: true }) : Promise.resolve(null));
// куча потока поиска — для замеров нагрузки (LOAD_METRICS)
export const searchThreadHeap = async () => (worker?.getHeapStatistics ? worker.getHeapStatistics() : null);

function start() {
  const thread = new Worker(new URL('./search-worker.js', import.meta.url), {
    workerData: { path: db.name, test: process.env.NODE_ENV === 'test' },
    execArgv: [], // флаги родителя потоку не передаём
    resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB, maxYoungGenerationSizeMb: 16 },
  });
  thread.on('message', ({ result, error }) => {
    const job = current;
    current = null;
    if (error !== undefined) job?.reject(new Error(error));
    else job?.resolve(result);
    next();
  });
  thread.on('error', () => {}); // причину сообщит 'exit'
  thread.on('exit', () => {
    if (worker === thread) worker = null;
    restarts++;
    const failed = new HeavyFailedError('Поиск не выполнился, повторите');
    current?.reject(failed);
    current = null;
    for (const job of queue.splice(0)) job.reject(failed);
  });
  return thread;
}

function next() {
  if (current) return;
  if (!queue.length) {
    worker?.unref(); // свободный поток не держит процесс
    return;
  }
  current = queue.shift();
  worker ??= start();
  worker.ref();
  worker.postMessage({ args: current.args });
}

// выше числа потоков автотестов (перед выпуском 4, в CI 2): все они ищут под одним сотрудником
const PER_USER = 6;
const supersede = index => queue.splice(index, 1)[0].reject(new SearchSupersededError('Поиск заменён новым'));

// args — как у runSearch (server/search-run.js), кроме db; owner — чей поиск { user, tab }: прежний поиск того же
// сотрудника из той же вкладки, ещё не начатый, заменяется этим
export function runSearchThread(args, owner) {
  if (owner !== undefined) {
    const same = queue.findIndex(job => job.owner?.user === owner.user && job.owner.tab === owner.tab);
    if (same >= 0) supersede(same);
    const mine = queue.filter(job => job.owner?.user === owner.user);
    if (mine.length >= PER_USER) supersede(queue.indexOf(mine[0]));
  }
  if (queue.length >= WAITING)
    return Promise.reject(new HeavyBusyError('Сервер занят поиском, повторите через пару секунд'));
  return new Promise((resolve, reject) => {
    queue.push({ args, owner, resolve, reject });
    next();
  });
}
