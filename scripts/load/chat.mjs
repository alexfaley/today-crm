// today CRM: сценарий окна чата для нагрузочного теста (описание —
// docs/dev/performance.md). Включается в scripts/load/run.mjs флагом --chat 1:
// - у каждого менеджера открыто окно чата одной своей сделки и один ждущий запрос GET /api/comms/wait (как вкладка
//   браузера); событие по открытой сделке — окно перечитывает последние 50 (chat_window); раз в ~30 с менеджер
//   открывает чат другой сделки (chat_open);
// - мостик шлёт 20 сообщений в секунду (POST /api/v1/messages), поровну двумя подключениями: у ключа подключения
//   своё ведро 10 в секунду (server/rate-limit.js), одно подключение на 20 в секунду получало бы 429 по замыслу.
//   429 мостик пережидает по Retry-After и повторяет, как настоящий;
// - пятеро (load01…load05) слушают записи звонков: CRM тянет запись потоком с местного «сервиса записей» (свой
//   http-сервер в этом процессе, 1 МБ со скоростью около 256 КБ/с, как плеер в браузере).
// Подключения заводит load01 через настройки (POST /api/integrations/links) — после прогона их можно удалить там же.
// Сервису записей CRM должна доверять: TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS=<--media-host> у сервера (только стенд).
import { createServer } from 'node:http';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const RECORDING_BYTES = 1024 * 1024;
const RECORDING_RATE = 256 * 1024; // байт в секунду
const WAIT_PACE_MS = 1000; // ждущий запрос вкладки — не чаще раза в секунду

// «сервис записей»: отдаёт запись кусками по 16 КБ с паузами, как сервис телефонии отдаёт файл плееру
function startMedia(port) {
  const chunk = Buffer.alloc(16 * 1024, 7);
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': RECORDING_BYTES });
    let sent = 0;
    const pump = () => {
      if (res.destroyed) return;
      if (sent >= RECORDING_BYTES) return res.end();
      sent += chunk.length;
      res.write(chunk);
      setTimeout(pump, (chunk.length / RECORDING_RATE) * 1000);
    };
    pump();
  });
  return new Promise(resolve => server.listen(port, '0.0.0.0', () => resolve(server)));
}

// запрос подготовки (подключения, звонки, доски): 429 пережидается — вход пятидесяти и подготовка run.mjs
// только что потратили ведро сотрудника
async function setupFetch(url, init) {
  for (;;) {
    const r = await fetch(url, init);
    if (r.status !== 429) return r;
    await sleep((Number(r.headers.get('Retry-After')) || 1) * 1000);
  }
}

// запрос с замером: samples — общий список прогона; ответ { status, data, retry }
async function timed(samples, recording, action, url, init = {}) {
  const t0 = performance.now();
  let status = 0,
    error = '',
    data = null,
    retry = null;
  try {
    const r = await fetch(url, init);
    status = r.status;
    retry = Number(r.headers.get('Retry-After')) || null;
    const text = await r.text();
    if (r.headers.get('content-type')?.includes('json')) data = JSON.parse(text);
    if (!r.ok) error = String(data?.error ?? text).slice(0, 100);
  } catch (e) {
    if (e?.name === 'AbortError') return { status: -1 };
    error = String(e?.message || e).slice(0, 100);
  }
  if (recording()) samples.push({ action, ms: performance.now() - t0, status, error });
  return { status, data, retry };
}

