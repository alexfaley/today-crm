// Сторож записи гостя: гость ничего не меняет в данных CRM.
// 1. Каждый маршрут записи с объявленным правом (need / needAny, метод не GET) отвечает гостю 403 «Нет прав на это
//    действие» до обработчика: у гостевой роли нет прав на запись (каталог, catalog.js: guest), даже со всеми
//    разрешёнными гостю правами. Номера в адресах — записи его воронки (видимые), чтобы ответ не был 404.
// 2. Запись через signedIn — только личное (GUEST_SIGNED_WRITES): язык, тема, скин, пароль, выход, присутствие, свои
//    отчёты, настройки отчётов «для себя», избранные воронки. Остальные signedIn-маршруты с записью (GUEST_SIGNED_DENIED)
//    отвечают гостю 403. Новый signedIn-маршрут с записью без решения (ни в одном списке) роняет тест: решение
//    принимают осознанно — личное ли это.
// В обоих проходах строки таблиц (activity, entity_activity, история правок и этапов и все прочие) до и после равны.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';
import { randomBytes } from 'node:crypto';
import { ALL_RIGHTS, guestAllowed } from '../server/access/catalog.js';

process.env.TODAY_CRM_GUESTS = '1';
const t = await startServer('access-guest-writes');
const { db, call, owner, newRole } = t;
const { app } = await import('../server/index.js');
const { declaredRoutes } = await import('../server/access/route-access.js');

const DENIED = { error: 'Нет прав на это действие' };
// пустой сохранённый фильтр сделок (форма validDealFilter)
const EMPTY_FILTER = {
  preset: '',
  name: '',
  owner: '',
  source: '',
  tag: '',
  stageIds: [],
  priceFrom: '',
  priceTo: '',
  createdFrom: '',
  createdTo: '',
};

// Личная запись гостя (объявление personal) — каждая хранит только настройки самого вошедшего.
// Сохранённые фильтры, колонки списков и шаг пинга — личные
const GUEST_SIGNED_WRITES = [
  'PUT /api/me/lang',
  'PUT /api/me/theme',
  'PUT /api/me/skin',
  'POST /api/me/password',
  'POST /api/logout',
  'POST /api/me/presence',
  'POST /api/me/reports',
  'PATCH /api/me/reports/:id',
  'DELETE /api/me/reports/:id',
  'PUT /api/me/report-prefs',
  'PUT /api/pipeline-favorites',
  'PUT /api/pipeline-favorites/:id',
  'DELETE /api/pipeline-favorites/:id',
  'POST /api/me/deal-filters',
  'PATCH /api/me/deal-filters/:id',
  'DELETE /api/me/deal-filters/:id',
  'PUT /api/me/deal-columns',
  'PUT /api/me/entity-columns',
  'PUT /api/me/ping-days',
];
// signedIn-маршруты с записью, закрытые гостю (всё, что не в списке выше): отметки напоминаний сотрудникам
// и «Отменить» (гостю отменять нечего)
const GUEST_SIGNED_DENIED = [
  'POST /api/me/donate-reminder/seen',
  'POST /api/me/share-reminder/seen',
  'POST /api/undo/:token',
  'DELETE /api/me/keys/:id', // у гостя ключей нет (api.* ему не даёт каталог)
  'PUT /api/me/custom-skin', // свой скин — файлы на сервере; гостю только наши скины
  'DELETE /api/me/custom-skin',
  // «прочитано» в окне чата гасит новые у всех сотрудников: общий счётчик, гостю окна нет
  'POST /api/deals/:id/conversations/:thread/seen',
];

// таблицы, которые обработчик мог бы изменить; сессии и указатель поиска шумят сами по себе
function countRows() {
  const names = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_%' AND name NOT LIKE '%_fts%' AND name!='sessions'",
    )
    .pluck()
    .all();
  const counts = {};
  for (const name of names) counts[name] = db.prepare(`SELECT COUNT(*) FROM "${name}"`).pluck().get();
  return counts;
}

