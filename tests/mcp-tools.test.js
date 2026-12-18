// Инструменты MCP на сервере: тот же список, что в mcp/today_crm_mcp.py 0.5.0, и те же
// запросы к CRM. Снимок tests/mcp-tools.json снят с Python (tmp/mcp_snapshot.py), после намеренной правки
// инструментов — scripts/mcp-snapshot.mjs (команда в его шапке). Права здесь не решаются: io — заглушка.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { match } from 'path-to-regexp';
import { RpcError } from '../server/mcp/protocol.js';
import {
  MAX_BYTES,
  MAX_PAGES,
  PAGE_TIME_UP,
  PYTHON_TOOLS,
  SERVER_ONLY,
  TIME_UP,
  TOOLS,
  runTool,
  toolList,
  unix,
} from '../server/mcp/tools.js';

const fixture = JSON.parse(readFileSync(new URL('./mcp-tools.json', import.meta.url), 'utf8'));
const EMPTY = '{"_embedded":{},"_links":{}}';

// заглушка io.call: пишет [method, путь, параметры, тело] и отвечает answer(номер запроса, путь)
function recorder(answer = () => ({ status: 200, text: EMPTY })) {
  const requests = [];
  const io = {
    async call(method, path, body) {
      assert.equal(typeof path, 'string');
      assert.ok(path.startsWith('/api/'), path);
      const url = new URL(path, 'http://crm.test');
      requests.push([method, url.pathname, [...url.searchParams], body ?? null]);
      return answer(requests.length, url);
    },
  };
  return { io, requests };
}
const text = result => result.content[0].text;

test('28 прежних инструментов совпадают со снимком, шесть новых — только в tools.js (SERVER_ONLY)', () => {
  // снимок снят с Python 0.5.0; с добавлением звонков (get_lead with=communications) — node scripts/mcp-snapshot.mjs
  assert.match(fixture.source, /^(mcp\/today_crm_mcp\.py 0\.5\.0 [0-9a-f]+|server\/mcp\/tools\.js)$/);
  assert.deepEqual(toolList(PYTHON_TOOLS), fixture.tools);
  assert.equal(PYTHON_TOOLS.length, 28);
  assert.deepEqual(SERVER_ONLY, [
    'import_preview',
    'import_apply',
    'import_help',
    'copy_pipeline',
    'copy_leads',
    'list_communications',
  ]);
  assert.deepEqual(
    TOOLS.map(t => t.name),
    [...PYTHON_TOOLS.map(t => t.name), ...SERVER_ONLY],
  );
  assert.deepEqual(
    PYTHON_TOOLS.filter(t => t.write).map(t => t.name),
    ['move_lead_stage', 'add_task', 'complete_task', 'add_note'],
  );
  for (const tool of TOOLS) {
    assert.ok(tool.routes.length > 0, tool.name);
    assert.equal(typeof tool.run, 'function', tool.name);
  }
  // список по части инструментов — для роли
  assert.deepEqual(
    toolList(TOOLS.slice(0, 2)).map(t => t.name),
    ['get_account', 'list_users'],
  );
});

test('каждый пример строит те же запросы, что Python', async () => {
  for (const { tool, args, requests } of fixture.calls) {
    const rec = recorder();
    const result = await runTool(tool, structuredClone(args), rec.io);
    assert.equal(result.isError, false, `${tool} ${JSON.stringify(args)}: ${text(result)}`);
    assert.deepEqual(rec.requests, requests, `${tool} ${JSON.stringify(args)}`);
  }
});

test('примеры покрывают каждое свойство каждой схемы', () => {
  for (const tool of fixture.tools) {
    const used = new Set(fixture.calls.filter(c => c.tool === tool.name).flatMap(c => Object.keys(c.args)));
    assert.ok(
      fixture.calls.some(c => c.tool === tool.name),
      `нет примера для ${tool.name}`,
    );
    for (const prop of Object.keys(tool.inputSchema.properties))
      assert.ok(used.has(prop), `${tool.name}: нет примера со свойством ${prop}`);
  }
});

