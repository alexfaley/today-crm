// Одиночный профиль CRM на вымышленной базе scripts/seed-scale.mjs.
// Отдельная сетевая среда с одним loopback и подменными учётными записями обязательна.
import { networkInterfaces } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { ACTIONS, pickAction } from './actions.mjs';
import { summarize, percentile } from './stats.mjs';

if (
  Object.values(networkInterfaces())
    .flat()
    .some(item => !item.internal)
)
  throw Error('Нужна изолированная сеть');
const base = 'http://127.0.0.1:3001';
const post = (path, body, cookie = '') =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: base },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
  });
const login = await post('/api/login', { email: 'load01@load.test', password: 'load-test-only' });
if (!login.ok) throw Error('Нужна вымышленная база');
const me = await login.json();
const cookie = login.headers.get('set-cookie').split(';')[0];
const get = path => fetch(base + path, { headers: { cookie }, redirect: 'error', signal: AbortSignal.timeout(8000) });
const pipelines = (await (await get('/api/pipelines')).json())
  .filter(p => p.name.startsWith('Демо: большая база'))
  .map(p => p.id);
if (pipelines.length !== 5) throw Error('Нужны пять вымышленных воронок');
const stages = {};
for (const id of pipelines)
  stages[id] = (await (await get('/api/stages?pipeline_id=' + id)).json())
    .filter(s => s.kind === 'active')
    .map(s => s.id);
const samples = [];
const u = {
  id: me.id,
  stages,
  pipelines,
  pipeline: pipelines[0],
  reports: true,
  tasks: [],
  deals: [],
  call: async (action, path, method = 'GET', body) => {
    const t = performance.now();
    const r =
      method === 'GET'
        ? await get(path)
        : await fetch(base + path, {
            method,
            headers: { 'content-type': 'application/json', cookie, origin: base },
            body: JSON.stringify(body),
            redirect: 'error',
            signal: AbortSignal.timeout(8000),
          });
    const data = await r.json();
    samples.push({ action, ms: performance.now() - t, status: r.status, error: r.ok ? '' : data.error });
    return r.ok ? data : null;
  },
};
let state = 1002;
const rnd = () => {
  state = (state * 1664525 + 1013904223) >>> 0;
  return state / 4294967296;
};
await ACTIONS[0].run(u, rnd);
if (!u.deals.length) throw Error('Нет вымышленных сделок');
samples.length = 0;
if (!(await post('/api/_load/reset', {}, cookie)).ok) throw Error('Нужен LOAD_METRICS');
const start = performance.now();
for (let i = 0; i < 180; i++) {
  await pickAction(rnd).run(u, rnd);
  await sleep(250);
}
const seconds = (performance.now() - start) / 1000;
const server = await (await get('/api/_load/metrics')).json();
const times = samples.filter(s => s.status < 400).map(s => s.ms);
console.log(
  JSON.stringify({
    seconds,
    requests: samples.length,
    ok: times.length,
    p95: percentile(times, 95),
    summary: summarize(samples),
    server,
  }),
);