// данные воронки гостя: сделка администратора с контактом, компанией, задачей, примечанием и тегом
const pipe = await t.newPipeline('Воронка гостя');
const company = (await call(owner, 'POST', '/companies', { name: 'ООО Гостевая' })).body;
const contact = (await call(owner, 'POST', '/contacts', { name: 'Клиент Гостевой', company_id: company.id })).body;
const deal = (
  await call(owner, 'POST', '/deals', {
    name: 'Сделка гостя',
    stage_id: pipe.active,
    contact_id: contact.id,
    company_id: company.id,
    tags: 'гостевой-тег',
  })
).body;
const task = (
  await call(owner, 'POST', '/tasks', { title: 'Задача', deal_id: deal.id, due_at: new Date().toISOString() })
).body;
assert.ok(company.id && contact.id && deal.id && task.id, 'фикстура записана');
await call(owner, 'POST', `/deals/${deal.id}/notes`, { body: 'Примечание' });

// гость по настоящей ссылке, роль со всеми разрешёнными гостю правами — самый широкий гость
const guestRole = await newRole({ name: 'Гость со всем', kind: 'guest', rights: ALL_RIGHTS.filter(guestAllowed) });
const sent = await call(owner, 'POST', '/invites', {
  role_id: guestRole.id,
  pipeline_ids: [pipe.id],
  access: { days: 14 },
});
assert.equal(sent.status, 201, JSON.stringify(sent.body));
const accepted = await call('', 'POST', `/invite/${sent.body.token}`, {
  name: 'Гость',
  email: 'guest@example.test',
  password: 'guest-password',
});
assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
const guest = accepted.cookie;
assert.equal((await call(guest, 'GET', `/deals/${deal.id}`)).status, 200, 'сделка его воронки гостю видна');

// номер в адресе: видимая гостю запись по разделу маршрута, иначе 1
const idFor = path => {
  if (path.startsWith('/api/deals/')) return deal.id;
  if (path.startsWith('/api/contacts/')) return contact.id;
  if (path.startsWith('/api/companies/')) return company.id;
  if (path.startsWith('/api/tasks/')) return task.id;
  if (path.startsWith('/api/pipelines/') || path.startsWith('/api/pipeline-favorites/')) return pipe.id;
  return 1;
};
const fill = path =>
  path
    .replace(/\{\*[^}]*\}/g, '1')
    .replace(/:([A-Za-z_]\w*)/g, (_m, name) => String(name === 'token' ? 'a'.repeat(32) : idFor(path)))
    .replace(/^\/api/, '');
const writes = declaredRoutes(app).filter(r => r.method !== 'GET' && r.method !== 'HEAD');
const key = r => `${r.method} ${r.path}`;