test('каждый запрос инструмента попадает в один из его routes', async () => {
  const declared = new Set(
    JSON.parse(readFileSync(new URL('./access-declarations.json', import.meta.url), 'utf8')).map(
      line => line.split(' → ')[0],
    ),
  );
  for (const tool of TOOLS)
    for (const route of tool.routes) assert.ok(declared.has(route), `${tool.name}: маршрута ${route} нет в CRM`);
  for (const { tool, requests } of fixture.calls) {
    const { routes } = TOOLS.find(t => t.name === tool);
    for (const [method, path] of requests) {
      const hit = routes.some(route => {
        const [m, template] = route.split(' ');
        return m === method && match(template)(path) !== false;
      });
      assert.ok(hit, `${tool}: ${method} ${path} не входит в ${routes.join(', ')}`);
    }
  }
  // запрос мимо своих маршрутов (значение аргумента попало в путь) не уходит
  for (const entity of ['users', '../users', 'leads/1/notes?x=', 'leads%2F1']) {
    const rec = recorder();
    const result = await runTool('list_notes', { entity }, rec.io, {});
    assert.equal(result.isError, true, entity);
    assert.match(text(result), /^Ошибка: /);
    assert.deepEqual(rec.requests, [], entity);
  }
});

test('all_pages: идёт по next до 200 страниц', async () => {
  assert.equal(MAX_PAGES, 200);
  const rec = recorder(n => ({
    status: 200,
    text: JSON.stringify({ _embedded: { leads: [{ id: n }] }, _links: { next: { href: 'x' } } }),
  }));
  const result = await runTool('list_leads', { all_pages: true }, rec.io, {});
  assert.equal(result.isError, false);
  assert.equal(rec.requests.length, 200);
  assert.deepEqual(rec.requests[0][2], [['page', '1']]);
  assert.deepEqual(rec.requests[199][2], [['page', '200']]);
  const data = JSON.parse(text(result));
  assert.equal(data._total_items, 200);
  assert.equal(data._truncated, true);
  assert.equal(data._note, 'забрано 200 страниц, записей больше: сузьте фильтр или считайте через aggregate');
  assert.equal(data._embedded.leads.length, 200);
  // без next — одна страница и без _truncated; у тегов свой предел страницы
  const one = recorder(() => ({ status: 200, text: '{"_embedded":{"tags":[{"name":"vip"}]},"_links":{}}' }));
  const tags = JSON.parse(text(await runTool('list_tags', {}, one.io, {})));
  assert.deepEqual(tags, { _total_items: 1, _embedded: { tags: [{ name: 'vip' }] } });
  assert.deepEqual(one.requests[0][2], [
    ['limit', '250'],
    ['page', '1'],
  ]);
});

test('all_pages: больше 4 МБ — _truncated и пояснение', async () => {
  assert.equal(MAX_BYTES, 4 * 1024 * 1024);
  const filler = 'я'.repeat(500_000); // 1 000 000 байт UTF-8
  const rec = recorder(n => ({
    status: 200,
    text: JSON.stringify({ _embedded: { leads: [{ id: n, name: filler }] }, _links: { next: { href: 'x' } } }),
  }));
  const result = await runTool('list_leads', { all_pages: true }, rec.io, {});
  assert.equal(result.isError, false);
  assert.equal(rec.requests.length, 5);
  const data = JSON.parse(text(result));
  assert.equal(data._truncated, true);
  assert.match(data._note, /4 МБ/);
  assert.match(data._note, /сузьте фильтр или считайте через aggregate/);
  // страница, на которой ответ перешёл предел, не входит: ответ не больше 4 МБ
  assert.deepEqual(
    data._embedded.leads.map(l => l.id),
    [1, 2, 3, 4],
  );
  assert.equal(data._total_items, 4);
  assert.ok(Buffer.byteLength(text(result)) <= MAX_BYTES + 1024);
});

