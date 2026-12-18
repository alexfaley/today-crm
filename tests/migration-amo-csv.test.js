// Переезд из выгрузки ОМА (CSV): разбор файла (server/migration/amo-csv.js) и путь через маршруты /api/migration —
// загрузка файла, настройки, план, перенос, повторная загрузка без копий, предел размера, права.
// Файл tests/fixtures/amo-csv/deals.csv — вымышленный: две воронки, «Успешно реализовано» и «Закрыто и не
// реализовано», две сделки с одним названием, телефоны с апострофом ОМА, поле в кавычках с запятой и переводом строки,
// незнакомая колонка, строка без номера и повтор номера.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './access-helpers.mjs';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'amo-csv', 'deals.csv');
const CSV = fs.readFileSync(FIXTURE);
process.env.MIGRATION_DISK_RESERVE_MB = '0';
process.env.MIGRATION_PAUSE_MS = '1';
const t = await startServer('migration-amo-csv');
const { db, owner, login, newRole, newUser } = t;
const { migrationRunner } = await import('../server/index.js');
const csv = await import('../server/migration/amo-csv.js');
const { getJob } = await import('../server/migration/jobs.js');
after(async () => {
  migrationRunner.stop();
  await migrationRunner.idle();
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amo-csv-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'));

// ── разбор файла ──
test('разбор: воронки, этапы, сделки с одним названием, телефоны без апострофа, примечание с запятой и переводом строки', () => {
  const model = csv.readAmoCsv(CSV.toString('utf8'));
  const overview = csv.csvOverview(model, 'deals.csv');
  assert.deepEqual(
    overview.pipelines.map(p => [p.id, p.name, p.deals]),
    [
      [1, 'Продажи', 4],
      [2, 'Партнёры', 2],
    ],
  );
  assert.deepEqual(overview.skipped, { noId: 1, duplicateId: 1 });
  assert.deepEqual(
    overview.users.map(u => u.name),
    ['Анна Тестова', 'Борис Примеров'],
  );

  const dir = path.join(tmp, 'p1');
  const summary = csv.writeCsvPipeline(model, 1, dir);
  assert.equal(summary.leads, 4);
  const pipeline = readJson(dir, 'pipeline');
  assert.equal(pipeline.id, 'amo-csv:продажи');
  // рабочие этапы по порядку появления, затем «успешно» и «закрыто»
  assert.deepEqual(
    pipeline._embedded.statuses.map(s => [s.name, s.kind]),
    [
      ['Первичный контакт', 'active'],
      ['Переговоры', 'active'],
      ['Успешно реализовано', 'won'],
      ['Закрыто и не реализовано', 'lost'],
    ],
  );
  const leads = readJson(dir, 'leads');
  assert.deepEqual(
    leads.map(l => [l.id, l.name, l.price]),
    [
      ['1001', 'Поставка столов', 150000],
      ['1002', 'Поставка столов', 90000],
      ['1003', 'Ремонт офиса', 1201],
      ['1004', 'Аренда склада', 0],
    ],
  );
  // дата ОМА — московское время
  assert.equal(new Date(leads[0].created_at * 1000).toISOString(), '2026-12-01T07:00:00.000Z');
  assert.deepEqual(
    leads[0]._embedded.tags.map(x => x.name),
    ['опт', 'мебель'],
  );
  const contacts = readJson(dir, 'contacts');
  // Иван — в двух сделках, одна запись
  assert.deepEqual(
    contacts.map(c => c.name),
    ['Иван Вымыслов', 'Пётр Условный', 'Мария Пробная'],
  );
  const ivan = contacts[0];
  const phones = ivan.custom_fields_values.find(f => f.field_code === 'PHONE').values;
  assert.deepEqual(phones, [
    { value: '+7 (495) 000-00-01', enum_code: 'WORK' },
    { value: '+7 900 000-00-02', enum_code: 'MOB' },
  ]);
  const companies = readJson(dir, 'companies');
  assert.deepEqual(
    companies.map(c => c.name),
    ['ООО Ромашка-Тест'],
  );
  const notes = readJson(dir, 'notes').leads.filter(n => n.entity_id === '1001');
  assert.deepEqual(
    notes.map(n => n.params.text),
    [
      'Позвонить после праздников, уточнить объём\nвторая строка примечания',
      'Прочие поля из выгрузки ОМА\nИсточник трафика: поиск',
    ],
  );
  assert.ok(
    notes.every(n => /^\d+$/.test(n.id)),
    'номер примечания — цифры (их требует загрузчик)',
  );

  // вторая воронка: имя контакта с запятой в кавычках, «Успешно» есть, «Закрыто» заводится пустым
  csv.writeCsvPipeline(model, 2, path.join(tmp, 'p2'));
  assert.deepEqual(
    readJson(path.join(tmp, 'p2'), 'contacts').map(c => c.name),
    ['Сидоров, Сидор'],
  );
  assert.deepEqual(
    readJson(path.join(tmp, 'p2'), 'pipeline')._embedded.statuses.map(s => s.kind),
    ['active', 'won', 'lost'],
  );
});

test('заголовки — без учёта регистра, пробелов, знака ₽ и приписок; незнакомые колонки не мешают; Windows-1251', () => {
  const text = [
    ' id ;НАЗВАНИЕ СДЕЛКИ;Бюджет,₽;этап сделки;ВОРОНКА;Полное имя контакта;Телефон (Контакт);Email (контакт);Что-то своё',
    "7;Сделка А;1 000;Успешно реализовано;Опт;Ольга;'+7 (900) 000-00-09;olga@example.test;x",
  ].join('\r\n');
  const model = csv.readAmoCsv(text);
  const deal = model.pipelines[0].deals[0];
  assert.equal(model.pipelines[0].name, 'Опт');
  assert.equal(deal.lead.price, 1000);
  assert.equal(deal.lead.status_id, 'успешно реализовано');
  assert.equal(deal.contact.custom_fields_values[0].values[0].value, '+7 (900) 000-00-09');
  assert.equal(deal.contact.custom_fields_values[1].values[0].value, 'olga@example.test');
  assert.equal(deal.notes[0].text, 'Прочие поля из выгрузки ОМА\nЧто-то своё: x');

  // старый Excel сохраняет CSV в Windows-1251
  const cp1251 = Buffer.from(
    [0x49, 0x44, 0x3b, 0xcd, 0xe0, 0xe7, 0xe2, 0xe0, 0xed, 0xe8, 0xe5, 0x0a, 0x35, 0x3b, 0xc4, 0xe0],
    'binary',
  );
  assert.equal(csv.decodeCsv(cp1251), 'ID;Название\n5;Да');

  assert.throws(() => csv.readAmoCsv('Название сделки;Бюджет\nА;1'), /нет колонки «ID»/);
  assert.throws(() => csv.readAmoCsv('ID;Бюджет\n1;1'), /нет колонки «Название сделки»/);
  assert.throws(() => csv.readAmoCsv('ID;Название сделки\n;А'), /Ни у одной строки нет номера/);
});

// ── маршруты ──
const upload = (cookie, body, name = 'deals.csv', headers = {}) =>
  fetch(`${t.base}/migration/csv`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/csv',
      'X-File-Name': encodeURIComponent(name),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body,
  }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what, ms = 20_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`не дождались: ${what}`);
    await wait(20);
  }
}
const statusOf = id => getJob(db, id)?.status;
async function migrate(settings) {
  const up = await upload(owner, CSV);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const id = up.body.id;
  assert.equal((await t.call(owner, 'PUT', '/migration/settings', settings(up.body))).status, 200);
  assert.equal((await t.call(owner, 'POST', '/migration/plan')).status, 202);
  await until(() => statusOf(id) !== 'exporting', 'план');
  assert.equal(statusOf(id), 'planned', getJob(db, id).error);
  const job = (await t.call(owner, 'GET', '/migration')).body;
  const start = await t.call(owner, 'POST', '/migration/start');
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await until(() => statusOf(id) !== 'loading', 'перенос');
  assert.equal(statusOf(id), 'done', getJob(db, id).error);
  const report = (await t.call(owner, 'GET', '/migration/report')).body;
  return { id, up: up.body, job, report };
}
const allPipelines = up => ({
  pipelines: up.overview.pipelines.map(p => ({ id: p.id })),
  // выбор экрана для файла ничего не значит: контактов без сделок и файлов у выгрузки нет
  loose: true,
  files: 'all',
  users: { [up.overview.users[0].id]: { mode: 'me' } },
});
const dealsOf = name =>
  db
    .prepare(
      `SELECT d.id,d.name,d.price,s.name stage,s.kind FROM deals d JOIN stages s ON s.id=d.stage_id
        JOIN pipelines p ON p.id=s.pipeline_id WHERE p.name=? AND d.deleted_at IS NULL ORDER BY d.id`,
    )
    .all(name);