export async function startChat({
  base,
  admin,
  users,
  samples,
  recording,
  endAt,
  rate = 20,
  bridges = 2,
  listeners = 5,
  mediaHost = '127.0.0.1',
  mediaPort = 0,
}) {
  const json = (cookie, body) => ({
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify(body),
  });
  const media = await startMedia(mediaPort);
  const mediaUrl = `http://${mediaHost}:${media.address().port}/rec.mp3`;
  const stop = new AbortController();

  // подключения мостика: переписка (по одному на долю потока) и телефония (звонки с записью для слушателей)
  const pipelines = await (await setupFetch(base + '/api/pipelines', { headers: { Cookie: admin.cookie } })).json();
  const pipelineId = (Array.isArray(pipelines) ? pipelines : pipelines.items)[0].id;
  const link = async (kind, n) => {
    const r = await setupFetch(
      base + '/api/integrations/links',
      json(admin.cookie, {
        kind,
        name: `Нагрузка: ${kind === 'telephony' ? 'телефония' : 'мостик'} ${n} ${Date.now()}`,
        channels: kind === 'messaging' ? [{ code: 'whatsapp', title: 'WhatsApp' }] : [],
        url: 'https://bridge.load.test/hook',
        pipeline_id: pipelineId,
        missed_task: false,
      }),
    );
    if (r.status !== 201) throw new Error(`подключение для нагрузки: ${r.status} ${await r.text()}`);
    return (await r.json()).token;
  };
  const tokens = [];
  for (let n = 1; n <= bridges; n++) tokens.push(await link('messaging', n));
  const phoneToken = await link('telephony', 1);

  // сделки для мостика: открытые окна менеджеров и сделки с их досок
  const pool = new Set();
  const open = new Map(); // менеджер → открытая сделка
  const dealsOf = async user => {
    if (!user.pipeline) {
      const own = await (await setupFetch(base + '/api/pipelines', { headers: { Cookie: user.cookie } })).json();
      user.pipeline = (Array.isArray(own) ? own : own.items)[0]?.id;
    }
    const board = await (
      await setupFetch(`${base}/api/deals/board?pipeline_id=${user.pipeline}&per=50`, {
        headers: { Cookie: user.cookie },
      })
    ).json();
    return (board?.stages || []).flatMap(stage => (stage.items || []).map(deal => deal.id));
  };

  // звонки с записью для слушателей: у каждого — в сделке с его доски, иначе «только свои» получают 404
  // «Запись не найдена»
  const adminDeals = await dealsOf({ ...admin, pipeline: pipelineId });
  adminDeals.forEach(id => pool.add(id));
  const calls = [];
  for (let i = 0; i < listeners; i++) {
    const own = (await dealsOf(users[i % users.length]).catch(() => [])).concat(adminDeals);
    const r = await setupFetch(base + '/api/v1/calls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${phoneToken}` },
      body: JSON.stringify({
        external_id: `load-call-${Date.now()}-${i}`,
        direction: 'incoming',
        from: '+7 900 000-00-0' + i,
        status: 'answered',
        duration_sec: 60,
        recording_url: mediaUrl,
        deal_id: own[0],
      }),
    });
    if (r.status !== 201) throw new Error(`звонок с записью: ${r.status} ${await r.text()}`);
    calls.push((await r.json()).id);
  }

  // менеджер: окно чата и ждущий запрос
  const manager = async (user, index) => {
    let after = null,
      switchAt = 0,
      lastWait = 0;
    const deals = await dealsOf(user).catch(() => []);
    deals.slice(0, 50).forEach(id => pool.add(id));
    while (Date.now() < endAt) {
      if (Date.now() >= switchAt && deals.length) {
        const deal = deals[(index * 7 + Math.floor(Date.now() / 1000)) % deals.length];
        open.set(index, deal);
        switchAt = Date.now() + 25_000 + Math.random() * 10_000;
        await timed(samples, recording, 'chat_open', `${base}/api/deals/${deal}/communications?limit=50`, {
          headers: { Cookie: user.cookie },
        });
      }
      // вкладка спрашивает не чаще раза в секунду: события за секунду приходят одним ответом. Без паузы при 20
      // сообщениях в секунду администратор (видит всё) переспрашивал 20 раз в секунду и тратил своё ведро частоты
      await sleep(Math.max(0, lastWait + WAIT_PACE_MS - Date.now()));
      lastWait = Date.now();
      const query = after == null ? '' : `?after=${after}`;
      const r = await timed(samples, recording, 'chat_wait', `${base}/api/comms/wait${query}`, {
        headers: { Cookie: user.cookie },
        signal: stop.signal,
      });
      if (r.status === -1) break;
      if (r.status === 429 || r.status >= 500 || !r.data) {
        await sleep((r.retry || 2) * 1000);
        continue;
      }
      after = r.data.last;
      const mine = open.get(index);
      if (r.data.reset || r.data.events?.some(event => event.deal_id === mine))
        await timed(samples, recording, 'chat_window', `${base}/api/deals/${mine}/communications?limit=50`, {
          headers: { Cookie: user.cookie },
        });
    }
  };

  // мостик: rate сообщений в секунду поровну между подключениями; 429 и 503 — повтор после Retry-After
  let serial = 0;
  const bridge = async token => {
    const every = (1000 * tokens.length) / rate;
    let next = Date.now();
    const backlog = [];
    while (Date.now() < endAt) {
      next += every;
      const opened = [...open.values()];
      const all = [...pool];
      const deal =
        opened.length && Math.random() < 0.3
          ? opened[Math.floor(Math.random() * opened.length)]
          : all[Math.floor(Math.random() * all.length)];
      const body = backlog.shift() ?? {
        external_id: `load-msg-${Date.now()}-${++serial}`,
        direction: 'incoming',
        channel: 'whatsapp',
        peer: `+7 900 ${String(1000000 + (serial % 9000000))}`,
        text: `Сообщение нагрузки ${serial}`,
        deal_id: deal,
      };
      // запрос не ждём: мостик шлёт с постоянной частотой, как сервис со своей очередью
      timed(samples, recording, 'bridge_msg', base + '/api/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }).then(r => {
        if (r.status === 429 || r.status === 503) setTimeout(() => backlog.push(body), (r.retry || 1) * 1000);
      });
      await sleep(Math.max(0, next - Date.now()));
    }
  };

  // слушатель записи: поток целиком, пауза, снова
  const listener = async (user, n) => {
    while (Date.now() < endAt) {
      await timed(samples, recording, 'listen', `${base}/api/communications/${calls[n % calls.length]}/recording`, {
        headers: { Cookie: user.cookie },
        signal: stop.signal,
      });
      await sleep(1000 + Math.random() * 2000);
    }
  };

  const work = [
    ...users.map((user, i) => manager(user, i)),
    ...tokens.map(token => bridge(token)),
    ...users.slice(0, listeners).map((user, n) => listener(user, n)),
  ];
  const timer = setTimeout(() => stop.abort(), Math.max(0, endAt - Date.now()));
  return {
    done: Promise.all(work).finally(() => {
      clearTimeout(timer);
      media.closeAllConnections();
      media.close();
    }),
  };
}