test('all_pages: страница 2 ответила 401 — isError «today CRM ответила 401: …», собранные страницы не отдаются', async () => {
  const rec = recorder(n =>
    n === 1
      ? { status: 200, text: JSON.stringify({ _embedded: { leads: [{ id: 1 }] }, _links: { next: { href: 'x' } } }) }
      : { status: 401, text: '{"error":"Нужен действующий ключ API"}' },
  );
  const result = await runTool('list_leads', { all_pages: true }, rec.io, {});
  assert.equal(result.isError, true);
  assert.equal(text(result), 'Ошибка: today CRM ответила 401: {"error":"Нужен действующий ключ API"}');
  assert.equal(rec.requests.length, 2);
  assert.doesNotMatch(text(result), /"id":1/);
});

test('all_pages: вышел общий срок вызова — собранное с _truncated; на первой странице — isError', async () => {
  const late = () => Object.assign(new Error('Запрос занял слишком много времени'), { code: TIME_UP });
  const page = n => ({
    status: 200,
    text: JSON.stringify({ _embedded: { leads: [{ id: n }] }, _links: { next: { href: 'x' } } }),
  });
  const io = failAt => ({
    requests: 0,
    async call() {
      if (++this.requests === failAt) throw late();
      return page(this.requests);
    },
  });
  const partial = await runTool('list_leads', { all_pages: true }, io(3));
  assert.equal(partial.isError, false, text(partial));
  const data = JSON.parse(text(partial));
  assert.equal(data._truncated, true);
  assert.equal(data._total_items, 2);
  assert.deepEqual(
    data._embedded.leads.map(l => l.id),
    [1, 2],
  );
  assert.match(data._note, /время вызова вышло/);
  const first = await runTool('list_leads', { all_pages: true }, io(1));
  assert.deepEqual([first.isError, text(first)], [true, 'Ошибка: Запрос занял слишком много времени']);
  const single = await runTool('get_lead', { lead_id: 1 }, io(1));
  assert.deepEqual([single.isError, text(single)], [true, 'Ошибка: Запрос занял слишком много времени']);
});

test('all_pages: страница не ответила за 60 с — собранное с _truncated и своей пометкой, не «время вызова вышло»', async () => {
  const slow = () => Object.assign(new Error('CRM не ответила на запрос за 60 секунд'), { code: PAGE_TIME_UP });
  const page = n => ({
    status: 200,
    text: JSON.stringify({ _embedded: { leads: [{ id: n }] }, _links: { next: { href: 'x' } } }),
  });
  const io = {
    requests: 0,
    async call() {
      if (++this.requests === 3) throw slow();
      return page(this.requests);
    },
  };
  const result = await runTool('list_leads', { all_pages: true }, io);
  assert.equal(result.isError, false, text(result));
  const data = JSON.parse(text(result));
  assert.equal(data._truncated, true);
  assert.equal(data._total_items, 2);
  assert.match(data._note, /страница 3 не ответила за 60 с/);
  assert.doesNotMatch(data._note, /время вызова вышло/);
});

test('тексты ошибок: чтение 404 — «today CRM ответила 404: …»; запись 403 — «Нет прав: …», 404 — «Не найдено или нет доступа», 401 — «Ключ не действует: …»', async () => {
  const run = async (name, args, status, body) => {
    const rec = recorder(() => ({ status, text: body }));
    const result = await runTool(name, args, rec.io, {});
    assert.equal(result.isError, true, name);
    return text(result);
  };
  assert.equal(
    await run('get_lead', { lead_id: 5 }, 404, '{"error":"Не найдено"}'),
    'Ошибка: today CRM ответила 404: {"error":"Не найдено"}',
  );
  const deny = '{"error":"Нет прав на это действие"}';
  assert.equal(
    await run('add_note', { lead_id: 5, text: 'x' }, 403, deny),
    'Ошибка: Нет прав: Нет прав на это действие',
  );
  assert.equal(await run('complete_task', { task_id: 7 }, 404, deny), 'Ошибка: Не найдено или нет доступа');
  assert.equal(
    await run('move_lead_stage', { lead_id: 5, status_id: 2 }, 401, '{"error":"Ключ отозван"}'),
    'Ошибка: Ключ не действует: Ключ отозван',
  );
  assert.equal(
    await run('add_task', { text: 'x', complete_till: 1 }, 500, 'сбой'),
    'Ошибка: today CRM ответила 500: сбой',
  );
  // тело ошибки — до 300 байт
  const long = await run('list_users', {}, 503, 'ы'.repeat(400));
  assert.equal(long, 'Ошибка: today CRM ответила 503: ' + 'ы'.repeat(150));
});