test('права: администратор с обслуживанием — 403, без файла и без имени — 400', async () => {
  const role = await newRole({ rights: ['settings.maintenance'], deal_scope: 'all' });
  const admin = await login((await newUser(role.id)).email);
  const denied = await upload(admin, CSV);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, 'Переезд доступен только владельцу CRM из браузера');
  assert.equal((await upload(owner, CSV, '')).status, 400);
  const empty = await upload(owner, '');
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error, 'Файл пустой');
  const broken = await upload(owner, 'Название сделки;Бюджет\nА;1');
  assert.equal(broken.status, 400);
  assert.match(broken.body.error, /нет колонки «ID»/);
  assert.equal(db.prepare('SELECT COUNT(*) FROM migration_jobs').pluck().get(), 0);
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(process.env.DATABASE_PATH), 'migrations')), []);
});

test('файл больше 20 МБ — 413 с понятным текстом, задание не заводится', async () => {
  const big = Buffer.alloc(csv.CSV_MAX_BYTES + 1, 0x41);
  const r = await upload(owner, big);
  assert.equal(r.status, 413);
  assert.match(r.body.error, /Файл больше 20 МБ/);
  // без Content-Length (тело кусками): предел ловится по ходу приёма, недописанный файл стирается
  const chunk = Buffer.alloc(1024 * 1024, 0x41);
  let sent = 0;
  const stream = new ReadableStream({
    pull(ctrl) {
      if (sent > csv.CSV_MAX_BYTES) return ctrl.close();
      sent += chunk.length;
      ctrl.enqueue(chunk);
    },
  });
  const chunked = await fetch(`${t.base}/migration/csv`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/csv', 'X-File-Name': 'big.csv', Cookie: owner },
    body: stream,
    duplex: 'half',
  });
  assert.equal(chunked.status, 413);
  assert.match((await chunked.json()).error, /Файл больше 20 МБ/);
  assert.equal(db.prepare('SELECT COUNT(*) FROM migration_jobs').pluck().get(), 0);
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(process.env.DATABASE_PATH), 'migrations')), []);
});

