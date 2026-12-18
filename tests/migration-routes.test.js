// Переезд из ОМА: маршруты /api/migration и права. Только владелец CRM и только из браузера; токен ОМА не
// попадает ни в один ответ и ни в одну строку журнала; отмена не ждёт ворота записи; короткий ответ GET для опроса.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './access-helpers.mjs';
import { FAKE_BASE, FAKE_TOKEN, fakeAmoFetch, fakeLookup } from './fixtures/amo/fake-amo.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'amo');
// исполнитель сервера смотрит настоящий диск: без запаса, а размеры файлов поддельной ОМА — байты, так что тест
// не зависит от свободного места на машине
process.env.MIGRATION_DISK_RESERVE_MB = '0';
const t = await startServer('migration-routes');
const { db, owner, login, newRole, newUser } = t;
const { migrationRunner } = await import('../server/index.js');
const { countCacheJob, setAmoClientFactory } = await import('../server/routes/migration.js');
const { createAmoClient } = await import('../server/migration/amo-client.js');
const { createJob, getJob, jobDir, jobToken, setStatus, updateJob } = await import('../server/migration/jobs.js');
const { isWriting } = await import('../server/write-state.js');
const { acquireWriter } = await import('../server/writer-lock.js');
const { openPipeline } = await import('../server/migration/load-deals.js');

const DATA_DIR = path.dirname(process.env.DATABASE_PATH);
const WRONG_TOKEN = 'wrong-token-never-shown';
const MIGRATE_DENIED = 'Переезд доступен только владельцу CRM из браузера';
const ownerId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();

// поддельная ОМА: сбои, отказ токена, задержка и «молчит совсем» включаются по ходу теста
const amo = { calls: 0, authFail: null, down: null, explode: false, hang: false, delayMs: 0 };
const counter = {};
const realFetch = fakeAmoFetch(FIX, { counter, authFail: p => amo.authFail?.(p) === true });
const fakeFetch = async (url, init) => {
  // молчит: ответа нет, пока запрос не оборвут
  if (amo.hang)
    return new Promise((_resolve, reject) => {
      if (init?.signal?.aborted) return reject(init.signal.reason);
      init?.signal?.addEventListener('abort', () => reject(init.signal.reason));
    });
  if (amo.delayMs) await new Promise(resolve => setTimeout(resolve, amo.delayMs));
  return amo.down?.(new URL(String(url)).pathname) ? new Response('down', { status: 500 }) : realFetch(url, init);
};
// обходы сделок воронки для счёта (без with=contacts — так ходит только выгрузка)
const countWalks = pipelineId =>
  counter.requests.filter(
    r =>
      r.includes('/api/v4/leads?') &&
      !r.includes('with=contacts') &&
      new RegExp(`filter%5Bpipeline_id%5D=${pipelineId}(&|$)`).test(r) &&
      !/[?&]page=([2-9]|\d\d)/.test(r),
  ).length;
setAmoClientFactory(o => {
  amo.calls += 1;
  if (amo.explode) throw new Error(`взрыв ${o.token}`);
  return createAmoClient({
    ...o,
    fetchImpl: (url, init) => fakeFetch(url, { ...init, signal: o.signal ?? init?.signal }),
    lookup: fakeLookup,
    sleep: async () => {},
  });
});
after(async () => {
  migrationRunner.stop();
  await migrationRunner.idle();
});

// все ответы теста: токен не должен встретиться ни в одном
const bodies = [];
const call = async (cookie, method, p, body, headers) => {
  const r = await t.call(cookie, method, '/migration' + p, body, headers);
  bodies.push(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
  return r;
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await wait(10);
  }
}
const statusOf = id => getJob(db, id)?.status;
const journal = () =>
  db.prepare("SELECT event FROM access_activity WHERE event LIKE '%переезд из ОМА%' ORDER BY id").pluck().all();
const migrationRows = () => db.prepare('SELECT COUNT(*) FROM migration_jobs').pluck().get();
// убрать живые задания между тестами
async function clearJobs() {
  await migrationRunner.idle();
  db.prepare(
    "UPDATE migration_jobs SET status='cancelled', token=NULL WHERE status NOT IN ('done','failed','cancelled')",
  ).run();
}