// звонки и переписка («Звонки и переписка»): один GET /api/v4/today/communications, фильтр по одной записи или
// за период; чужая или несуществующая запись — «Не найдено или нет доступа», отказ права — как у прежних чтений
test('list_communications: запрос к /api/v4/today/communications, ошибки маршрута', async () => {
  const rec = recorder();
  const cases = [
    [{ lead_id: 5 }, [['filter[lead_id]', '5']]],
    [
      { contact_id: '7', kind: 'call', before_id: 120, cursor: 'c1.x2', limit: 20 },
      [
        ['filter[contact_id]', '7'],
        ['filter[kind]', 'call'],
        ['before_id', '120'],
        ['cursor', 'c1.x2'],
        ['limit', '20'],
      ],
    ],
    [{ unsorted_id: 3 }, [['filter[unsorted_id]', '3']]],
    [
      { date_from: '2026-12-01', date_to: 1796158800 },
      [
        ['filter[created_at][from]', '1796072400'],
        ['filter[created_at][to]', '1796158800'],
      ],
    ],
  ];
  for (const [args] of cases) {
    const result = await runTool('list_communications', args, rec.io);
    assert.equal(result.isError, false, text(result));
  }
  assert.deepEqual(
    rec.requests,
    cases.map(([, params]) => ['GET', '/api/v4/today/communications', params, null]),
  );
  const fail = async (args, status, body) => {
    const r = recorder(() => ({ status, text: body }));
    const result = await runTool('list_communications', args, r.io);
    assert.equal(result.isError, true);
    return [text(result), r.requests.length];
  };
  assert.deepEqual(await fail({ lead_id: 5 }, 404, '{"error":"Сделка не найдена"}'), [
    'Ошибка: Не найдено или нет доступа',
    1,
  ]);
  assert.deepEqual(await fail({ lead_id: 5 }, 403, '{"error":"Нет прав"}'), [
    'Ошибка: today CRM ответила 403: {"error":"Нет прав"}',
    1,
  ]);
  // ошибки в аргументах — без запроса
  assert.deepEqual(await fail({ lead_id: 1, unsorted_id: 2 }, 200, '{}'), [
    'Ошибка: Укажите что-то одно: lead_id, contact_id или unsorted_id',
    0,
  ]);
  assert.deepEqual(await fail({ kind: 'call' }, 200, '{}'), [
    'Ошибка: Укажите lead_id, contact_id, unsorted_id или date_from',
    0,
  ]);
  assert.deepEqual(await fail({ lead_id: 'x' }, 200, '{}'), ['Ошибка: lead_id: нужно целое число', 0]);
  // переписка сделки — в get_lead через with; в списке сделок её нет (30 строк на каждую из 250 сделок)
  const withOf = name => TOOLS.find(t => t.name === name).properties.with.items.enum;
  assert.ok(withOf('get_lead').includes('communications'));
  assert.ok(!withOf('list_leads').includes('communications'));
});

