// Ворота записи: запись ждёт конца транзакции потока, чтение идёт сразу.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createWriteGate } from '../server/write-gate.js';
import { startServer } from './access-helpers.mjs';

// сервер — до объявления тестов: в Node 24 тесты, объявленные раньше top-level await, успевают пройти, и after() из
// startServer срабатывает сразу, закрывая сервер до тестов ниже (CI, ECONNREFUSED)
const ctx = await startServer('write-gate');

// поддельный пул: writing — флаг, finish() освобождает и сообщает ожидающим
function fakePool(initial = true) {
  const events = new EventEmitter();
  const pool = {
    state: initial,
    writing: () => pool.state,
    onIdle: cb => events.on('idle', cb),
    offIdle: cb => events.off('idle', cb),
    finish() {
      pool.state = false;
      events.emit('idle');
    },
  };
  return pool;
}
const fakeRes = () => {
  const res = new EventEmitter();
  Object.assign(res, {
    headers: {},
    set(k, v) {
      res.headers[k] = v;
      return res;
    },
    status(code) {
      res.code = code;
      return res;
    },
    json(body) {
      res.body = body;
      res.emit('close');
      return res;
    },
    off: (e, f) => res.removeListener(e, f),
  });
  return res;
};
const pass = (gate, method, path = '/api/deals/1') =>
  new Promise(resolve => {
    const res = fakeRes();
    let passed = false;
    gate({ method, path }, res, () => {
      passed = true;
      resolve({ passed, res });
    });
    if (!passed) res.on('close', () => resolve({ passed, res }));
    setTimeout(() => resolve({ pending: true, res }), 300).unref();
  });

test('ворота: чтение и не /api/ идут сразу, запись ждёт и проходит после конца транзакции', async () => {
  const pool = fakePool(true);
  const gate = createWriteGate(pool, { waitMs: 5000 });
  const read = await pass(gate, 'GET');
  assert.equal(read.passed, true);
  assert.equal(read.res.headers['X-Writing'], '1', 'ответы на время записи несут отметку для браузера');
  assert.equal((await pass(gate, 'POST', '/health')).passed, true);
  const waiting = pass(gate, 'PATCH');
  setTimeout(() => pool.finish(), 50);
  assert.equal((await waiting).passed, true);
  assert.equal((await pass(gate, 'DELETE')).passed, true, 'база свободна: ожидания нет');
});

// копирование сделок (server/copy-pool.js, kind 'copy'): свой текст отказа и своя отметка для браузера
test('ворота: пока идёт копирование сделок — отметка «copy» и текст про копирование', async () => {
  const { joinWriters } = await import('../server/migration/runner.js');
  const importing = fakePool(false),
    copying = Object.assign(fakePool(true), { kind: () => 'copy' });
  const gate = createWriteGate(joinWriters(importing, copying), { waitMs: 80 });
  assert.equal((await pass(gate, 'GET')).res.headers['X-Writing'], 'copy');
  const r = await pass(gate, 'POST');
  assert.equal(r.res.code, 503);
  assert.equal(r.res.headers['X-Writing'], 'copy');
  assert.match(r.res.body.error, /идёт копирование сделок/);
  // пишет загрузка — прежние отметка и текст
  copying.state = false;
  importing.state = true;
  const load = await pass(gate, 'POST');
  assert.equal(load.res.headers['X-Writing'], '1');
  assert.match(load.res.body.error, /идёт загрузка таблицы/);
});

test('ворота: ожидание дольше предела — 503 Retry-After (предел в тесте уменьшен через параметр)', async () => {
  const pool = fakePool(true);
  const gate = createWriteGate(pool, { waitMs: 80 });
  const r = await pass(gate, 'POST');
  assert.equal(r.passed, false);
  assert.equal(r.res.code, 503);
  assert.ok(r.res.headers['Retry-After']);
  assert.match(r.res.body.error, /идёт загрузка таблицы/);
  assert.equal(pool.state, true);
});

test('ворота: клиент ушёл — ожидание снято', async () => {
  const pool = fakePool(true);
  const gate = createWriteGate(pool, { waitMs: 5000 });
  const res = fakeRes();
  gate({ method: 'POST', path: '/api/x' }, res, () => assert.fail('не должен пройти'));
  res.emit('close');
  pool.finish();
  assert.equal(pool.state, false);
});

