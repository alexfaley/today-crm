// today CRM: обход GET-маршрутов сервера, как их зовёт интерфейс. Список маршрутов берётся из кода
// (app.get в server/), поэтому новый маршрут попадает в обход сам. Нужен сторожу планов запросов
// (tests/query-plans.test.js) и замеру времени маршрутов на большой базе (scripts/load/route-times.mjs).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../..', import.meta.url).pathname;

// чем подставить параметр маршрута; null — маршрут вне обхода (причина рядом). Новый маршрут с другим параметром —
// строка здесь, иначе сторож падает
export const PARAMS = {
  '/api/deals/:id/mailing-contact': () => null, // нужен ключ разговора, tests/comms-mailings.test.js
  '/api/mailings/:id': () => null, // в базе обхода нет рассылок, tests/comms-mailings.test.js
  '/api/deals/:id': ids => ids.deal,
  '/api/contacts/:id': ids => ids.contact,
  '/api/companies/:id': ids => ids.company,
  '/api/pipelines/:id': ids => ids.pipeline,
  '/api/inbox/:id': ids => ids.lead,
  '/api/chats/:id': ids => ids.chat,
  '/api/tasks/:id': ids => ids.task,
  '/api/v1/deals/:id': ids => ids.deal,
  '/api/v4/leads/:id': ids => ids.deal,
  '/api/v4/leads/pipelines/:id': ids => ids.pipeline,
  '/api/v4/users/:id': ids => ids.user,
  '/api/attachments/:id': () => null, // файлы: чтение файла, к базе — один запрос по номеру
  '/api/integrations/webhooks/:id': () => null, // вебхуков в тестовой базе нет
  '/api/public/forms/:token': () => null, // форма заявки: tests/public-form.test.js
  '/api/invite/:token': () => null, // приглашение гостя: поиск по уникальному token_hash, tests/access-stage4.test.js
  '/api/export/:kind': () => null, // выгрузки: tests/csv-speed.test.js
  '/api/import/plans/:id': () => null, // план загрузки: чтение плана по первичному ключу, tests/import-routes.test.js и import-plans.test.js
  '/api/migration/pipelines/:id': () => null, // переезд: число сделок считает ОМА, к базе — одно задание; tests/migration-routes.test.js
  '/api/me/custom-skin/files/:name': () => null, // картинка своего скина: строка user_skins по первичному ключу, tests/custom-skin.test.js
  '/api/public/comms-files/:id': () => null, // файл сообщения для мостика: только по подписанной ссылке, tests/comms-actions.test.js
  '/api/communications/:id': () => null, // запись звонка и вложения сервиса: строка ленты по первичному ключу и поток с сервиса, tests/comms-recording.test.js
};

// вне обхода: тяжёлое считается в отдельном потоке и проверяется своими сторожами
export const SKIP = [
  ['/api/export/deals.csv', 'выгрузка — tests/csv-speed.test.js'],
  ['/api/reports', 'отчёты — в потоке, tests/report-speed.test.js'],
  ['/api/reports/compare', 'сравнение менеджеров — в потоке, как отчёт'],
  ['/api/reports/day', '«Мой день» — в потоке, как отчёт'],
  ['/api/reports/journal', 'журнал действий — в потоке, как отчёт; ответ сверяет tests/journal*.test.js'],
  ['/api/reports/journal/summary', 'сводка журнала — в потоке, как отчёт'],
  ['/api/report-rows', 'строки отчёта — из готового отчёта'],
  ['/api/search', 'поиск — в потоке, tests/search-speed.test.js'],
  ['/api/_load/metrics', 'замеры нагрузочного теста'],
  ['/{*path}', 'страница приложения, без базы'],
];

