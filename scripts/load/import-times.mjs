// today CRM: замер загрузки таблиц на большой базе: создание индексов поиска, расчёт плана и
// применение 10 000 строк «новые сделки» и «обновить», время и куча потока, ответы чтения и записи во время применения
// (ворота записи), планы запросов поиска. Боевая медленнее машины разработчика примерно в 13 раз.
//   node scripts/seed-scale.mjs tmp/agent-import/big/crm.db --deals 200000 --pipelines 25 --users 50
//   node scripts/load/import-times.mjs <база.db> [строк=10000]
// База меняется (загрузка пишет сделки): скрипт сам работает с копией <база>.work рядом. Только вымышленные данные.
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { registerDuplicateFunctions } from '../../server/duplicate-guard.js';
import { login } from './route-tour.mjs';

const [file, rowsArg = '10000'] = process.argv.slice(2);
if (!file) throw new Error('укажите базу: node scripts/load/import-times.mjs tmp/agent-import/big/crm.db');
const N = Number(rowsArg);
const work = `${file}.work`;
for (const ext of ['', '-wal', '-shm']) if (existsSync(work + ext)) rmSync(work + ext);
{
  // чистая копия: контрольная точка WAL, потом файл
  const src = new Database(file);
  src.pragma('wal_checkpoint(TRUNCATE)');
  src.close();
  copyFileSync(file, work);
}
const ms = t0 => Math.round(performance.now() - t0);
const out = [];
const say = (name, value, note = '') => {
  out.push(`| ${name} | ${value} | ${note} |`);
  console.log(`${name}: ${value} ${note}`);
};

// 1. индексы поиска дублей: убрать и построить заново
{
  const db = new Database(work);
  registerDuplicateFunctions(db); // правка телефонов ниже идёт через триггеры защиты от дублей
  const idx = [
    ['idx_contacts_phone', 'contacts(phone)'],
    ['idx_contacts_work_phone', 'contacts(work_phone)'],
    ['idx_contacts_email_lower', 'contacts(lower(email))'],
    ['idx_custom_values_value', 'custom_field_values(field_id, value)'],
  ];
  let total = 0;
  for (const [name, def] of idx) {
    db.exec(`DROP INDEX IF EXISTS ${name}`);
    const t0 = performance.now();
    db.exec(`CREATE INDEX ${name} ON ${def}`);
    const t = ms(t0);
    total += t;
    say(`Индекс ${name}`, `${t} мс`);
  }
  say('Индексы дублей всего', `${total} мс`, 'на машине разработчика; боевой сервер ×13');
  db.close();
}

process.env.DATABASE_PATH = work;
process.env.UPLOAD_DIR ||= '/tmp/today-import-times-uploads';
process.env.NODE_ENV = 'test';
const { app, db } = await import('../../server/index.js');
const { importPool } = await import('../../server/import-runtime.js');
const { searchIndex } = await import('../../server/core.js');
const { createPlan, addRows, getPlan } = await import('../../server/import/plans.js');
const { importGrant } = await import('../../server/access/policy.js');
const { parseSettings } = await import('../../server/import/settings.js');
const { LOOKUP_SQL } = await import('../../server/import/lookup.js');
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const { cookie, user } = await login(base, 'load01@load.test');
let actor = user;
const grant = () => importGrant({ user: { id: actor.id }, via: 'mcp' });
const pipes = db.prepare("SELECT id,name FROM pipelines WHERE name LIKE 'Демо%' ORDER BY id").all();
const P = pipes[2];

const phones = db.prepare('SELECT phone FROM contacts WHERE phone<>? ORDER BY id LIMIT 5000').pluck().all('');
const companies = db.prepare('SELECT name FROM companies ORDER BY id LIMIT 5000').pluck().all();