const SETTINGS = {
  pipelines: [
    { id: 2, archive: true },
    { id: 1, archive: false, targetName: 'Продажи из ОМА' },
  ],
  loose: false,
  files: 'open',
  users: { 1: { mode: 'me' }, 2: { mode: 'user', userId: ownerId }, 3: { mode: 'me' } },
};
async function connected() {
  await clearJobs();
  const r = await call(owner, 'POST', '/connect', { url: FAKE_BASE, token: FAKE_TOKEN });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}
async function planned(settings = SETTINGS) {
  const id = await connected();
  assert.equal((await call(owner, 'PUT', '/settings', settings)).status, 200);
  const r = await call(owner, 'POST', '/plan');
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await until(() => statusOf(id) !== 'exporting', 'конец выгрузки');
  return id;
}

const ROUTES = [
  ['GET', ''],
  ['GET', '/report'],
  ['GET', '/plan'],
  ['GET', '/pipelines/1/count'],
  ['POST', '/connect', { url: FAKE_BASE, token: FAKE_TOKEN }],
  ['PUT', '/settings', { pipelines: [{ id: 1 }] }],
  ['POST', '/plan'],
  ['POST', '/start'],
  ['POST', '/token', { token: FAKE_TOKEN }],
  ['POST', '/cancel'],
  ['POST', '/retry'],
  ['POST', '/seen'],
  ['POST', '/csv'],
];