// варианты, которыми пользуется интерфейс: фильтры, сортировки, поиск в списках, вкладки карточек
export const EXTRA = ids => [
  `/api/deals/board?pipeline_id=${ids.pipeline}&per=50`,
  `/api/deals?pipeline_id=${ids.pipeline}&limit=100&sort=name&dir=desc`,
  `/api/deals?pipeline_id=all&limit=100&q=Сделка`,
  `/api/deals?pipeline_id=${ids.pipeline}&limit=100&preset=overdue`,
  `/api/deals/facets?pipeline_id=${ids.pipeline}`,
  `/api/stages?pipeline_id=${ids.pipeline}`,
  '/api/tasks?state=open&limit=100',
  '/api/tasks?state=overdue&limit=100',
  '/api/tasks?state=done&limit=100',
  '/api/contacts?limit=100&q=Анна',
  '/api/companies?limit=100&q=Кедр',
  '/api/entity-list?kind=all&limit=100',
  '/api/merges?kind=contact',
  `/api/inbox?pipeline_id=${ids.pipeline}&state=pending`,
  '/api/chats?q=Архипов',
  '/api/chats?tab=mine',
  '/api/settings/auto-replies?limit=20&offset=20',
  '/api/chats?tab=waiting',
  '/api/chats?channel=whatsapp&tab=waiting',
  `/api/deals/${ids.deal}/related`,
  `/api/deals/${ids.deal}/activity`,
  `/api/contacts/${ids.contact}/activity`,
  `/api/companies/${ids.company}/activity`,
  `/api/access-history?type=user&id=${ids.user}`,
];

const walk = dir =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : name.endsWith('.js') ? [path] : [];
  });

export const serverRoutes = () =>
  [
    ...new Set(
      walk(join(root, 'server')).flatMap(file =>
        [...readFileSync(file, 'utf8').matchAll(/app\.get\(\s*'([^']+)'/g)].map(m => m[1]),
      ),
    ),
  ].sort();

// адреса обхода для сотрудника; missing — маршруты с параметром без подстановки
export function tourPaths(ids) {
  const paths = [],
    missing = [];
  for (const route of serverRoutes()) {
    if (SKIP.some(([p]) => p === route)) continue;
    if (!route.includes(':')) {
      paths.push(route);
      continue;
    }
    const key = Object.keys(PARAMS).find(p => route === p || route.startsWith(p + '/') || route.startsWith(p + '.'));
    if (!key) missing.push(route);
    else {
      const value = PARAMS[key](ids);
      if (value != null) paths.push(route.replace(/:[a-z]+/, value));
    }
  }
  return { paths: [...paths, ...EXTRA(ids)], missing };
}

// номера для подстановки: самая большая воронка, своя сделка, свой контакт, своя компания и своя задача сотрудника
export function tourIds(db, userId) {
  const one = sql => db.prepare(sql).pluck().get();
  return {
    user: userId,
    pipeline: one(
      'SELECT s.pipeline_id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.deleted_at IS NULL GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1',
    ),
    deal: one(`SELECT id FROM deals WHERE deleted_at IS NULL AND owner_id=${Number(userId)} LIMIT 1`),
    contact: one(`SELECT id FROM contacts WHERE deleted_at IS NULL AND owner_id=${Number(userId)} LIMIT 1`),
    company: one(`SELECT id FROM companies WHERE deleted_at IS NULL AND owner_id=${Number(userId)} LIMIT 1`),
    task: one(`SELECT id FROM tasks WHERE deleted_at IS NULL AND owner_id=${Number(userId)} LIMIT 1`),
    chat: one('SELECT id FROM chat_rooms ORDER BY id DESC LIMIT 1'),
    lead: one('SELECT id FROM inbox_leads ORDER BY id DESC LIMIT 1'),
  };
}

export async function login(base, email, password = process.env.LOAD_PASSWORD || 'load-test-only') {
  const r = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!r.ok) throw new Error(`${email}: вход не удался (${r.status})`);
  return { cookie: r.headers.get('set-cookie').split(';')[0], user: await r.json() };
}