test('гость: все маршруты записи с правом — 403, обработчик не вызван', async () => {
  const withRight = writes.filter(r => r.access.type === 'need' || r.access.type === 'any');
  assert.ok(withRight.length >= 80, `маршрутов записи с правом: ${withRight.length}`);
  const before = countRows();
  for (const name of ['activity', 'entity_activity', 'deal_field_history', 'deal_stage_history', 'tag_colors'])
    assert.ok(name in before, 'таблица в подсчёте: ' + name);
  const bad = [];
  for (const route of withRight) {
    const r = await call(guest, route.method === 'ALL' ? 'POST' : route.method, fill(route.path), {});
    if (r.status !== 403 || JSON.stringify(r.body) !== JSON.stringify(DENIED))
      bad.push(`${key(route)}: ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  }
  // настоящие тела запросов, а не пустые
  for (const [method, path, body] of [
    ['PUT', '/tag-colors', { tag: 'гостевой-тег', color: '#123456' }],
    ['POST', '/pipeline-groups', { name: 'Группа гостя' }],
    ['PATCH', `/deals/${deal.id}`, { name: 'Гость переименовал' }],
    ['POST', `/deals/${deal.id}/notes`, { body: 'Примечание гостя' }],
    ['POST', '/tasks', { title: 'Задача гостя', deal_id: deal.id, due_at: new Date().toISOString() }],
    ['PATCH', `/tasks/${task.id}`, { completed: true }],
    ['PATCH', `/contacts/${contact.id}`, { name: 'Гость правил' }],
    ['POST', '/deals', { name: 'Сделка гостя 2', stage_id: pipe.active }],
    ['POST', '/deals/bulk', { ids: [deal.id], action: 'stage', stage_id: pipe.won }],
  ]) {
    const r = await call(guest, method, path, body);
    if (r.status !== 403 || JSON.stringify(r.body) !== JSON.stringify(DENIED))
      bad.push(`${method} ${path} (с телом): ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  }
  assert.deepEqual(bad, [], 'маршруты записи, не отказавшие гостю');
  assert.deepEqual(countRows(), before, 'строки в таблицах не изменились');
  const row = db.prepare('SELECT name,stage_id FROM deals WHERE id=?').get(deal.id);
  assert.deepEqual(row, { name: 'Сделка гостя', stage_id: pipe.active }, 'сделка прежняя');
  assert.equal(db.prepare("SELECT COUNT(*) FROM tag_colors WHERE tag_key='гостевой-тег'").pluck().get(), 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM pipeline_groups WHERE name='Группа гостя'").pluck().get(), 0);
});

test('гость: запись в невидимую сделку — 404, как в несуществующую', async () => {
  // сделка чужой воронки: слой видимости /api/deals/:id отвечает раньше права маршрута (404 до 403)
  const other = await t.newPipeline('Чужая воронка');
  const hidden = t.newDeal(
    'Невидимая гостю',
    other.active,
    db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').pluck().get(),
  );
  const before = countRows();
  const bad = [];
  for (const [method, suffix, body] of [
    ['PATCH', '', { name: 'Гость переименовал' }],
    ['DELETE', '', { reason: 'Гость' }],
    ['POST', '/notes', { body: 'Примечание гостя' }],
    ['POST', '/duplicate', {}],
    ['POST', '/communications', { kind: 'email', direction: 'incoming', subject: 'x', body: 'x' }],
  ]) {
    const seen = await call(guest, method, `/deals/${hidden}${suffix}`, body);
    const ghost = await call(guest, method, `/deals/999999${suffix}`, body);
    if (seen.status !== 404 || JSON.stringify(seen.body) !== JSON.stringify(ghost.body) || ghost.status !== 404)
      bad.push(
        `${method} /deals/:id${suffix}: ${seen.status} ${JSON.stringify(seen.body)} / ${ghost.status} ${JSON.stringify(ghost.body)}`,
      );
    // контроль: в видимую сделку та же запись — 403 по праву маршрута
    const own = await call(guest, method, `/deals/${deal.id}${suffix}`, body);
    if (own.status !== 403 || JSON.stringify(own.body) !== JSON.stringify(DENIED))
      bad.push(`${method} /deals/:id${suffix} (видимая): ${own.status} ${JSON.stringify(own.body)}`);
  }
  assert.deepEqual(bad, [], 'запись гостя в невидимую сделку отвечает не как в несуществующую');
  assert.deepEqual(countRows(), before, 'строки в таблицах не изменились');
});

test('гость: запись через signedIn — только личное', async () => {
  const signed = writes.filter(r => r.access.type === 'signed');
  // каждый signedIn-маршрут с записью решён: личное или закрыто гостю
  const undecided = signed.map(key).filter(k => !GUEST_SIGNED_WRITES.includes(k) && !GUEST_SIGNED_DENIED.includes(k));
  assert.deepEqual(
    undecided,
    [],
    'signedIn-маршруты с записью без решения для гостя (Р13): добавьте в один из списков',
  );
  const missing = [...GUEST_SIGNED_WRITES, ...GUEST_SIGNED_DENIED].filter(k => !signed.map(key).includes(k));
  assert.deepEqual(missing, [], 'маршруты из списков больше не signedIn с записью: поправьте списки');
  // личное в объявлении маршрута (personal) — ровно список выше: объявление и решение не расходятся
  assert.deepEqual(
    signed
      .filter(r => r.access.personal === true)
      .map(key)
      .sort(),
    [...GUEST_SIGNED_WRITES].sort(),
    'маршруты, объявленные personal, и список личной записи гостя',
  );

  // закрытые гостю — 403 до обработчика, строки не меняются
  const before = countRows();
  const bad = [];
  for (const route of signed.filter(r => GUEST_SIGNED_DENIED.includes(key(r)))) {
    const r = await call(guest, route.method, fill(route.path), {});
    if (r.status !== 403 || JSON.stringify(r.body) !== JSON.stringify(DENIED))
      bad.push(`${key(route)}: ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  }
  // с настоящими телами: настоящая отметка действия и отметки напоминаний (обработчик принял бы их)
  const undoToken = randomBytes(16).toString('hex');
  for (const [method, path, body] of [
    ['POST', `/undo/${undoToken}`, {}],
    ['POST', '/me/donate-reminder/seen', {}],
    ['POST', '/me/share-reminder/seen', {}],
  ]) {
    const r = await call(guest, method, path, body);
    if (r.status !== 403 || JSON.stringify(r.body) !== JSON.stringify(DENIED))
      bad.push(`${method} ${path} (с телом): ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  }
  assert.deepEqual(bad, [], 'signedIn-маршруты с записью, не отказавшие гостю');
  assert.deepEqual(countRows(), before, 'строки в таблицах не изменились');

  // контроль: личное гостю доступно — настоящими телами, ответ от обработчика (не 403)
  const own = [
    ['PUT', '/me/lang', { lang: '' }, 200],
    ['PUT', '/me/theme', { theme: 'light' }, 200],
    ['PUT', '/me/skin', { skin: '' }, 200],
    ['POST', '/me/presence', {}, 204],
    ['PUT', '/me/report-prefs', { state: { tab: 'ceo' } }, 200],
    ['PUT', `/pipeline-favorites/${pipe.id}`, {}, 200],
    ['PUT', '/pipeline-favorites', { ids: [pipe.id] }, 200],
    ['DELETE', `/pipeline-favorites/${pipe.id}`, {}, 200],
    ['POST', '/me/reports', { name: 'Мой отчёт', tab: 'ceo', filters: {} }, 201],
    ['POST', '/me/deal-filters', { name: 'Фильтр гостя', filter: EMPTY_FILTER }, 200],
    ['PUT', '/me/deal-columns', { columns: ['name'] }, 200],
    ['PUT', '/me/entity-columns', { kind: 'contact', columns: ['name'] }, 200],
    ['PUT', '/me/ping-days', { days: 5 }, 200],
  ];
  for (const [method, path, body, status] of own) {
    const r = await call(guest, method, path, body);
    assert.equal(r.status, status, `${method} ${path}: ${JSON.stringify(r.body)}`);
  }
  const report = db.prepare("SELECT id FROM saved_reports WHERE name='Мой отчёт'").pluck().get();
  assert.equal((await call(guest, 'PATCH', `/me/reports/${report}`, { name: 'Мой отчёт 2' })).status, 200);
  assert.equal((await call(guest, 'DELETE', `/me/reports/${report}`)).status, 200);
  const filter = db.prepare("SELECT id FROM deal_saved_filters WHERE name='Фильтр гостя'").pluck().get();
  assert.equal((await call(guest, 'PATCH', `/me/deal-filters/${filter}`, { name: 'Фильтр гостя 2' })).status, 200);
  assert.equal((await call(guest, 'DELETE', `/me/deal-filters/${filter}`)).status, 200);
  assert.equal(db.prepare('SELECT ping_days FROM users WHERE id=?').pluck().get(accepted.body.id), 5);
  const password = await call(guest, 'POST', '/me/password', { current: 'guest-password', next: 'guest-password-2' });
  assert.equal(password.status, 200, JSON.stringify(password.body));
  // выход — последним: гасит сессию
  assert.equal((await call(guest, 'POST', '/logout')).status, 200);
  assert.equal((await call(guest, 'GET', '/me')).status, 401);
});