function makePlan(kind, rawSettings, rows) {
  const { settings } = parseSettings(kind, rawSettings);
  const id = createPlan(db, actor.id, kind, settings);
  for (let i = 0; i < rows.length; i += 500) addRows(db, id, actor.id, rows.slice(i, i + 500));
  const plan = getPlan(db, id, actor.id);
  return {
    kind,
    planId: id,
    settings,
    grant: grant(),
    columns: JSON.parse(plan.columns_json),
    rowsCount: rows.length,
    apply: false,
  };
}
// чтение и запись других запросов, пока идёт расчёт: ответы и ожидание ворот
async function probes(promise) {
  const reads = [],
    late = [];
  let last = performance.now(),
    done = false;
  const timer = setInterval(() => {
    const t = performance.now();
    late.push(t - last - 20);
    last = t;
  }, 20);
  promise.finally(() => (done = true));
  const dealId = db.prepare('SELECT id FROM deals WHERE deleted_at IS NULL LIMIT 1 OFFSET 777').pluck().get();
  let write = null;
  setTimeout(async () => {
    const t0 = performance.now();
    const r = await fetch(`${base}/api/deals/${dealId}`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ price: 123 }),
    });
    write = { status: r.status, ms: ms(t0) };
  }, 150);
  while (!done) {
    const t0 = performance.now();
    const r = await fetch(`${base}/api/deals?pipeline_id=${P.id}&limit=100`, { headers: { Cookie: cookie } });
    await r.arrayBuffer();
    reads.push({ status: r.status, ms: ms(t0) });
    await new Promise(res => setTimeout(res, 100));
  }
  clearInterval(timer);
  await new Promise(res => setTimeout(res, 300));
  return { reads, write, worstLate: Math.round(Math.max(0, ...late)) };
}
async function measure(label, job) {
  const t0 = performance.now();
  const plan = await importPool.run(job);
  say(
    `${label}: сводка плана`,
    JSON.stringify({
      найдено: plan.summary['сделок найдено'],
      тег: plan.summary['тег поставлен'],
      сделок: plan.summary.сделок,
    }),
  );
  say(
    `${label}: расчёт плана`,
    `${ms(t0)} мс`,
    `поток ${plan.stats.ms} мс, куча ${plan.stats.heapMb} МБ; проблем ${plan.problemTotal}; окно записи 0 (план без блокировки)`,
  );
  if (plan.problemTotal) console.log(JSON.stringify(plan.problems.slice(0, 3)));
  const t1 = performance.now();
  const running = importPool.run({ ...job, apply: true, expect: plan.summary });
  const pr = await probes(running);
  const applied = await running;
  say(
    `${label}: применение (окно записи)`,
    `${ms(t1)} мс`,
    `поток ${applied.stats.ms} мс, куча ${applied.stats.heapMb} МБ; записано ${applied.committed}`,
  );
  // отметки поиска после применения: фоновый проход кусками (drainSearchMarks) и первый refresh после него
  const pending = () => db.prepare('SELECT COUNT(*) FROM search_dirty').pluck().get();
  const marks = pending();
  let last = performance.now(),
    worstLate = 0;
  const lag = setInterval(() => {
    const t = performance.now();
    worstLate = Math.max(worstLate, t - last - 10);
    last = t;
  }, 10);
  const td = performance.now();
  while (pending() > 0 && performance.now() - td < 60000) await new Promise(res => setTimeout(res, 20));
  clearInterval(lag);
  say(
    `${label}: фоновый разбор отметок поиска`,
    `${ms(td)} мс`,
    `отметок ${marks}; цикл событий опаздывал до ${Math.round(worstLate)} мс`,
  );
  const tr = performance.now();
  const refreshed = searchIndex.refresh();
  say(`${label}: первый refresh поиска после разбора`, `${ms(tr)} мс`, `пересчитано записей ${refreshed}`);
  const worst = Math.max(0, ...pr.reads.map(r => r.ms));
  say(
    `${label}: чтение во время применения`,
    `${pr.reads.length} запросов, худший ${worst} мс`,
    `статусы ${[...new Set(pr.reads.map(r => r.status))]}; цикл событий опаздывал до ${pr.worstLate} мс`,
  );
  say(
    `${label}: запись PATCH во время применения`,
    pr.write ? `${pr.write.ms} мс (${pr.write.status})` : 'не успела',
    'ждёт ворота',
  );
  return applied;
}

// 2. новые сделки: 30% контактов и компаний уже есть
const newRows = Array.from({ length: N }, (_, i) => ({
  Название: `Загрузка ${i}`,
  Компания: i % 10 < 3 ? companies[i % companies.length] : `Новая компания ${i}`,
  Имя: `Имя ${i}`,
  Телефон: i % 10 < 3 ? phones[i % phones.length] : `8903${String(1000000 + i)}`,
}));
await measure(
  `Новые сделки, ${N} строк`,
  makePlan(
    'new_deals',
    {
      pipeline: P.name,
      deal_name: '{Название}',
      stage: 'Новые',
      tags: ['замер'],
      company: { name: 'Компания' },
      contact: { name: 'Имя', phone: 'Телефон' },
    },
    newRows,
  ),
);

