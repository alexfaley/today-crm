/* global process, fetch, Buffer */
// Общая обвязка тестов API: один сервер на временной базе на файл, у каждого участника свой набор кук.
// Тесты файла создают собственные записи с уникальными именами и не зависят от порядка запуска.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

export const ADMIN_LOGIN = { email: 'owner@example.test', password: 'owner-passphrase-1' };
export const MEMBER_PASSWORD = 'member-passphrase-1';

// метка из случайных букв: поиск режет слова на буквы и цифры и допускает близкие написания,
// поэтому метки, различающиеся парой символов, дали бы случайные совпадения между тестами
export const uniqueToken = () =>
  Array.from({ length: 14 }, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 26)]).join('');
export const uniq = word => `${word} ${uniqueToken()}`;

export function hasId(list, id) {
  return list.some(entry => entry.id === id);
}
export function expectFields(actual, expected) {
  for (const [field, value] of Object.entries(expected)) {
    assert.deepStrictEqual(actual[field], value, `поле ${field}`);
  }
}
export const peek = (conn, sql, ...params) => conn.prepare(sql).get(...params);

// Сервер CRM на временной базе для файла тестов, который сам проходит /setup и сам ходит под разными сотрудниками.
// env — настройки до запуска сервера. Возвращает модуль сервера (app, db, …), адрес /api и close(): закрывает
// соединения, сервер и базу, стирает папку; close можно звать сколько угодно раз, после файла он зовётся сам.
export async function openServer(prefix, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), `today-crm-${prefix}-`));
  Object.assign(process.env, {
    DATABASE_PATH: join(dir, 'crm.db'),
    UPLOAD_DIR: join(dir, 'uploads'),
    NODE_ENV: 'test',
    ...env,
  });
  const crm = await import('../server/index.js');
  const listener = await new Promise(ready => {
    const opened = crm.app.listen(0, '127.0.0.1', () => ready(opened));
  });
  let closing;
  const close = () =>
    (closing ??= (async () => {
      listener.closeAllConnections();
      await new Promise(done => listener.close(done));
      if (crm.db.open) crm.db.close();
      rmSync(dir, { recursive: true, force: true });
    })());
  after(close);
  return { ...crm, dir, server: listener, base: `http://127.0.0.1:${listener.address().port}/api`, close };
}

// Запросы одной кукой, как из одного окна браузера: вход другого сотрудника меняет куку для следующих запросов.
// call(path, method, body, status = 200, headers) проверяет статус и возвращает разобранный JSON (пустой или не JSON —
// null). Тело-буфер уходит как есть (тип — в headers), остальное — JSON. lenient: без status годится любой ответ 2xx;
// status === null — без проверки.
// call.full(…) — то же, но ответ целиком: { status, data, total (X-Total-Count), next (X-Next-Offset) }.
// call.send(path, init) — запрос без проверки, ответ fetch как есть; call.cookie — текущая кука (можно менять).
export function cookieClient(base, { lenient = false } = {}) {
  const session = { cookie: '' };
  const send = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const reply = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(session.cookie ? { Cookie: session.cookie } : {}),
        ...headers,
      },
      body: body == null || body instanceof Uint8Array ? (body ?? undefined) : JSON.stringify(body),
    });
    const issued = reply.headers.get('set-cookie');
    if (issued) session.cookie = issued.split(';')[0];
    return reply;
  };
  const full = async (path, method = 'GET', body, status = lenient ? undefined : 200, headers = {}) => {
    const reply = await send(path, { method, body, headers });
    const text = await reply.text();
    const what = `${method} ${path}: ${reply.status} ${text.slice(0, 500)}`;
    if (status === undefined) assert.ok(reply.ok, what);
    else if (status !== null) assert.equal(reply.status, status, what);
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // пустой ответ или не JSON
    }
    const total = Number(reply.headers.get('X-Total-Count'));
    return { status: reply.status, data, total, next: reply.headers.get('X-Next-Offset') };
  };
  const call = async (...args) => (await full(...args)).data;
  call.full = full;
  call.send = send;
  Object.defineProperty(call, 'cookie', {
    get: () => session.cookie,
    set: value => {
      session.cookie = value;
    },
  });
  return call;
}

export async function startApi(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `today-crm-${prefix}-`));
  Object.assign(process.env, {
    DATABASE_PATH: join(dir, 'crm.db'),
    UPLOAD_DIR: join(dir, 'uploads'),
    NODE_ENV: 'test',
  });
  const { app, db } = await import('../server/index.js');
  const { roleForOld } = await import('../server/access/migrate.js');
  const server = await new Promise(done => {
    const listener = app.listen(0, '127.0.0.1', () => done(listener));
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/api`;
  after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    try {
      db.close();
    } catch {
      // база уже закрыта самим тестом
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // клиент со своим набором кук: статус ответа проверяется в каждом вызове
  const newClient = () => {
    let cookie = '';
    const raw = (path, init = {}) =>
      fetch(base + path, { ...init, headers: { ...(cookie ? { Cookie: cookie } : {}), ...init.headers } });
    const request = async (path, method = 'GET', body, status = 200) => {
      const reply = await raw(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.strictEqual(reply.status, status, `${method} ${path}`);
      const fresh = reply.headers.get('set-cookie');
      if (fresh) [cookie] = fresh.split(';');
      const isJson = (reply.headers.get('content-type') || '').includes('application/json');
      return isJson ? reply.json() : reply.text();
    };
    return {
      raw,
      request,
      get: (path, status) => request(path, 'GET', undefined, status),
      post: (path, body, status) => request(path, 'POST', body, status),
      put: (path, body, status) => request(path, 'PUT', body, status),
      patch: (path, body, status) => request(path, 'PATCH', body, status),
      del: (path, body, status) => request(path, 'DELETE', body, status),
      logIn: account => request('/login', 'POST', account),
    };
  };

  const admin = newClient();
  const owner = await admin.post('/setup', { name: 'Owner', ...ADMIN_LOGIN });
  const [pipeline] = await admin.get('/pipelines');
  const stages = await admin.get(`/stages?pipeline_id=${pipeline.id}`);
  const lostStage = stages.find(stage => stage.kind === 'lost');

  // сотрудник с ролью по старому описанию прав; возвращает запись, клиента и данные входа
  async function addMember(name, rights = { role: 'member' }) {
    const credentials = { email: `${uniq('m').replace(/\s/g, '')}@example.test`, password: MEMBER_PASSWORD };
    const user = await admin.post('/users', { name, ...credentials, role_id: roleForOld(db, rights) }, 201);
    const client = newClient();
    await client.logIn(credentials);
    return { user, client, credentials };
  }
  const setRights = (user, rights) => admin.patch(`/users/${user.id}`, { role_id: roleForOld(db, rights) });

  // отдельная воронка: тесты, которые двигают или переименовывают этапы, не задевают общую
  async function addPipeline(name = uniq('Воронка')) {
    const created = await admin.post('/pipelines', { name }, 201);
    return { pipeline: created, stages: await admin.get(`/stages?pipeline_id=${created.id}`) };
  }
  const uploadFile = (client, kind, id, filename, type, content) =>
    client.raw(`/attachments/${kind}/${id}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(filename),
        'x-file-type': type,
      },
      body: Buffer.from(content),
    });

  return {
    db,
    base,
    admin,
    owner,
    pipeline,
    stages,
    lostStage,
    newClient,
    addMember,
    setRights,
    addPipeline,
    roleForOld,
    uploadFile,
  };
}
