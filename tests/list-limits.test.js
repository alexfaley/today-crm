// Сторож пределов: список с сервера не обрезается молча.
// В SQL каждый LIMIT идёт со страницей (OFFSET) или стоит в списке ниже с причиной; в интерфейсе нет .slice(0, N)
// на 20 и больше строк. Новый предел — либо страницы и X-Total-Count (server/paging.js), либо строка здесь с причиной.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const walk = dir =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'assets' ? [] : walk(path);
    return /\.(js|jsx|mjs)$/.test(name) ? [path] : [];
  });

// [файл, предел, сколько раз, почему можно]
const ALLOWED = [
  [
    'server/comms/mailing-recipients.js',
    'LIMIT @cap',
    1,
    'рассылка по открытым диалогам: до 2 000 уникальных клиентов, дубли пропускаем по курсору last_id',
  ],
  [
    'server/duplicate-guard.js',
    'LIMIT 5000',
    2,
    'защита от дублей: первое заполнение ключей идёт по базе страницами по номеру записи, не список для экрана',
  ],
  [
    'server/access/policy.js',
    'LIMIT ${GRANT_OWNERS_LIMIT',
    1,
    'допуск загрузки: список включённых сотрудников с потолком 500 (+1 — признак «больше»), не список для экрана',
  ],
  [
    'server/import/plans.js',
    'LIMIT ?',
    1,
    'строки плана загрузки читаются кусками по seq>курсор (до 10 000 строк в плане), не список для экрана',
  ],
  [
    'server/search-index.js',
    'LIMIT ?',
    1,
    'фоновый разбор отметок search_dirty порциями по 500 с отдачей цикла событий',
  ],
  [
    'server/activity-page.js',
    'LIMIT @limit',
    1,
    'страницы по before=<id> и X-Total-Count: лента сделки, контакта, компании',
  ],
  [
    'server/routes/deals.js',
    'LIMIT ${BULK_MAX',
    1,
    'массовое действие: больше 10 000 сделок сервер отклоняет с сообщением',
  ],
  [
    'server/routes/copy.js',
    'LIMIT ${BULK_MAX',
    1,
    '«Копировать в» по фильтру: больше 10 000 сделок сервер отклоняет с сообщением',
  ],
  ['server/routes/files.js', 'LIMIT 30', 1, 'подсказки при выборе записи для файла: сужаются запросом'],
  [
    'server/access/access-log.js',
    'LIMIT ${HISTORY_LIMIT',
    1,
    'история прав роли или сотрудника: последние 20 строк по замыслу, полный список — «Журнал действий»',
  ],
  ['server/duplicates.js', 'LIMIT ?', 1, 'журнал объединений: последние 50, отменить можно только недавнее'],
  ['server/integrations/webhook-queue.js', 'LIMIT @limit', 1, 'очередь вебхуков: пачками до конца'],
  [
    'server/routes/deals.js',
    'LIMIT @limit',
    1,
    'переписка сделки: последние 30 в карточке, раньше — страницами по курсору before=<id> (X-Next-Before) до конца',
  ],
  [
    'server/comms/threads.js',
    'LIMIT @limit',
    1,
    'окно чата: история одного разговора страницами по курсору before=<id> (X-Next-Before) до конца',
  ],
  [
    'server/comms/chat-list.js',
    'LIMIT @cap',
    5,
    'поиск диалогов в сделках, заявках и самостоятельных чатах: до 500 кандидатов на ветку, чтобы частое слово не передавало из потока всю базу, дальше уточнение запроса',
  ],
  [
    'server/comms/chat-list.js',
    'LIMIT @limit',
    1,
    'раздел «Диалоги»: разговоры страницами по курсору before=<номер последнего сообщения> (X-Next-Before) до конца',
  ],
  [
    'server/comms/list.js',
    'LIMIT @limit',
    1,
    'переписка для агента (list_communications): страницами по курсору before_id (_links.next) до конца, до 100 строк',
  ],
  [
    'server/comms/list.js',
    'LIMIT @scan',
    1,
    'переписка для агента за период: предел прочитанных строк за запрос (5000), дальше — курсор в _page и _links.next',
  ],
  [
    'server/comms/thread-key.js',
    'LIMIT @batch',
    1,
    'перенос ключа разговора conv_key: строки пачками по курсору id>@after до конца, один раз при подготовке базы',
  ],
  ['server/integrations/api-v1.js', 'LIMIT ?', 1, 'выгрузка сделок по курсору after=<id>: страницами до конца'],
  ['server/integrations/admin-routes.js', 'LIMIT 50', 1, 'журнал доставок вебхука для отладки: последние 50'],
  [
    'server/deal-board.js',
    'LIMIT @per',
    1,
    'первые карточки колонки доски; число колонки — в count, остальные догружаются страницами /api/deals?stage_id',
  ],
  ['server/search-index.js', 'LIMIT 2000', 1, 'пересчёт поискового индекса пачками, пока очередь не опустеет'],
  ['server/routes/tasks.js', 'LIMIT 3', 1, 'подсказки результата задачи: по замыслу не больше трёх'],
  [
    'server/routes/import-export.js',
    'LIMIT @limit',
    2,
    'выгрузка CSV потоком: пачки по id (after) до конца таблицы, server/csv.js streamCsv',
  ],
];

test('сторож пределов: SQL-списки со страницами или с причиной в списке разрешённых', () => {
  const found = new Map();
  for (const file of walk(join(root, 'server'))) {
    const text = readFileSync(file, 'utf8'),
      name = relative(root, file);
    for (const match of text.matchAll(/\bLIMIT\s+(\d+|@\w+|\?|\$\{\w+)/g)) {
      if (match[1] === '1') continue;
      if (/OFFSET/.test(text.slice(match.index, match.index + 40))) continue;
      const key = `${name} | LIMIT ${match[1]}`;
      found.set(key, (found.get(key) || 0) + 1);
    }
  }
  const allowed = new Map(ALLOWED.map(([file, limit, count]) => [`${file} | ${limit}`, count]));
  const unknown = [...found].filter(([key, count]) => allowed.get(key) !== count);
  assert.deepEqual(unknown, [], 'предел без страниц: добавьте OFFSET и X-Total-Count или причину в ALLOWED');
  const stale = [...allowed.keys()].filter(key => !found.has(key));
  assert.deepEqual(stale, [], 'в ALLOWED осталась строка, которой в коде больше нет');
});

test('сторож пределов: интерфейс не режет списки с сервера', () => {
  const cut = [];
  for (const file of walk(join(root, 'src')))
    for (const match of readFileSync(file, 'utf8').matchAll(/\.slice\(0,\s*(\d+)\)/g))
      if (Number(match[1]) >= 20) cut.push(`${relative(root, file)}: ${match[0]}`);
  assert.deepEqual(cut, [], 'список обрезан в браузере: нужна подгрузка страницами (paged-list.js, ListMore.jsx)');
});