test('неверная дата и нет обязательного номера — isError с текстом, без запросов', async () => {
  const cases = [
    ['list_leads', { created_from: 'вчера' }, 'Ошибка: не понял дату: вчера'],
    ['move_lead_stage', { status_id: 3 }, 'Ошибка: lead_id: нужен номер записи'],
    ['move_lead_stage', { lead_id: 5, status_id: true }, 'Ошибка: status_id: нужен номер записи'],
    ['add_task', { text: '  ', complete_till: '2026-12-01' }, 'Ошибка: text: нужен текст задачи'],
    ['add_task', { text: 'Позвонить' }, 'Ошибка: complete_till: нужен срок задачи'],
    [
      'add_task',
      { text: 'Позвонить', complete_till: '2026-12-01', lead_id: -1 },
      'Ошибка: lead_id: нужен номер записи',
    ],
    ['add_note', { lead_id: 5, text: '' }, 'Ошибка: text: нужен текст примечания'],
    ['complete_task', { task_id: '7' }, 'Ошибка: task_id: нужен номер записи'],
    ['get_pipeline', {}, 'Ошибка: pipeline_id: нужно значение'],
    ['get_lead', { lead_id: 'abc' }, 'Ошибка: lead_id: нужно целое число'],
    ['search', {}, 'Ошибка: query: нужно значение'],
  ];
  for (const [name, args, message] of cases) {
    const rec = recorder();
    const result = await runTool(name, args, rec.io, {});
    assert.deepEqual(result, { content: [{ type: 'text', text: message }], isError: true }, name);
    assert.deepEqual(rec.requests, [], name);
  }
});

test('ответ 204 — пустой результат; неизвестный инструмент — ошибка JSON-RPC −32602', async () => {
  const rec = recorder(() => ({ status: 204, text: '' }));
  const result = await runTool('complete_task', { task_id: 7 }, rec.io, {});
  assert.deepEqual(result, { content: [{ type: 'text', text: '{"_embedded":{},"empty":true}' }], isError: false });
  await assert.rejects(
    runTool('drop_database', {}, recorder().io, {}),
    error => error instanceof RpcError && error.code === -32602 && error.message === 'Нет инструмента drop_database',
  );
  // запись отдаёт ответ маршрута как есть
  const made = recorder(() => ({ status: 201, text: '{"id":42}' }));
  assert.equal(text(await runTool('add_task', { text: 'x', complete_till: 1 }, made.io, {})), '{"id":42}');
});

test('unix: форматы Python, время по Москве', () => {
  const cases = [
    ['2026-11-01', 1793480400],
    ['2026-11-30 18:30', 1796052600],
    ['2026-11-15 09:05:07', 1794722707],
    ['01.12.2026', 1796072400],
    ['1.12.2026', 1796072400],
    ['2026-1-5', 1767560400],
    ['2026-01-05 7:5', 1767585900],
    [' 2026-03-01 ', 1772312400],
    ['1764547200', 1764547200],
    [1764547200, 1764547200],
    [1.9, 1],
    [true, 1],
    ['', null],
    [null, null],
    [undefined, null],
  ];
  for (const [value, want] of cases) assert.equal(unix(value), want, String(value));
  for (const bad of ['2026-02-30', 'вчера', '2026-11-01T10:00', '2026-11-01 24:00', '2026-11-01 23:59:60'])
    assert.throws(() => unix(bad), { message: `не понял дату: ${bad}` }, bad);
});