test('ворота в сервере: PATCH /api/deals/:id во время применения ждёт и проходит после; GET отвечает сразу', async () => {
  const { importPool } = await import('../server/import-runtime.js');
  const { createPlan, addRows, getPlan } = await import('../server/import/plans.js');
  const { importGrant } = await import('../server/access/policy.js');
  const { db, call, owner, newPipeline, newDeal } = ctx;
  const adminId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
  const p = await newPipeline('Ворота');
  const deal = newDeal('Сделка ворот', p.active, adminId);
  const settings = { pipeline: 'Ворота', deal_name: '{Н}' };
  const id = createPlan(db, adminId, 'new_deals', settings);
  addRows(db, id, adminId, [{ Н: 'Из загрузки' }]);
  const job = {
    kind: 'new_deals',
    planId: id,
    settings,
    grant: importGrant({ user: { id: adminId }, via: 'mcp' }),
    columns: JSON.parse(getPlan(db, id, adminId).columns_json),
    rowsCount: 1,
    apply: true,
    test: { sleepMs: 700 },
  };
  const running = importPool.run(job);
  await new Promise(r => setTimeout(r, 150)); // поток открыл транзакцию и спит
  assert.equal(importPool.writing(), true);
  const t0 = Date.now();
  const read = await call(owner, 'GET', '/deals/' + deal);
  assert.equal(read.status, 200);
  assert.ok(Date.now() - t0 < 400, 'чтение не ждёт ворот');
  const t1 = Date.now();
  const write = await call(owner, 'PATCH', '/deals/' + deal, { name: 'Переименована' });
  const waited = Date.now() - t1;
  assert.equal(write.status, 200, JSON.stringify(write.body));
  assert.ok(waited > 300, `запись ждала ${waited} мс`);
  await running;
  assert.equal(db.prepare('SELECT name FROM deals WHERE id=?').pluck().get(deal), 'Переименована');
  assert.equal(importPool.writing(), false);
});

