// today CRM: новые сообщения в открытое окно чата и на плашки.
// Опроса по таймеру нет: у вкладки один ждущий запрос GET /api/comms/wait?after=<номер> (server/comms/live.js),
// сервер отвечает, как только пришло событие по видимой сделке, или через 25 с. Не чаще одного запроса в секунду.
// Скрытая вкладка запроса не держит (обрываем его); вернулась — один запрос «что нового после номера». Ответ
// { reset: true } — номер из другого запуска сервера: слушатели один раз перечитывают своё. Цикл живёт, пока есть
// слушатели (открытое окно или плашки). В публичном демо (все гости — один сотрудник, у сервера три ждущих на
// сотрудника) ждущего запроса нет: там окно показывает то, что загрузило при открытии
import { appPath } from './app-base.js';

const MIN_GAP_MS = 1000;
const ERROR_PAUSE_MS = 5000;
const listeners = new Set();
let running = false;
let last = null;
let controller = null;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
const waitVisible = () =>
  new Promise(resolve => {
    const done = () => {
      if (hidden()) return;
      document.removeEventListener('visibilitychange', done);
      resolve();
    };
    document.addEventListener('visibilitychange', done);
  });
const emit = message => listeners.forEach(fn => fn(message));

// скрыли вкладку — ждущий запрос обрываем: сервер освобождает место ждущего сразу
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', () => {
    if (hidden()) controller?.abort();
  });

async function loop() {
  running = true;
  while (listeners.size) {
    if (hidden()) {
      await waitVisible();
      continue;
    }
    const started = Date.now();
    controller = new AbortController();
    try {
      const response = await fetch(appPath('/api/comms/wait' + (last == null ? '' : `?after=${last}`)), {
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (response.status === 429) {
        await sleep((Number(response.headers.get('Retry-After')) || 5) * 1000);
        continue;
      }
      if (!response.ok) throw new Error(String(response.status));
      const data = await response.json();
      const known = last != null;
      last = data.last ?? last;
      if (data.reset) emit({ reset: true, events: [] });
      else if (known && data.events?.length) emit({ reset: false, events: data.events });
    } catch {
      // обрыв при скрытии вкладки — сразу дальше (там ждём возврата), сбой сети — пауза
      if (!hidden() && listeners.size) await sleep(ERROR_PAUSE_MS);
    } finally {
      controller = null;
    }
    const spent = Date.now() - started;
    if (spent < MIN_GAP_MS) await sleep(MIN_GAP_MS - spent);
  }
  running = false;
}

// fn({ reset, events }) — события переписки, которые сотрудник видит; ответ — отписка
export function onCommsEvents(fn) {
  if (import.meta.env?.VITE_PUBLIC_DEMO === '1') return () => {};
  listeners.add(fn);
  if (!running) loop();
  return () => {
    listeners.delete(fn);
    if (!listeners.size) controller?.abort();
  };
}