// финальная проверка: номер записи — только точное целое (1e300 не уходит в путь как «1e+300»), entity — только из
// перечня схемы (значение не подставляется в путь запроса как есть)
test('номера — безопасные целые; entity — только из перечня схемы', async () => {
  const cases = [
    ['get_lead', { lead_id: 1e300 }, 'Ошибка: lead_id: нужно целое число'],
    ['get_lead', { lead_id: 2 ** 53 }, 'Ошибка: lead_id: нужно целое число'],
    ['get_lead', { lead_id: '99999999999999999999' }, 'Ошибка: lead_id: нужно целое число'],
    ['get_pipeline', { pipeline_id: -1e20 }, 'Ошибка: pipeline_id: нужно целое число'],
    ['stage_times', { pipeline_id: Infinity }, 'Ошибка: pipeline_id: нужно целое число'],
    ['aggregate', { entity: 'leads', tz_offset: 1e21 }, 'Ошибка: tz_offset: нужно целое число'],
    ['list_notes', { entity: 'users' }, 'Ошибка: entity: одно из leads, contacts, companies'],
    ['list_notes', { entity: 'leads/../users' }, 'Ошибка: entity: одно из leads, contacts, companies'],
    ['list_tags', { entity: ['leads'] }, 'Ошибка: entity: одно из leads, contacts, companies'],
    ['list_custom_fields', { entity: 'tasks' }, 'Ошибка: entity: одно из leads, contacts, companies'],
    ['list_events', { entity: 'contact' }, 'Ошибка: entity: одно из lead'],
    ['aggregate', { entity: 'users' }, 'Ошибка: entity: одно из leads, tasks, contacts, companies, unsorted'],
  ];
  for (const [name, args, message] of cases) {
    const rec = recorder();
    const result = await runTool(name, args, rec.io);
    assert.deepEqual(result, { content: [{ type: 'text', text: message }], isError: true }, `${name} ${args}`);
    assert.deepEqual(rec.requests, [], name);
  }
  // точные целые и дробные (усекаются, как int() в Python) проходят; entity без значения — по умолчанию
  for (const [name, args] of [
    ['get_lead', { lead_id: 2 ** 53 - 1 }],
    ['get_lead', { lead_id: '12' }],
    ['get_pipeline', { pipeline_id: 3.7 }],
    ['list_notes', { entity: null }],
    ['list_notes', {}],
    ['list_tags', { entity: 'companies' }],
  ]) {
    const rec = recorder();
    const result = await runTool(name, args, rec.io);
    assert.equal(result.isError, false, `${name} ${JSON.stringify(args)}: ${text(result)}`);
  }
});

// Ruling 7: all_pages держит страницы в памяти сервера, поэтому сборов разом на весь сервер — не больше 4. Пятый —
// ошибка инструмента «Подождите…»; место освобождается при любом исходе: ответ, ошибка, отмена клиентом, срок
test('all_pages: не больше 4 сборов разом на весь сервер, место освобождается всегда', async () => {
  const BUSY = 'Ошибка: Подождите: CRM уже собирает много данных, попробуйте через минуту';
  // io, который держит каждую страницу, пока тест её не отпустит
  const held = [];
  const holding = {
    call: () =>
      new Promise((resolve, reject) => {
        held.push({ resolve, reject });
      }),
  };
  const quick = recorder();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const running = [1, 2, 3, 4].map(() => runTool('list_leads', { all_pages: true }, holding));
  await tick();
  assert.equal(held.length, 4);
  // пятый сбор — по любому инструменту, у list_users all_pages по умолчанию
  for (const [name, args] of [
    ['list_leads', { all_pages: true }],
    ['list_tasks', { all_pages: true }],
    ['list_users', {}],
    ['list_tags', {}],
  ])
    assert.deepEqual(await runTool(name, args, quick.io), { content: [{ type: 'text', text: BUSY }], isError: true });
  assert.deepEqual(quick.requests, []);
  // одна страница без all_pages не ждёт
  assert.equal((await runTool('list_leads', { limit: 5 }, quick.io)).isError, false);
  // каждый исход освобождает место: после него новый сбор проходит
  const outcomes = [
    h => h.resolve({ status: 200, text: EMPTY }),
    h => h.reject(new Error('внутренний запрос отменён: клиент закрыл соединение')),
    h => h.reject(Object.assign(new Error('Запрос занял слишком много времени'), { code: TIME_UP })),
    h => h.resolve({ status: 401, text: '{"error":"Ключ не действует"}' }),
  ];
  for (const [i, outcome] of outcomes.entries()) {
    outcome(held[i]);
    await running[i];
    const next = recorder();
    const r = await runTool('list_leads', { all_pages: true }, next.io);
    assert.equal(r.isError, false, `исход ${i}: ${text(r)}`);
  }
  // все отпущены: снова четыре разом
  const again = [1, 2, 3, 4].map(() => runTool('list_leads', { all_pages: true }, holding));
  await tick();
  assert.equal(held.length, 8);
  assert.equal(text(await runTool('list_leads', { all_pages: true }, quick.io)), BUSY);
  for (const h of held.slice(4)) h.resolve({ status: 200, text: EMPTY });
  await Promise.all(again);
});
