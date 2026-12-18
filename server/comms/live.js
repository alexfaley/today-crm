// today CRM: ждущий запрос переписки. Опроса раз в несколько секунд нет: у вкладки один запрос GET /api/comms/wait?after=<номер события>,
// сервер держит его до WAIT_MS и отвечает сразу, как пришло событие по сделке или заявке «Входящих», которую сотрудник
// видит (commsEventFor в server/access/policy.js). Ответ — { events, last }: события после after и номер последнего
// события процесса (с него следующий запрос). Без after — сразу { events: [], last }: так вкладка узнаёт, откуда ждать.
// События — в памяти процесса: кольцо последних RING_SIZE (publishComms). В покое база не читается совсем: видимость
// считается, только когда событие пришло, и каждое событие проверяется у ждущего один раз (waiter.checked — номер
// последнего проверенного: всё до него ему не видно, иначе он бы уже ответил). Номер старше кольца или больше последнего (другой
// запуск процесса) — { reset: true, last }: браузер один раз перечитывает, что у него открыто. Номера событий
// начинаются с времени запуска процесса, поэтому номер прошлого запуска почти всегда меньше кольца нового.
// Ждущих запросов у сотрудника не больше WAITERS_PER_USER (вкладки) — сверх 429; закрытая вкладка уходит из ожидания.
// Событие: { id, what, communication_id, deal_id, inbox_lead_id }; what — new (новая запись), status (статус или
// повтор события мостика), seen (прочитано), moved (записи заявки перешли в сделку)
// Модуль без базы и без core.js: publishComms зовут код мостика (server/comms/api.js, resolve.js) и его тесты планов
// на своей базе. Событие публикуется после транзакции записи: откаченная запись события не даёт. Право маршрута
// (signedIn) передаёт server/index.js
import { setting } from '../env.js';
import { commsEventFor } from '../access/policy.js';

export const WAIT_MS = 25_000;
export const RING_SIZE = 1000;
export const WAITERS_PER_USER = 3;
const RETRY_AFTER_SEC = 5;
// срок ожидания: в тестах короче (TODAY_CRM_COMMS_WAIT_MS), читается при каждом запросе
const holdMs = () => {
  const value = Number(setting('COMMS_WAIT_MS'));
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, WAIT_MS) : WAIT_MS;
};

// кольцо: события по возрастанию номера; floor — номер последнего вытесненного (или начальный)
const ring = [];
let last = Date.now();
let floor = last;
const waiters = new Set();
const perUser = new Map();
let flushing = false;
let checks = 0; // сколько раз считалась видимость события (сторож tests/comms-live.test.js)

const ids = value => (Number.isSafeInteger(value) && value > 0 ? value : null);

// событие переписки: в кольцо сразу, ждущим — на следующем ходу цикла, одной пачкой (поток мостика 20 событий
// в секунду будит каждого ждущего один раз за ход). Вызывать после транзакции записи (collectComms)
export function publishComms({ what, communication_id = null, deal_id = null, inbox_lead_id = null, chat_id = null }) {
  const event = {
    id: ++last,
    what,
    communication_id: ids(communication_id),
    deal_id: ids(deal_id),
    inbox_lead_id: ids(inbox_lead_id),
    ...(ids(chat_id) && { chat_id }),
  };
  ring.push(event);
  if (ring.length > RING_SIZE) floor = ring.shift().id;
  if (waiters.size && !flushing) {
    flushing = true;
    setImmediate(flush);
  }
  return event.id;
}

// события транзакции: collect копит их внутри неё, publish раздаёт после того, как она вернулась (откат — без событий)
export function collectComms() {
  const pending = [];
  return { collect: event => pending.push(event), publish: () => pending.splice(0).forEach(publishComms) };
}

// события после after, которые видит сотрудник запроса, в его виде (commsEventFor: невидимый номер пустой);
// видимость одной пары сделки и заявки считается в ответе один раз
function visibleAfter(req, after) {
  const out = [];
  const seen = new Map();
  for (let i = ring.length - 1; i >= 0 && ring[i].id > after; i--) {
    const event = ring[i];
    const key = `${event.deal_id}:${event.inbox_lead_id}:${event.chat_id}`;
    if (!seen.has(key)) {
      checks++;
      seen.set(key, commsEventFor(req, event));
    }
    const mine = seen.get(key);
    if (mine) out.push({ ...event, deal_id: mine.deal_id, inbox_lead_id: mine.inbox_lead_id });
  }
  return out.reverse();
}

function release(waiter) {
  if (!waiters.delete(waiter)) return false;
  clearTimeout(waiter.timer);
  waiter.res.off('close', waiter.onClose);
  const left = (perUser.get(waiter.user) ?? 1) - 1;
  if (left > 0) perUser.set(waiter.user, left);
  else perUser.delete(waiter.user);
  return true;
}

// ответ ждущему по событиям после waiter.checked (прежние ему не видны), затем checked — последний номер. Кольцо
// успело вытеснить непроверенное (больше RING_SIZE событий за ход) — reset, как у старого номера
function answer(waiter) {
  if (waiter.checked < floor) return { reset: true, last };
  const events = visibleAfter(waiter.req, waiter.checked);
  waiter.checked = last;
  return events.length ? { events, last } : null;
}

function flush() {
  flushing = false;
  for (const waiter of [...waiters]) {
    const ready = answer(waiter);
    if (ready && release(waiter)) waiter.res.json(ready);
  }
}

// для тестов и замеров: сколько запросов ждут, сколько событий в кольце и сколько раз считалась видимость
export const liveStats = () => ({ waiting: waiters.size, ring: ring.length, last, checks });

const refuse = (res, status, error) => res.status(status).json({ error });

export default function registerCommsLiveRoutes(app, { signedIn }) {
  app.get('/api/comms/wait', signedIn, (req, res) => {
    const raw = req.query.after;
    if (raw === undefined || raw === '') return res.json({ events: [], last });
    if (typeof raw !== 'string' || !/^\d{1,16}$/.test(raw)) return refuse(res, 400, 'after — номер события');
    const after = Number(raw);
    if (after > last || after < floor) return res.json({ reset: true, last });
    const ready = visibleAfter(req, after);
    if (ready.length) return res.json({ events: ready, last });
    const user = req.user.id;
    const mine = perUser.get(user) ?? 0;
    if (mine >= WAITERS_PER_USER) {
      res.set('Retry-After', String(RETRY_AFTER_SEC));
      return refuse(res, 429, 'Переписку уже ждут три вкладки: закройте лишнюю');
    }
    perUser.set(user, mine + 1);
    // всё до last уже проверено ответом выше (ready) и не видно этому сотруднику
    const waiter = { req, res, user, checked: last };
    waiter.onClose = () => release(waiter);
    waiter.timer = setTimeout(() => {
      // событие могло прийти в этот же ход, до рассылки (flush): его отдаём здесь. Прочие события после after были
      // не для этого сотрудника — следующий запрос с последнего номера
      if (release(waiter)) res.json(answer(waiter) ?? { events: [], last });
    }, holdMs());
    waiters.add(waiter);
    res.on('close', waiter.onClose);
  });
}