test('администратор с settings.maintenance, но не владелец — 403 на каждом маршруте; владелец по личному ключу — 403', async () => {
  const role = await newRole({ rights: ['settings.maintenance', 'api.personal'], deal_scope: 'all' });
  const admin = await newUser(role.id);
  const adminCookie = await login(admin.email);
  const key = await t.call(owner, 'POST', '/me/keys', { kind: 'personal', name: 'Скрипт' });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  const bearer = { Authorization: `Bearer ${key.body.token}` };
  const mcpKey = await t.call(owner, 'POST', '/me/keys', { kind: 'mcp', name: 'Агент' });
  assert.equal(mcpKey.status, 201, JSON.stringify(mcpKey.body));
  const mcpBearer = { Authorization: `Bearer ${mcpKey.body.token}` };
  // гость: заведён сотрудником, затем гостевая роль в базе (как в tests/access-stage4.test.js)
  const guest = await newUser(role.id);
  db.prepare("UPDATE users SET role_id=(SELECT id FROM roles WHERE kind='guest' LIMIT 1) WHERE id=?").run(guest.id);
  const guestCookie = await login(guest.email);
  // второй владелец, отключённый после входа
  const ownerRole = db.prepare("SELECT id FROM roles WHERE kind='owner' LIMIT 1").pluck().get();
  const exOwner = await newUser(ownerRole);
  const exOwnerCookie = await login(exOwner.email);
  t.disable(exOwner.id);
  const before = amo.calls;
  for (const [method, p, body] of ROUTES) {
    const r = await call(adminCookie, method, p, body);
    assert.equal(r.status, 403, `${method} ${p}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error, MIGRATE_DENIED, `${method} ${p}`);
    const k = await call('', method, p, body, bearer);
    assert.equal(k.status, 403, `ключ ${method} ${p}: ${JSON.stringify(k.body)}`);
    const m = await call('', method, p, body, mcpBearer);
    assert.ok([401, 403].includes(m.status), `ключ MCP ${method} ${p}: ${m.status}`);
    const g = await call(guestCookie, method, p, body);
    assert.equal(g.status, 403, `гость ${method} ${p}: ${JSON.stringify(g.body)}`);
    const d = await call(exOwnerCookie, method, p, body);
    assert.equal(d.status, 401, `отключённый владелец ${method} ${p}: ${JSON.stringify(d.body)}`);
  }
  assert.equal(amo.calls, before, 'к ОМА не ходили');
  assert.equal(migrationRows(), 0);
});

test('connect: чужой адрес — 400 без запроса наружу; отказ токена — 401; сбой ОМА — 502; прочее — 500 без подробностей', async () => {
  const before = amo.calls;
  for (const url of ['https://evil.ru', 'http://agency.amocrm.ru', 'https://agency.amocrm.ru.evil.ru', '', 42]) {
    const r = await call(owner, 'POST', '/connect', { url, token: FAKE_TOKEN });
    assert.equal(r.status, 400, `${url}: ${JSON.stringify(r.body)}`);
  }
  for (const token of ['', '   ', 'a\nb', 42, 'x'.repeat(5000)]) {
    const r = await call(owner, 'POST', '/connect', { url: FAKE_BASE, token });
    assert.equal(r.status, 400, JSON.stringify(token));
  }
  assert.equal(amo.calls, before, 'поддельная фабрика клиента не вызывалась');

  const denied = await call(owner, 'POST', '/connect', { url: FAKE_BASE, token: WRONG_TOKEN });
  assert.equal(denied.status, 401);
  assert.equal(denied.body.error, 'ОМА не принимает токен');

  amo.down = p => p === '/api/v4/account';
  const down = await call(owner, 'POST', '/connect', { url: FAKE_BASE, token: FAKE_TOKEN });
  amo.down = null;
  assert.equal(down.status, 502, JSON.stringify(down.body));
  assert.ok(down.body.error.length < 200);

  amo.explode = true;
  const boom = await call(owner, 'POST', '/connect', { url: FAKE_BASE, token: FAKE_TOKEN });
  amo.explode = false;
  assert.equal(boom.status, 500);
  assert.equal(boom.body.error, 'Ошибка сервера');
  assert.equal(migrationRows(), 0, 'задание не заведено');
});

test('connect → обзор, второе подключение — 409; число сделок воронки; настройки проверяются', async () => {
  const id = await connected();
  const job = getJob(db, id);
  assert.equal(job.status, 'connected');
  assert.equal(job.account_url, FAKE_BASE);
  assert.equal(jobToken(db, id), FAKE_TOKEN);
  const shown = (await call(owner, 'GET', '')).body;
  assert.equal(shown.id, id);
  assert.equal(shown.status, 'connected');
  assert.equal(shown.accountName, 'Тестовое агентство');
  assert.deepEqual(
    shown.overview.pipelines.map(p => p.id),
    [1, 2],
  );
  assert.equal(shown.overview.users.length, 3);

  const again = await call(owner, 'POST', '/connect', { url: FAKE_BASE, token: FAKE_TOKEN });
  assert.equal(again.status, 409);

  const count = await call(owner, 'GET', '/pipelines/1/count');
  assert.equal(count.status, 200, JSON.stringify(count.body));
  assert.equal(count.body.count, 4);
  assert.equal((await call(owner, 'GET', '/pipelines/99/count')).status, 404);

  const bad = [
    { ...SETTINGS, pipelines: [{ id: 99 }] },
    { ...SETTINGS, pipelines: [{ id: 1 }, { id: 1 }] },
    { ...SETTINGS, pipelines: [{ id: 1, targetName: '' }] },
    { ...SETTINGS, pipelines: [{ id: 1, targetName: '   ' }] },
    { ...SETTINGS, pipelines: [{ id: 1, targetName: 'я'.repeat(101) }] },
    { ...SETTINGS, pipelines: [] },
    { ...SETTINGS, pipelines: 'все' },
    { ...SETTINGS, files: 'некоторые' },
    { ...SETTINGS, users: { 1: { mode: 'user', userId: 999999 } } },
    { ...SETTINGS, users: { 1: { mode: 'create', roleId: 999999 } } },
    { ...SETTINGS, users: { 1: { mode: 'кто-то' } } },
    { ...SETTINGS, users: { 77: { mode: 'me' } } },
    { ...SETTINGS, pipelines: [{ id: 1, targetName: 'Про\nдажи' }] },
    { ...SETTINGS, pipelines: [{ id: 1, targetName: 'Про\u0007дажи' }] },
    {
      ...SETTINGS,
      pipelines: [
        { id: 1, targetName: 'Одна' },
        { id: 2, targetName: ' одна ' },
      ],
    },
    {
      ...SETTINGS,
      users: { 3: { mode: 'create', roleId: db.prepare("SELECT id FROM roles WHERE kind='owner'").pluck().get() } },
    },
  ];
  for (const body of bad) {
    const r = await call(owner, 'PUT', '/settings', body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  const ok = await call(owner, 'PUT', '/settings', {
    ...SETTINGS,
    pipelines: [...SETTINGS.pipelines],
    users: { ...SETTINGS.users, 3: { mode: 'create' } },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const saved = JSON.parse(getJob(db, id).settings_json);
  // порядок массива — порядок переноса; названия — из обзора ОМА
  assert.deepEqual(
    saved.pipelines.map(p => [p.id, p.name, p.archive, p.targetName]),
    [
      [2, 'Партнёры', true, undefined],
      [1, 'Продажи', false, 'Продажи из ОМА'],
    ],
  );
  assert.deepEqual(saved.users['3'], { mode: 'create' });
  assert.equal((await call(owner, 'POST', '/start')).status, 409, 'перенос из connected не начинается');
  assert.equal((await call(owner, 'POST', '/retry')).status, 409, 'повтор — только из failed_export');
  assert.equal((await call(owner, 'POST', '/token', { token: FAKE_TOKEN })).status, 409, 'токен — только из паузы');
});

test('план → короткий ответ с числами плана; нехватка места — 409; перенос → отчёт; журнал без токена', async () => {
  const id = await planned();
  assert.equal(statusOf(id), 'planned', getJob(db, id).error);
  const shown = (await call(owner, 'GET', '')).body;
  assert.equal(shown.status, 'planned');
  assert.equal(shown.progress_json, undefined);
  assert.equal(shown.report_json, undefined);
  assert.equal(typeof shown.plan.counts.deals, 'number');
  assert.equal(typeof shown.plan.mergeCount, 'number');
  assert.equal(shown.plan.merges, undefined);
  assert.ok(Array.isArray(shown.plan.nameConflicts));
  assert.ok(Array.isArray(shown.plan.unmappedUsers));
  assert.equal(typeof shown.plan.diskNeeded, 'number');
  assert.equal(typeof shown.plan.diskFree, 'number');
  assert.deepEqual(
    shown.pipelines.map(p => [p.id, p.state]),
    [
      [2, 'exported'],
      [1, 'exported'],
    ],
  );
  const full = await call(owner, 'GET', '/plan');
  assert.equal(full.status, 200);
  assert.ok(Array.isArray(full.body.merges));
  assert.equal(full.body.merges.length, shown.plan.mergeCount);

  // нехватка места
  const progress = JSON.parse(getJob(db, id).progress_json);
  const realNeed = progress.plan.diskNeeded;
  progress.plan.diskNeeded = 1e15;
  updateJob(db, id, { progress_json: progress });
  const short = await call(owner, 'POST', '/start');
  assert.equal(short.status, 409);
  assert.match(short.body.error, /^Не хватает места на диске: нужно .+, свободно .+$/);
  assert.equal(statusOf(id), 'planned');
  progress.plan.diskNeeded = realNeed;
  updateJob(db, id, { progress_json: progress });

  const started = await call(owner, 'POST', '/start');
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.status, 'loading');
  await migrationRunner.idle();
  assert.equal(statusOf(id), 'done', getJob(db, id).error);
  assert.equal(jobToken(db, id), null);

  const done = (await call(owner, 'GET', '')).body;
  assert.equal(done.id, id, 'законченное задание видно, пока нет живого');
  assert.equal(done.status, 'done');
  assert.equal(done.hasReport, true);
  const report = await call(owner, 'GET', '/report');
  assert.equal(report.status, 200);
  assert.equal(report.body.id, id);
  assert.equal(typeof report.body.report.totals.deals, 'number');

  assert.equal((await call(owner, 'POST', '/seen')).status, 200);
  assert.ok(getJob(db, id).seen_at);

  const lines = journal();
  const has = re => lines.some(l => re.test(l));
  assert.ok(has(/agency\.amocrm\.ru.+подключён аккаунт «Тестовое агентство»/), lines.join('\n'));
  assert.ok(has(/план.+Партнёры.+Продажи/i), lines.join('\n'));
  assert.ok(has(/agency\.amocrm\.ru.+запуск переноса.+Партнёры.+сделок \d+/), lines.join('\n'));
  assert.ok(has(/перенос закончен.+сделок \d+/), lines.join('\n'));
  assert.ok(has(/план готов.+сделок \d+/), lines.join('\n'));
  for (const l of lines) assert.equal(l.includes(FAKE_TOKEN), false, l);
});

test('отмена посреди транзакции воронки отвечает сразу, мимо ворот записи; готовая воронка остаётся', async () => {
  const id = await planned();
  assert.equal(statusOf(id), 'planned');
  const run = migrationRunner.startLoad(id, { test: { sleepMs: 1500 } });
  await until(() => isWriting(), 'поток держит базу');
  // обычная запись ждёт ворота
  let seenAnswered = false;
  const seen = call(owner, 'POST', '/seen').then(r => {
    seenAnswered = true;
    return r;
  });
  // отмена с чужого сайта не проходит и мимо ворот: проверка Origin стоит раньше
  const foreign = await call(owner, 'POST', '/cancel', undefined, { Origin: 'https://evil.example' });
  assert.equal(foreign.status, 403, JSON.stringify(foreign.body));
  assert.equal(foreign.body.error, 'Запрос с другого сайта отклонён');
  assert.equal(statusOf(id), 'loading');
  const started = Date.now();
  const r = await call(owner, 'POST', '/cancel');
  const took = Date.now() - started;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(took < 1000, `отмена ответила за ${took} мс`);
  assert.equal(isWriting(), true, 'транзакция ещё идёт');
  assert.equal(seenAnswered, false, 'запись мимо отмены ждёт ворота');
  assert.equal(await run, 'cancelled');
  assert.equal((await seen).status, 200);
  const report = JSON.parse(getJob(db, id).report_json);
  assert.equal(report.cancelled, true);
  assert.equal(report.pipelines[0].state, 'done', 'воронка, чья транзакция шла, дописана');
  // строка отмены ждала конца транзакции и легла раньше строки итога
  await until(() => journal().some(l => /отменён/.test(l)), 'строка итога');
  const lines = journal();
  const cancelAt = lines.findLastIndex(l => /agency\.amocrm\.ru.+: отмена \(статус «loading»\)/.test(l));
  const resultAt = lines.findLastIndex(l => /переезд отменён/.test(l));
  assert.ok(cancelAt >= 0 && cancelAt < resultAt, lines.join('\n'));
});

test('failed_export: виден в GET, перенос не начинается, повтор продолжает; отмена стирает папку', async () => {
  amo.down = p => p === '/api/v4/events';
  const id = await planned();
  assert.equal(statusOf(id), 'failed_export');
  const shown = (await call(owner, 'GET', '')).body;
  assert.equal(shown.id, id);
  assert.equal(shown.status, 'failed_export');
  assert.ok(shown.error && shown.error.length <= 300);
  assert.equal((await call(owner, 'POST', '/start')).status, 409);
  assert.equal((await call(owner, 'POST', '/plan')).status, 409);
  assert.equal(
    (await call(owner, 'POST', '/connect', { url: FAKE_BASE, token: FAKE_TOKEN })).status,
    409,
    'новое подключение не затирает остановленную выгрузку',
  );
  amo.down = null;
  const retry = await call(owner, 'POST', '/retry');
  assert.equal(retry.status, 202, JSON.stringify(retry.body));
  await migrationRunner.idle();
  assert.equal(statusOf(id), 'planned');
  assert.ok(journal().some(l => /повтор выгрузки/.test(l)));

  amo.down = p => p === '/api/v4/events';
  const id2 = await planned({ ...SETTINGS, files: 'all' });
  amo.down = null;
  assert.equal(statusOf(id2), 'failed_export');
  assert.ok(fs.existsSync(jobDir(DATA_DIR, id2)));
  const cancel = await call(owner, 'POST', '/cancel');
  assert.equal(cancel.status, 200);
  assert.equal(statusOf(id2), 'cancelled');
  assert.equal(jobToken(db, id2), null);
  assert.equal(fs.existsSync(jobDir(DATA_DIR, id2)), false);
  assert.equal((await call(owner, 'POST', '/cancel')).status, 409, 'отменять нечего');
});

test('paused_auth: новый токен проверяется в ОМА и продолжает выгрузку', async () => {
  amo.authFail = p => p === '/api/v4/events';
  const id = await planned();
  assert.equal(statusOf(id), 'paused_auth');
  amo.authFail = null;
  for (const token of ['', 'a\nb', 42]) assert.equal((await call(owner, 'POST', '/token', { token })).status, 400);
  const wrong = await call(owner, 'POST', '/token', { token: WRONG_TOKEN });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error, 'ОМА не принимает токен');
  assert.equal(statusOf(id), 'paused_auth');
  // два запроса разом: токен сохраняет один, второй — 409 и без строки журнала
  const tokenLines = () => journal().filter(l => /новый токен/.test(l)).length;
  const linesBefore = tokenLines();
  const both = await Promise.all([
    call(owner, 'POST', '/token', { token: FAKE_TOKEN }),
    call(owner, 'POST', '/token', { token: FAKE_TOKEN }),
  ]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409], JSON.stringify(both.map(r => r.body)));
  await migrationRunner.idle();
  assert.equal(tokenLines(), linesBefore + 1);
  assert.equal(statusOf(id), 'planned');
  assert.ok(journal().some(l => /новый токен/.test(l)));
  // настройки после плана: план устарел, задание возвращается к connected
  const changed = await call(owner, 'PUT', '/settings', { ...SETTINGS, loose: true });
  assert.equal(changed.status, 200);
  assert.equal(statusOf(id), 'connected');
  assert.equal(JSON.parse(getJob(db, id).progress_json).plan, undefined);
});

test('GET /api/migration короткий: меньше 20 КБ у задания с большим планом и большим обзором', async () => {
  await clearJobs();
  const id = createJob(db, { ownerId, accountUrl: FAKE_BASE, accountName: 'Большой', token: FAKE_TOKEN });
  const merges = Array.from({ length: 3000 }, (_, i) => ({
    kind: 'contact',
    srcIds: [String(i), String(i + 100000)],
    crmId: i + 1,
    names: [`Контакт номер ${i}`, `Дубль контакта ${i}`],
    reason: 'phone',
  }));
  const entry = {
    state: 'done',
    counts: { deals: 10, contacts: 20 },
    merges: merges.slice(0, 1000),
    filesFailed: Array.from({ length: 500 }, (_, i) => ({ name: `файл-${i}.pdf`, reason: 'нет' })),
    verify: { rows: Array.from({ length: 50 }, () => ({ ok: true, what: 'сделки' })) },
    opened: [{ user: 1, pipeline: 2 }],
  };
  updateJob(db, id, {
    settings_json: { pipelines: [{ id: 1, name: 'Продажи' }], loose: false, files: 'open', users: {} },
    progress_json: {
      overview: {
        account: { name: 'Большой' },
        users: Array.from({ length: 400 }, (_, i) => ({
          id: i + 1,
          name: `Сотрудник ОМА номер ${i}`,
          email: `employee-${i}@agency.example`,
        })),
        pipelines: Array.from({ length: 80 }, (_, i) => ({ id: i + 1, name: `Воронка ${i}`, archived: false })),
      },
      pipelines: { 1: entry },
      plan: {
        counts: { deals: 10 },
        merges,
        nameConflicts: [],
        unmappedUsers: [],
        diskNeeded: 1,
        diskFree: 2,
      },
    },
    report_json: { plan: { merges }, pipelines: [entry] },
  });
  // опрос во время переноса: обзор не нужен
  setStatus(db, id, ['connected'], 'loading');
  const r = await call(owner, 'GET', '');
  const size = Buffer.byteLength(JSON.stringify(r.body));
  assert.ok(size < 20 * 1024, `ответ ${size} байт`);
  assert.equal(r.body.overview, null);
  assert.equal(r.body.plan.mergeCount, 3000);
  assert.equal(r.body.plan.merges, undefined);
  assert.equal(r.body.pipelines[0].merges, undefined);
  assert.equal(r.body.pipelines[0].filesFailed, undefined);
  await clearJobs();
});

test('C1: почта гостя или отключённого — настройки, план и перенос отказывают; гость сделок и воронки не получает', async () => {
  const staff = await newRole({ rights: ['deals.create'], deal_scope: 'all' });
  const guest = await newUser(staff.id);
  db.prepare(
    "UPDATE users SET role_id=(SELECT id FROM roles WHERE kind='guest' LIMIT 1), email='anna@example.test' WHERE id=?",
  ).run(guest.id);
  const gone = await newUser(staff.id);
  db.prepare("UPDATE users SET email='boris@example.test' WHERE id=?").run(gone.id);
  t.disable(gone.id);
  const id = await connected();
  const base = { ...SETTINGS, users: { 1: { mode: 'me' }, 2: { mode: 'me' }, 3: { mode: 'me' } } };
  const put = users => call(owner, 'PUT', '/settings', { ...base, users: { ...base.users, ...users } });
  for (const users of [
    { 1: { mode: 'create' } },
    { 2: { mode: 'create' } },
    { 1: { mode: 'user', userId: guest.id } },
    { 2: { mode: 'user', userId: gone.id } },
  ]) {
    const r = await put(users);
    assert.equal(r.status, 400, JSON.stringify(users));
  }
  const taken = await put({ 1: { mode: 'create' } });
  assert.match(taken.body.error, /«Сотрудник CRM»/);

  // данные меняются между настройками и запуском: проверка повторяется на плане и на переносе
  const away = () => db.prepare("UPDATE users SET email='guest-away@example.test' WHERE id=?").run(guest.id);
  const back = () => db.prepare("UPDATE users SET email='anna@example.test' WHERE id=?").run(guest.id);
  away();
  assert.equal((await put({ 1: { mode: 'create' } })).status, 200);
  back();
  const plan = await call(owner, 'POST', '/plan');
  assert.equal(plan.status, 409, JSON.stringify(plan.body));
  assert.equal(statusOf(id), 'connected');
  away();
  assert.equal((await call(owner, 'POST', '/plan')).status, 202);
  await until(() => statusOf(id) !== 'exporting', 'конец выгрузки');
  assert.equal(statusOf(id), 'planned', getJob(db, id).error);
  back();
  const start = await call(owner, 'POST', '/start');
  assert.equal(start.status, 409, JSON.stringify(start.body));
  assert.match(start.body.error, /«Сотрудник CRM»/);
  assert.equal(statusOf(id), 'planned');
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals WHERE owner_id=?').pluck().get(guest.id), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM user_pipelines WHERE user_id=?').pluck().get(guest.id), 0);
  await clearJobs();
  // ниже маршрутов: воронка открывается только включённым сотрудникам, не гостю
  const pipe = await t.newPipeline('Перенос для гостя');
  const assigned = await newRole({ rights: ['deals.create'], deal_scope: 'all', pipeline_scope: 'assigned' });
  const worker = await newUser(assigned.id);
  const off = await newUser(assigned.id);
  t.disable(off.id);
  for (const who of [worker.id, guest.id, off.id]) t.newDeal(`Сделка ${who}`, pipe.active, who);
  const opened = openPipeline(db, { pipelineId: pipe.id, ownerId });
  assert.deepEqual(
    opened.map(o => o.userId),
    [worker.id],
  );
  assert.equal(db.prepare('SELECT COUNT(*) FROM user_pipelines WHERE user_id=?').pluck().get(guest.id), 0);
});

test('I1: ОМА молчит — connect и число сделок отвечают 502 «ОМА не отвечает» в свой срок', async () => {
  await clearJobs();
  const id = await connected();
  const rows = migrationRows();
  Object.assign(process.env, { MIGRATION_ROUTE_REQUEST_MS: '200', MIGRATION_ROUTE_TOTAL_MS: '600' });
  amo.hang = true;
  try {
    const started = Date.now();
    const count = await call(owner, 'GET', '/pipelines/2/count');
    assert.equal(count.status, 502, JSON.stringify(count.body));
    assert.match(count.body.error, /^ОМА не отвечает/);
    await clearJobs();
    const r = await call(owner, 'POST', '/connect', { url: FAKE_BASE, token: FAKE_TOKEN });
    const took = Date.now() - started;
    assert.equal(r.status, 502, JSON.stringify(r.body));
    assert.match(r.body.error, /^ОМА не отвечает/);
    assert.ok(took < 3000, `ответы за ${took} мс`);
    assert.equal(migrationRows(), rows, 'задание не заведено');
    assert.equal(statusOf(id), 'cancelled');
  } finally {
    amo.hang = false;
    delete process.env.MIGRATION_ROUTE_REQUEST_MS;
    delete process.env.MIGRATION_ROUTE_TOTAL_MS;
  }
});

test('I2: 10 запросов числа разом — не больше одного обхода на воронку, один клиент на задание, кэш', async () => {
  await connected();
  const walks = [countWalks(1), countWalks(2)];
  const clients = amo.calls;
  amo.delayMs = 30;
  let answers;
  try {
    answers = await Promise.all(
      Array.from({ length: 10 }, (_, i) => call(owner, 'GET', `/pipelines/${i % 2 ? 2 : 1}/count`)),
    );
  } finally {
    amo.delayMs = 0;
  }
  for (const [i, r] of answers.entries()) {
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.count, i % 2 ? 2 : 4);
  }
  assert.equal(countWalks(1) - walks[0], 1, 'один обход воронки 1');
  assert.equal(countWalks(2) - walks[1], 1, 'один обход воронки 2');
  assert.ok(amo.calls - clients <= 1, `клиентов ОМА: ${amo.calls - clients}`);
  // повтор в пределах 10 минут — из кэша
  assert.equal((await call(owner, 'GET', '/pipelines/1/count')).body.count, 4);
  assert.equal(countWalks(1) - walks[0], 1, 'повтор — из кэша');
  await clearJobs();
});

test('M1: база занята потоком записи, пока ждали ОМА, — 503 «повторите», задание не заведено', async () => {
  await clearJobs();
  const rows = migrationRows();
  amo.delayMs = 150;
  let release = null;
  try {
    const pending = call(owner, 'POST', '/connect', { url: FAKE_BASE, token: FAKE_TOKEN });
    await wait(50);
    release = await acquireWriter('import');
    const r = await pending;
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.match(r.body.error, /повторите/);
  } finally {
    release?.();
    amo.delayMs = 0;
  }
  assert.equal(migrationRows(), rows);
});

test('M6: токен с кириллицей, пробелом внутри или переводом строки — 400 сразу, к ОМА не ходим', async () => {
  await clearJobs();
  const calls = amo.calls;
  const rows = migrationRows();
  for (const token of ['токен-ОМА', 'abc def', 'abc\ndef', `${FAKE_TOKEN}\u00a0x`]) {
    const r = await call(owner, 'POST', '/connect', { url: FAKE_BASE, token });
    assert.equal(r.status, 400, token);
    assert.match(r.body.error, /^В токене есть лишние символы/);
  }
  assert.equal(
    (await call(owner, 'POST', '/connect', { url: FAKE_BASE, token: '   ' })).body.error,
    'Вставьте токен ОМА',
  );
  assert.equal(amo.calls, calls, 'клиент ОМА не заводился');
  assert.equal(migrationRows(), rows);

  // и при новом токене на паузе
  const id = await connected();
  setStatus(db, id, ['connected'], 'exporting');
  setStatus(db, id, ['exporting'], 'paused_auth');
  const r = await call(owner, 'POST', '/token', { token: 'новый токен' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /^В токене есть лишние символы/);
  assert.equal(statusOf(id), 'paused_auth');
  assert.equal(jobToken(db, id), FAKE_TOKEN);
  await clearJobs();
});

test('M1: имя, заданное вручную, занято (конфликт explicit в плане) — перенос не начинается, 409 с именем', async () => {
  const id = await planned();
  const progress = JSON.parse(getJob(db, id).progress_json);
  progress.plan.nameConflicts = [{ id: 1, name: 'Продажи', suggest: 'Продажи из ОМА (ОМА)', explicit: true }];
  updateJob(db, id, { progress_json: progress });
  const r = await call(owner, 'POST', '/start');
  assert.equal(r.status, 409);
  assert.equal(
    r.body.error,
    'Имя «Продажи из ОМА» для воронки «Продажи» уже занято: дайте другое имя и пересчитайте план',
  );
  assert.equal(statusOf(id), 'planned');
  assert.equal(jobToken(db, id), FAKE_TOKEN);
  await clearJobs();
});

test('M2: запуск переноса стирает токен и кэш счёта сделок', async () => {
  const id = await planned();
  // счёт в planned заводит кэш с токеном
  assert.equal((await call(owner, 'GET', '/pipelines/1/count')).status, 200);
  assert.equal(countCacheJob(), id);
  const r = await call(owner, 'POST', '/start');
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(jobToken(db, id), null, 'токен стёрт при входе в перенос');
  assert.equal(countCacheJob(), null);
  await migrationRunner.idle();
  assert.equal(statusOf(id), 'done', getJob(db, id).error);
});

test('M8: уборка по сроку отменила задание — кэш счёта сделок забывает его токен', async () => {
  const id = await connected();
  assert.equal((await call(owner, 'GET', '/pipelines/2/count')).status, 200);
  assert.equal(countCacheJob(), id);
  db.prepare("UPDATE migration_jobs SET created_at=datetime('now','-2 days') WHERE id=?").run(id);
  migrationRunner.purge();
  assert.equal(statusOf(id), 'cancelled');
  assert.equal(jobToken(db, id), null);
  assert.equal(countCacheJob(), null);
});

test('токен ОМА не встретился ни в одном ответе и ни в одной строке журнала', () => {
  assert.ok(bodies.length > 50, `ответов ${bodies.length}`);
  for (const b of bodies) {
    assert.equal(b.includes(FAKE_TOKEN), false, b.slice(0, 300));
    assert.equal(b.includes(WRONG_TOKEN), false, b.slice(0, 300));
  }
  for (const l of journal()) assert.equal(l.includes(FAKE_TOKEN), false, l);
});