test('заявки с форм сайта во время загрузки: проверки до очереди, предел частоты, без ключей в файле, возврат после (правки 4 и 2.1–2.4)', async () => {
  const { importPool } = await import('../server/import-runtime.js');
  const { leadQueue } = await import('../server/index.js');
  const { createPlan, addRows } = await import('../server/import/plans.js');
  const { importGrant } = await import('../server/access/policy.js');
  const { db, call, owner, newPipeline } = ctx;
  const adminId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
  const pipe = await newPipeline('Заявки');
  const mkForm = async title => (await call(owner, 'POST', `/pipelines/${pipe.id}/forms`, { title })).body.token;
  const token = await mkForm('Сайт'),
    other = await mkForm('Другой сайт');
  const settings = { pipeline: 'Заявки', deal_name: '{Н}' };
  const id = createPlan(db, adminId, 'new_deals', settings);
  addRows(db, id, adminId, [{ Н: 'Из загрузки' }]);
  db.prepare("UPDATE import_plans SET status='ready' WHERE id=?").run(id);
  const job = {
    kind: 'new_deals',
    planId: id,
    settings,
    grant: importGrant({ user: { id: adminId }, via: 'mcp' }),
    columns: ['Н'],
    rowsCount: 1,
    apply: true,
    test: { sleepMs: 3000 },
  };
  const stamp = (await call('', 'GET', `/public/forms/${token}`)).body.stamp;
  const key = await call(owner, 'POST', '/integrations/keys', { name: 'Заявки', scopes: ['crm:read', 'leads:write'] });
  const running = importPool.run(job);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(importPool.writing(), true);
  const before = db.prepare('SELECT COUNT(*) FROM inbox_leads').pluck().get();
  const t0 = Date.now();
  const sent = await call('', 'POST', `/public/forms/${token}`, {
    contact_name: 'Пётр',
    phone: '+7 900 000-11-22',
    stamp,
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.deepEqual(sent.body, { ok: true, id: null, queued: true });
  assert.ok(Date.now() - t0 < 400, 'заявка не ждёт ворота');
  assert.equal(db.prepare('SELECT COUNT(*) FROM inbox_leads').pluck().get(), before, 'в базе её пока нет');
  // API v1 в очередь не идёт: ждёт ворота, как любая запись
  const v1 = fetch(`${ctx.base.replace(/\/api$/, '')}/api/v1/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.body.token}` },
    body: JSON.stringify({ pipeline_id: pipe.id, title: 'Из API' }),
  });
  const early = await Promise.race([v1.then(() => 'ответ'), new Promise(r => setTimeout(() => r('ждёт'), 300))]);
  assert.equal(early, 'ждёт', 'v1/leads ждёт ворота');
  assert.equal(leadQueue.pending(), 1, 'API в очередь не попал');
  // проверки до постановки: чужая форма, битый %-код, ловушка бота, не JSON
  assert.equal((await call('', 'POST', '/public/forms/нет-такой', { contact_name: 'X' })).status, 404);
  assert.equal((await call('', 'POST', '/public/forms/%E0%A4%A', { contact_name: 'X' })).status, 404);
  const trap = await call('', 'POST', `/public/forms/${token}`, { website_hidden: 'бот' });
  assert.deepEqual(trap.body, { ok: true });
  const raw = await fetch(`${ctx.base}/public/forms/${token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{не json',
  });
  assert.equal(raw.status, 400);
  assert.equal(leadQueue.pending(), 1, 'в очереди только настоящая заявка');
  // лимит 20 в минуту на адрес и форму срабатывает при постановке; другая форма с того же адреса принимается
  for (let i = 0; i < 19; i++)
    assert.equal(
      (
        await call('', 'POST', `/public/forms/${token}`, {
          contact_name: `Л${i}`,
          phone: `+7 911 000-00-${String(i).padStart(2, '0')}`,
        })
      ).status,
      201,
    );
  assert.equal((await call('', 'POST', `/public/forms/${token}`, { contact_name: 'Лишний' })).status, 429);
  assert.equal((await call('', 'POST', `/public/forms/${other}`, { contact_name: 'Чужая форма' })).status, 201);
  assert.equal(leadQueue.pending(), 21);
  await running;
  assert.equal((await v1).status, 201, 'после ворот заявка из API записана с id');
  // файл очереди: ни ключей, ни заголовков авторизации
  const text = (await import('node:fs')).readFileSync(db.name.replace(/crm\.db$/, 'lead-queue.jsonl'), 'utf8');
  assert.ok(!/authorization|Bearer|tcrm_/i.test(text), 'в файле нет ключей');
  // возврат
  const server = (await import('node:http')).createServer((await import('../server/index.js')).app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const self = `http://127.0.0.1:${server.address().port}`;
  const count = await leadQueue.replay(self);
  server.close();
  assert.equal(count, 21);
  assert.equal(db.prepare("SELECT COUNT(*) FROM inbox_leads WHERE contact_name='Пётр'").pluck().get(), 1);
  assert.equal(leadQueue.pending(), 0);
  assert.equal(
    (await import('node:fs')).existsSync(db.name.replace(/crm\.db$/, 'lead-queue.jsonl.processing')),
    false,
    'рабочий файл удалён',
  );
});

test('падение посреди возврата: потерь нет, повтор не больше записи «в пути»; 429 и 5xx остаются, 4xx отбрасывается (правка 2.3)', async () => {
  const { createLeadQueue } = await import('../server/lead-queue.js');
  const fs = await import('node:fs');
  const file = ctx.db.name.replace(/crm\.db$/, 'crash-queue.jsonl');
  const req = n => ({
    originalUrl: '/api/public/forms/t',
    headers: { 'user-agent': 'x', authorization: 'Bearer секрет' },
    body: { n },
  });
  const q1 = createLeadQueue({ file, log: {} });
  for (let n = 1; n <= 5; n++) q1.enqueue(req(n));
  assert.ok(!/секрет|authorization/i.test(fs.readFileSync(file, 'utf8')), 'заголовки авторизации не пишутся');
  const got = [];
  // процесс падает при отправке третьей записи
  const crashing = createLeadQueue({
    file,
    log: {},
    sender: async (_b, e) => {
      if (e.body.n === 3) throw new Error('падение');
      got.push(e.body.n);
      return 201;
    },
  });
  await crashing.replay('http://x');
  assert.deepEqual(got, [1, 2]);
  // новый процесс: очередь доделывается, доставленное не повторяется (третья, «в пути», доставляется)
  const next = createLeadQueue({
    file,
    log: {},
    sender: async (_b, e) => {
      got.push(e.body.n);
      return 201;
    },
  });
  await next.replay('http://x');
  assert.deepEqual(got.sort(), [1, 2, 3, 4, 5], 'каждая заявка доставлена');
  // 429 и 5xx остаются и цикл идёт дальше; другой 4xx отбрасывается
  const q2 = createLeadQueue({
    file: file + '2',
    log: {},
    sender: async (_b, e) => ({ 1: 429, 2: 201, 3: 503, 4: 400, 5: 201 })[e.body.n],
  });
  for (let n = 1; n <= 5; n++) q2.enqueue(req(n));
  assert.equal(await q2.replay('http://x'), 2, 'цикл дошёл до конца');
  assert.equal(q2.pending(), 2, 'остались 429 и 503');
  assert.equal(q2.droppedTotal(), 1, '400 отброшена');
});
