// today CRM: поток поиска (server/search-thread.js). Своё подключение к базе только на чтение, тот же расчёт выдачи,
// что был в маршруте (server/search-run.js); видимость сотрудника (vis) приходит в аргументах готовой.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { runSearch } from './search-run.js';
import { mmapBytes } from './db.js';
import { useThreadSecret } from './comms/thread-key.js';
import { maskDetails } from '../src/contact-details.js';

const db = new Database(workerData.path, { readonly: true });
db.pragma(`mmap_size = ${mmapBytes()}`);
// имя записи, как его видит роль без контактных данных (server/core.js): порядок выдачи поиска (search-run.js)
db.function('mask_details', { deterministic: true }, value => maskDetails(value) ?? null);
// ключ разговора у сообщений в ответе (present.js): секрет из этой же базы, только чтение
useThreadSecret(db);

parentPort.on('message', ({ args }) => {
  // только для тестов потока: уронить его или занять на заданные миллисекунды
  if (workerData.test && args.q === '__crash__') process.exit(1);
  // замеры нагрузки: отдать память кэшей SQLite этого подключения (search-thread.js shrinkSearchThread)
  if (args.shrink) {
    db.pragma('shrink_memory');
    parentPort.postMessage({ result: null });
    return;
  }
  if (workerData.test && /^__sleep__\d+$/.test(args.q))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(args.q.slice(9)));
  try {
    parentPort.postMessage({ result: runSearch(db, args) });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  }
});
