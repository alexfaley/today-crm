// today CRM: поток одного отчёта (server/heavy-pool.js). Своё подключение к базе только на чтение; считает те же
// функции, что и основной поток, с теми же аргументами. Права сам не считает: границы отчёта (воронки, люди) и видимость
// смотрящего (vis — visibilityOf из server/access/policy.js, для «Моего дня» и ячеек «Сравнения») приходят в аргументах.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { reportBytes } from './report-json.js';
import { computeReport } from './reports.js';
import { computeCompare } from './report-compare.js';
import { computeDay, computeTeam } from './report-day.js';
import { mmapBytes } from './db.js';
import { useThreadSecret } from './comms/thread-key.js';
import { screenReport, listBuffers } from './report-screen.js';
import { pickTab } from './report-tabs.js';
import { journalPage, journalSummary } from './journal.js';
import { containsSearch, hasEntityTag, tagsDiff } from './search-index.js';

const db = new Database(workerData.path, { readonly: true });
// Обращения к истории многих воронок перемежаются. В потоке чтения даём SQLite
// отображать до 1 ГиБ файла. Страницы вытесняются ядром, явный SQLITE_MMAP_MB
// (включая 0) оставляем без изменений.
const mapReport = ['report', 'compare'].includes(workerData.job.kind) && process.env.SQLITE_MMAP_MB == null;
db.pragma(`mmap_size = ${mapReport ? 1024 * 1024 * 1024 : mmapBytes()}`);
// функции SQL — те же, что в основном потоке (server/core.js, server/api-v4.js): лента истории и события v4 идут сюда
db.function('contains_search', { deterministic: true }, containsSearch);
db.function('has_entity_tag', { deterministic: true }, hasEntityTag);
db.function('tags_diff', { deterministic: true }, tagsDiff);
// ключ разговора у сообщений в ответе (present.js): секрет из этой же базы, только чтение
useThreadSecret(db);
const kinds = {
  // tab — вкладка отчёта (server/report-tabs.js): ответ режется здесь, до сборки JSON; null — весь отчёт
  report: args => {
    const result = computeReport(db, args);
    return args.drill ? result : pickTab(result, args.tab);
  },
  compare: args => computeCompare(db, args),
  day: args => computeDay(db, args),
  team: args => computeTeam(db, args),
  // «Журнал действий»: страница и сводка; scope — journalScope смотрящего, посчитанный в основном потоке
  journal: ({ query, scope, page, vis }) => journalPage(db, query, { scope, page, vis }),
  journalSummary: ({ query, users, settings, scope }) => journalSummary(db, query, { users, settings, scope }),
  // готовые запросы основного потока (лента истории и события v4 у администратора): текст и аргументы собраны там
  // вместе с видимостью смотрящего, здесь они только выполняются; ответ — строки каждого запроса по порядку
  rows: ({ queries }) => queries.map(({ sql, args }) => db.prepare(sql).all(...args)),
};
// только для тестов пула: занять поток и уронить его
if (workerData.test)
  Object.assign(kinds, {
    sleep: ({ ms }) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      return { slept: ms };
    },
    crash: () => process.exit(1),
  });

// поток считает одну работу из workerData и завершается. json: 'all' | 'drill' | 'screen' — ответ маршруту готовыми байтами
// JSON (весь отчёт или сделки за цифрой; нет такой цифры — null), переданными без копирования: ответ отчёта по всем
// воронкам — десятки мегабайт, копия объекта и JSON.stringify в основном потоке стоили памяти и времени
const { kind, args, json, token } = workerData.job;
try {
  if (!kinds[kind]) throw new Error(`Неизвестный расчёт: ${kind}`);
  const result = kinds[kind](args);
  if (!json) parentPort.postMessage({ result });
  else if (json === 'screen') {
    // отчёт экрану частями (server/report-screen.js): первая порция и полные списки для страниц
    const { payload, lists } = screenReport(result, token);
    parentPort.postMessage({ bytes: payload, lists }, [payload.buffer, ...listBuffers(lists)]);
  } else {
    const part = json === 'drill' ? result.drill : result;
    if (part == null) parentPort.postMessage({ result: null });
    else {
      // свой буфер, не из общего пула Buffer — его можно передать без копирования
      const bytes =
        kind === 'report' && json === 'all' && !args.details
          ? reportBytes(part)
          : new TextEncoder().encode(JSON.stringify(part));
      parentPort.postMessage({ bytes }, [bytes.buffer]);
    }
  }
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