// 3. обновить: сделки из десяти воронок, перевод на новый этап, тег, телефон в контакт
const ids = db
  .prepare(
    `SELECT d.id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.kind='active' AND s.pipeline_id IN (${pipes
      .slice(0, 10)
      .map(p => p.id)
      .join(',')}) AND d.name NOT LIKE 'Загрузка%' ORDER BY d.id LIMIT ?`,
  )
  .pluck()
  .all(N);
const updRows = ids.map((id, i) => ({ Сделка: String(id), Телефон: `8905${String(2000000 + i)}` }));
await measure(
  `Обновить, ${ids.length} строк`,
  makePlan(
    'update_deals',
    {
      find: { deal_id: 'Сделка', pipelines: pipes.slice(0, 10).map(p => p.name) },
      stage: 'Проверено',
      create_stage_after: 'Новые',
      add_tags: ['замер2'],
      contact: { fill: { phone: 'Телефон' } },
    },
    updRows,
  ),
);

// 3б. обновление по телефону контакта под ролью «свои»: условие видимости на каждую строку раньше стоило ~5 мс
{
  const own = db.prepare("SELECT id,role_id FROM users WHERE email='load10@load.test'").get();
  const role = db.prepare('SELECT rights_json FROM roles WHERE id=?').get(own.role_id);
  const rights = [
    ...new Set([
      ...JSON.parse(role.rights_json),
      'deals.import',
      'deals.edit',
      'contacts.edit',
      'contacts.create',
      'api.mcp',
    ]),
  ];
  db.prepare('UPDATE roles SET rights_json=? WHERE id=?').run(JSON.stringify(rights), own.role_id);
  actor = own;
  const phonesOwn = db
    .prepare(
      "SELECT DISTINCT c.phone FROM deals d JOIN contacts c ON c.id=d.contact_id JOIN stages s ON s.id=d.stage_id WHERE d.owner_id=? AND d.deleted_at IS NULL AND s.kind='active' AND c.phone<>'' LIMIT ?",
    )
    .pluck()
    .all(own.id, N);
  // телефоны сида записаны без дефисов («+7 (900) 1000000»): сервер ищет в маске, поэтому у этих контактов телефон приводится к маске
  const { formatPhone } = await import('../../src/phone-mask.js');
  const fix = db.prepare('UPDATE contacts SET phone=? WHERE phone=?');
  const masked = phonesOwn.map(p => {
    const f = formatPhone(p);
    if (f !== p) fix.run(f, p);
    return f;
  });
  const ownPipes = db
    .prepare('SELECT DISTINCT s.pipeline_id FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.owner_id=?')
    .pluck()
    .all(own.id);
  const names = db
    .prepare(`SELECT name FROM pipelines WHERE id IN (${ownPipes.join(',')})`)
    .pluck()
    .all();
  await measure(
    `Обновить по телефону, роль «свои», ${masked.length} строк`,
    makePlan(
      'update_deals',
      { find: { contact_phone: 'Телефон', pipelines: names }, add_tags: ['замер3'] },
      masked.map(p => ({ Телефон: p })),
    ),
  );
  actor = user;
}

// 4. планы запросов поиска
const plans = [];
const probe = new Database(work, { readonly: true });
probe.function('match_key', { deterministic: true }, v => v);
probe.function('ru_lower', { deterministic: true }, v => v);
for (const [name, sql] of Object.entries(LOOKUP_SQL)) {
  const plan = probe
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all({ keys: '[]', field: 1, pipelines: '[]' })
    .map(r => r.detail)
    .join(' | ');
  plans.push(
    `${name}: ${/SEARCH/.test(plan) && !/SCAN (c|v|d|deals|contacts|custom_field_values)\b/.test(plan) ? 'SEARCH' : 'ПЕРЕБОР'} (${plan})`,
  );
}
console.log('\nПланы запросов поиска:\n' + plans.join('\n'));
console.log('\n| Замер | Значение | Примечание |\n|---|---|---|\n' + out.join('\n'));
server.close();
process.exit(0);
