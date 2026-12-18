// /api/mcp и предел частоты: внешний запрос не тяжёлый и не держит слот сотрудника,
// внутренние считаются по своим адресам в корзине сотрудника, их 429 и 503 с Retry-After инструмент пережидает.
process.env.RATE_LIMIT = 'on';
process.env.HEAVY_WAIT_MS = '3000';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { startServer } from './access-helpers.mjs';

const t = await startServer('mcp-rate');
const { base, call, login, newRole, newUser } = t;

const reportsRole = await newRole({
  name: 'Отчёты по MCP',
  deal_scope: 'all',
  rights: ['api.mcp', 'api.personal', 'reports.ceo', 'reports.rop', 'reports.control'],
});
async function employee() {
  const user = await newUser(reportsRole.id);
  const cookie = await login(user.email);
  const issue = async kind => {
    const made = await call(cookie, 'POST', '/me/keys', { kind, name: kind });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.token;
  };
  return { user, cookie, mcpKey: await issue('mcp'), apiKey: await issue('personal') };
}

let rpcId = 0;
async function tool(token, name, args = {}, query = '') {
  const response = await fetch(`${base}/mcp${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await response.json();
  return { status: response.status, body };
}

// тяжёлый запрос, который держит слот, пока тело не дописано: предел частоты ставит запрос в очередь тяжёлых по
// заголовкам, а разбор JSON ждёт тело. release() дописывает тело, ответ — когда сервер ответит
function holdHeavy(headers) {
  const url = new URL(`${base}/reports/hold`);
  const body = '{"x":1}';
  let release;
  const done = new Promise(resolve => {
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, ...headers },
      },
      res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', () => resolve('ошибка'));
    req.write(body.slice(0, 2));
    release = () => req.end(body.slice(2));
  });
  // упавший тест не оставляет висящий запрос: файл тестов иначе не завершится
  let released = false;
  const once = () => {
    if (released) return;
    released = true;
    release();
  };
  after(once);
  return { release: once, done };
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('report через MCP, пока браузер того же сотрудника держит тяжёлый запрос: ответ без 503, сразу', async () => {
  const me = await employee();
  const held = holdHeavy({ Cookie: me.cookie });
  await pause(100);
  try {
    const started = Date.now();
    const r = await tool(me.mcpKey, 'report');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.isError, false, r.body.result.content[0].text);
    // внешний запрос /api/mcp сам слот не держит: внутренний отчёт не ждёт сам себя
    assert.ok(Date.now() - started < 1500, `${Date.now() - started} мс`);
  } finally {
    held.release();
  }
  assert.notEqual(await held.done, 503);
});

test('report через MCP, пока другой ключ того же сотрудника держит тяжёлый запрос: ответ без 503, после ожидания', async () => {
  const me = await employee();
  const held = holdHeavy({ Authorization: `Bearer ${me.apiKey}` });
  await pause(100);
  // слот освобождается через секунду; внутренний запрос получил 429 «Тяжёлый запрос уже выполняется» и ждёт 2 с
  setTimeout(() => held.release(), 1000);
  const started = Date.now();
  const r = await tool(me.mcpKey, 'report');
  const took = Date.now() - started;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.isError, false, r.body.result.content[0].text);
  assert.ok(took >= 1900, `ответ через ${took} мс: внутренний запрос должен был ждать слот`);
  assert.notEqual(await held.done, 503);
});

test('40 вызовов list_pipelines подряд: все успешны (внутренние 429 пережидаются)', async () => {
  const me = await employee();
  const results = [];
  const started = Date.now();
  for (let i = 0; i < 40; i++) results.push(await tool(me.mcpKey, 'list_pipelines'));
  assert.deepEqual(
    results.map(r => r.status),
    Array(40).fill(200),
  );
  const errors = results.filter(r => r.body.result.isError).map(r => r.body.result.content[0].text);
  assert.deepEqual(errors, []);
  // 40 внутренних запросов не помещаются в корзину сотрудника (30 разом, 10 в секунду): было ожидание
  assert.ok(Date.now() - started >= 900, `${Date.now() - started} мс`);
});

// строка запроса ?q= делала внешний /api/mcp «поиском в списках» — он вставал в общую очередь
// тяжёлых и держал её место весь вызов инструмента
test('/api/mcp?q=1 с отчётом не держит общую очередь: тяжёлый запрос другого сотрудника идёт сразу', async () => {
  const me = await employee();
  const other = await employee();
  const held = holdHeavy({ Authorization: `Bearer ${me.apiKey}` });
  await pause(100);
  // отчёт через MCP ждёт слот сотрудника (его держит held), внешний запрос всё это время открыт
  const viaMcp = tool(me.mcpKey, 'report', {}, '?q=1');
  await pause(200);
  const started = Date.now();
  const r = await call(other.cookie, 'GET', '/reports/queue-probe');
  const took = Date.now() - started;
  setTimeout(() => held.release(), 300);
  assert.notEqual(r.status, 503, JSON.stringify(r.body));
  assert.ok(took < 700, `тяжёлый запрос другого сотрудника ждал ${took} мс`);
  const done = await viaMcp;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.result.isError, false, done.body.result.content[0].text);
  await held.done;
});

test('не больше 3 вызовов инструментов сотрудника разом: 4-й — «Подождите…», tools/list не считается', async () => {
  const me = await employee();
  const second = await call(me.cookie, 'POST', '/me/keys', { kind: 'mcp', name: 'второй агент' });
  assert.equal(second.status, 201);
  const held = holdHeavy({ Authorization: `Bearer ${me.apiKey}` });
  await pause(100);
  const running = [tool(me.mcpKey, 'report'), tool(me.mcpKey, 'report'), tool(second.body.token, 'report')];
  await pause(300);
  // четвёртый — по любому ключу того же сотрудника
  const busy = await tool(second.body.token, 'list_pipelines');
  assert.equal(busy.status, 200, JSON.stringify(busy.body));
  assert.deepEqual(busy.body.result, {
    content: [{ type: 'text', text: 'Ошибка: Подождите: агент уже выполняет 3 запроса' }],
    isError: true,
  });
  const listed = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${me.mcpKey}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list' }),
  });
  assert.equal(listed.status, 200);
  assert.ok((await listed.json()).result.tools.length > 0);
  // другой сотрудник не ждёт
  const other = await employee();
  const free = await tool(other.mcpKey, 'list_pipelines');
  assert.equal(free.body.result.isError, false);
  held.release();
  await held.done;
  const results = await Promise.all(running);
  assert.deepEqual(
    results.map(r => r.body.result.isError),
    [false, false, false],
  );
  // счётчик освобождается
  const after = await tool(me.mcpKey, 'list_pipelines');
  assert.equal(after.body.result.isError, false, after.body.result.content[0].text);
});