test('файл → воронки, этапы, сделки, контакты, компании; повторная загрузка не плодит копий', async () => {
  const first = await migrate(allPipelines);
  assert.equal(first.up.source, 'amo_csv');
  assert.equal(first.up.accountName, 'deals.csv');
  assert.equal(first.job.settings.loose, false);
  assert.equal(first.job.plan.counts.deals, 6);
  const count = await t.call(owner, 'GET', `/migration/pipelines/1/count`);
  assert.equal(count.status, 409, 'после плана и переноса счёт не нужен');

  const sales = dealsOf('Продажи');
  assert.deepEqual(
    sales.map(d => [d.name, d.price, d.stage, d.kind]),
    [
      ['Поставка столов', 150000, 'Первичный контакт', 'active'],
      ['Поставка столов', 90000, 'Переговоры', 'active'],
      ['Ремонт офиса', 1201, 'Успешно реализовано', 'won'],
      ['Аренда склада', 0, 'Закрыто и не реализовано', 'lost'],
    ],
  );
  assert.deepEqual(
    dealsOf('Партнёры').map(d => [d.name, d.kind]),
    [
      ['Партнёрская программа', 'active'],
      ['Партнёрская программа, второй этап', 'won'],
    ],
  );
  // номер ОМА — в карте переезда, как у переезда по API
  const mapped = db.prepare("SELECT src_id FROM migration_map WHERE kind='deal' ORDER BY src_id").pluck().all();
  assert.deepEqual(mapped, ['1001', '1002', '1003', '1004', '2001', '2002']);
  const ivan = db.prepare("SELECT * FROM contacts WHERE name='Иван Вымыслов'").all();
  assert.equal(ivan.length, 1, 'Иван из двух сделок — одна карточка');
  assert.equal(ivan[0].phone, '+7 (900) 000-00-02');
  assert.equal(ivan[0].work_phone, '+7 (495) 000-00-01');
  assert.equal(ivan[0].email, 'ivan@example.test');
  assert.equal(ivan[0].position, 'Закупщик');
  const company = db.prepare("SELECT * FROM companies WHERE name='ООО Ромашка-Тест'").get();
  assert.equal(company.phone, '+7 (495) 000-00-03');
  assert.equal(ivan[0].company_id, company.id);
  const note = db.prepare('SELECT body FROM notes WHERE deal_id=? ORDER BY id').pluck().all(sales[0].id);
  assert.deepEqual(note, [
    'Позвонить после праздников, уточнить объём\nвторая строка примечания',
    'Прочие поля из выгрузки ОМА\nИсточник трафика: поиск',
  ]);
  assert.equal(first.report.report.ok, true, JSON.stringify(first.report.report.pipelines.map(p => p.verify?.rows)));
  assert.equal(first.report.report.totals.deals, 6);
  // файл выгрузки стёрт вместе с папкой задания
  assert.equal(
    fs.existsSync(path.join(path.dirname(process.env.DATABASE_PATH), 'migrations', String(first.id))),
    false,
  );

  const before = db.prepare('SELECT COUNT(*) FROM deals').pluck().get();
  const contactsBefore = db.prepare('SELECT COUNT(*) FROM contacts').pluck().get();
  const notesBefore = db.prepare('SELECT COUNT(*) FROM notes').pluck().get();
  await t.call(owner, 'POST', '/migration/seen');
  const second = await migrate(allPipelines);
  assert.equal(db.prepare('SELECT COUNT(*) FROM deals').pluck().get(), before, 'сделки не задвоились');
  assert.equal(db.prepare('SELECT COUNT(*) FROM contacts').pluck().get(), contactsBefore);
  assert.equal(db.prepare('SELECT COUNT(*) FROM notes').pluck().get(), notesBefore);
  assert.equal(second.report.report.totals.deals, 0);
  assert.equal(second.report.report.totals.dealsReused, 6);
  // те же воронки, не «Продажи (ОМА)»
  assert.equal(db.prepare("SELECT COUNT(*) FROM pipelines WHERE name LIKE 'Продажи%'").pluck().get(), 1);
});

test('пока идёт переезд, второй файл не принимается', async () => {
  const up = await upload(owner, CSV);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const count = await t.call(owner, 'GET', '/migration/pipelines/2/count');
  assert.deepEqual(count.body, { id: 2, count: 2 });
  const again = await upload(owner, CSV);
  assert.equal(again.status, 409);
  assert.equal((await t.call(owner, 'POST', '/migration/cancel')).status, 200);
  assert.equal(statusOf(up.body.id), 'cancelled');
  assert.equal(
    fs.existsSync(path.join(path.dirname(process.env.DATABASE_PATH), 'migrations', String(up.body.id))),
    false,
  );
});
