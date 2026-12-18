#!/usr/bin/env node
// today CRM: нагрузочный тест. N виртуальных менеджеров входят под load01…loadNN@load.test
// (база из scripts/seed-scale.mjs) и работают как люди, с паузами «на подумать». Без сторонних пакетов.
//   node scripts/load/run.mjs --base http://127.0.0.1:3001 --users 50 --heavy 1 --minutes 10 --warmup 2 --out r.json
// --heavy 1: load01 (администратор) по кругу строит тяжёлые отчёты и выгрузку, остальные работают как обычно.
// Итог: сводка по действиям (p50/p95/p99, ошибки) и снимок /api/_load/metrics сервера (нужен LOAD_METRICS=1).
// --chat 1: ещё сценарий окна чата (scripts/load/chat.mjs): у каждого менеджера ждущий запрос и окно чата, мостик шлёт
// --chat-rate сообщений в секунду (20), пятеро слушают записи с местного сервиса (--media-host, у сервера
// TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS). Время chat_wait — время ожидания события (до 25 с), а не скорость ответа.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ACTIONS, HEAVY, pickAction } from './actions.mjs';
import { summarize } from './stats.mjs';
import { startChat } from './chat.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeRnd(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

async function login(base, n, password) {
  const email = `load${String(n).padStart(2, '0')}@load.test`;
  const r = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!r.ok) throw new Error(`${email}: вход не удался (${r.status})`);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const me = await r.json();
  return { id: me.id, cookie };
}

function makeUser(base, session, samples, recording) {
  const u = { id: session.id, deals: [], tasks: [], pipelines: [], stages: {}, pipeline: null };
  u.call = async (action, path, method = 'GET', body) => {
    const t0 = performance.now();
    let status,
      error = '',
      data = null;
    try {
      const r = await fetch(base + path, {
        method,
        headers: {
          Cookie: session.cookie,
          ...(body ? { 'Content-Type': 'application/json', Origin: base } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      status = r.status;
      const text = await r.text();
      if (r.ok && r.headers.get('content-type')?.includes('json')) data = JSON.parse(text);
      // текст ошибки — в сводку: по числу 4xx не понять, что сломалось
      else if (!r.ok)
        error = (() => {
          try {
            return JSON.parse(text).error || '';
          } catch {
            return text;
          }
        })().slice(0, 100);
    } catch (e) {
      status = 0;
      error = String(e?.message || e).slice(0, 100);
    }
    if (recording()) samples.push({ action, ms: performance.now() - t0, status, error });
    // подготовка (воронки, этапы, права) 429 пережидает: без неё менеджер брал чужие воронки и получал 404
    // «Воронка не найдена» на доске
    if (action === 'setup' && status === 429) {
      await sleep(1000);
      return u.call(action, path, method, body);
    }
    return data;
  };
  return u;
}

export async function runLoad({
  base,
  users = 5,
  heavy = 0,
  minutes = 10,
  warmup = 2,
  think = [1000, 5000],
  password = process.env.LOAD_PASSWORD || 'load-test-only',
  chat = 0,
  chatRate = 20,
  mediaHost = '127.0.0.1',
  mediaPort = 0,
}) {
  const samples = [];
  const startAt = Date.now() + warmup * 60000;
  const endAt = startAt + minutes * 60000;
  const recording = () => Date.now() >= startAt;
  const sessions = [];
  for (let n = 1; n <= users; n++) sessions.push(await login(base, n, password));
  const admin = makeUser(base, sessions[0], samples, () => false);
  const pipelines = (await admin.call('setup', '/api/pipelines')) || [];
  const pipelineIds = (Array.isArray(pipelines) ? pipelines : (pipelines.items ?? []))
    .filter(p => !p.is_archive && !p.archived_at)
    .map(p => p.id);
  const stages = {};
  for (const id of pipelineIds) {
    const list = (await admin.call('setup', `/api/stages?pipeline_id=${id}`)) || [];
    stages[id] = list.filter(s => s.kind === 'active').map(s => s.id);
  }
  await admin.call('setup', '/api/_load/reset', 'POST', {});

  const worker = async (session, index) => {
    const rnd = makeRnd(1000 + index);
    const u = makeUser(base, session, samples, recording);
    // воронки, этапы и права — своей сессией: с ролями менеджер видит только назначенные воронки, а список
    // администратора давал 404 «Воронка не найдена» на доске и 403 на отчётах
    const own = makeUser(base, session, samples, () => false);
    const me = (await own.call('setup', '/api/me')) || {};
    const rights = me.rights || me.auth?.rights || [];
    u.reports = ['reports.ceo', 'reports.rop', 'reports.control'].some(code => rights.includes(code));
    const mine = (await own.call('setup', '/api/pipelines')) || [];
    u.pipelines = (Array.isArray(mine) ? mine : (mine.items ?? []))
      .filter(p => !p.is_archive && !p.archived_at)
      .map(p => p.id);
    if (!u.pipelines.length) u.pipelines = pipelineIds;
    u.stages = {};
    for (const id of u.pipelines)
      u.stages[id] =
        stages[id] ??
        ((await own.call('setup', `/api/stages?pipeline_id=${id}`)) || [])
          .filter(s => s.kind === 'active')
          .map(s => s.id);
    u.pipeline = u.pipelines[index % u.pipelines.length];
    await ACTIONS[0].run(u, rnd);
    let k = 0;
    while (Date.now() < endAt) {
      if (heavy && index === 0) await HEAVY[k++ % HEAVY.length](u);
      else await pickAction(rnd).run(u, rnd);
      await sleep(think[0] + rnd() * (think[1] - think[0]));
    }
  };
  // окно чата, мостик и слушатели записей — рядом с обычной работой, теми же сессиями
  const chatRun = chat
    ? await startChat({
        base,
        admin: sessions[0],
        users: sessions.map(s => ({ cookie: s.cookie })),
        samples,
        recording,
        endAt,
        rate: chatRate,
        mediaHost,
        mediaPort,
      })
    : null;
  // приход в течение первых секунд, как утром, а не все разом в одну миллисекунду
  await Promise.all(
    sessions.map((s, i) =>
      sleep(Math.floor((i / sessions.length) * Math.min(5000, think[1]))).then(() => worker(s, i)),
    ),
  );
  await chatRun?.done;
  const server = await admin.call('setup', '/api/_load/metrics');
  return {
    at: new Date().toISOString(),
    options: { users, heavy, minutes, warmup, think, chat, chatRate },
    summary: summarize(samples),
    server,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = (name, def) => {
    const i = args.indexOf('--' + name);
    return i >= 0 ? args[i + 1] : def;
  };
  const result = await runLoad({
    base: opt('base', 'http://127.0.0.1:3001'),
    users: Number(opt('users', 5)),
    heavy: Number(opt('heavy', 0)),
    minutes: Number(opt('minutes', 10)),
    warmup: Number(opt('warmup', 2)),
    chat: Number(opt('chat', 0)),
    chatRate: Number(opt('chat-rate', 20)),
    mediaHost: opt('media-host', '127.0.0.1'),
    mediaPort: Number(opt('media-port', 0)),
  });
  const out = opt('out', null);
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
  for (const [action, s] of Object.entries(result.summary))
    console.log(
      `${action.padEnd(14)} n=${s.n} p50=${s.p50} p95=${s.p95} p99=${s.p99} 429=${s.s429} 503=${s.s503} 5xx=${s.s5xx} 4xx=${s.s4xx}`,
    );
  if (result.server) console.log(`сервер: rss ${result.server.rss_mb} МБ, задержка p99 ${result.server.lag?.p99} мс`);
}
