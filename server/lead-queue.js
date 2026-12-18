// Очередь заявок с форм сайтов на время загрузки таблицы. Пока поток записи применяет
// большую загрузку, запись в базу из основного потока закрыта воротами (server/write-gate.js). Заявку с формы сайта
// (POST /api/public/forms/:token) терять нельзя, а повторять запрос посетитель не будет: тело уходит в файл (JSON-строки,
// fsync), посетителю отвечают успехом, а когда база свободна, заявки возвращаются в обычный маршрут формы внутренним
// запросом и проходят его проверки (ловушка бота, повторы заявки, отметка формы). Только формы сайтов: API /api/v1/leads
// ждёт ворота, как любая запись (интеграции повторяют по 503 с Retry-After).
// В файле нет ключей и заголовков авторизации: адрес, тело, user-agent, время. Персональные данные держатся только до
// доставки (доставленная запись удаляется) и не дольше суток.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';

const MAX_ENTRIES = 5000;
const MAX_BYTES = 20 * 1024 * 1024;
const TTL_MS = 24 * 3600e3;

// метка внутреннего запроса возврата: маршрут формы не считает его в лимите частоты (заявка уже посчитана при постановке)
export const REPLAY_HEADER = 'x-lead-replay';
export const REPLAY_TOKEN = randomBytes(16).toString('hex');
export const isReplay = req => req.get?.(REPLAY_HEADER) === REPLAY_TOKEN;

const lines = path => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []);
const byteLength = text => Buffer.byteLength(text);

export function createLeadQueue({ file, log = console, sender = send }) {
  mkdirSync(dirname(file), { recursive: true });
  const working = `${file}.processing`;
  const done = `${file}.done`; // номера записей рабочего файла, которые уже доставлены или отброшены (по одной строке, fsync)
  let busy = false,
    dropped = 0;
  let size = existsSync(file) ? statSync(file).size : 0;
  let count = lines(file).length;

  const append = (path, text) => {
    const fd = openSync(path, 'a', 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  return {
    // → true: заявка принята в очередь; false: очередь полна (ворота ответят 503)
    enqueue(req) {
      const entry = {
        path: req.originalUrl,
        headers: { 'user-agent': req.headers['user-agent'] ?? '' },
        body: req.body ?? null,
        at: Date.now(),
      };
      const line = JSON.stringify(entry) + '\n';
      if (count >= MAX_ENTRIES || size + byteLength(line) > MAX_BYTES) return false;
      append(file, line);
      count++;
      size += byteLength(line);
      return true;
    },
    pending: () => count,
    droppedTotal: () => dropped,

    // вернуть заявки в маршрут формы: baseUrl — адрес этого сервера. 429, 5xx и нет связи — запись остаётся, разбор идёт
    // дальше; другой 4xx — запись отбрасывается (в журнал сервера идёт счётчик, без тела); старше суток — отбрасывается.
    // Остаток записывается в рабочий файл до его удаления: падение посреди возврата теряет не больше записи «в пути»
    async replay(baseUrl, { writing = () => false } = {}) {
      if (busy) return 0;
      busy = true;
      let sent = 0,
        gone = 0;
      try {
        if (existsSync(file)) {
          // очередь, которую не доделали до перезапуска, дописывается в начало разбора
          if (existsSync(working)) {
            append(working, readFileSync(file, 'utf8'));
            unlinkSync(file);
          } else renameSync(file, working);
          size = 0;
          count = 0;
        }
        if (!existsSync(working)) return 0; // очередь пуста (обычный старт): разбирать нечего
        const todo = lines(working);
        const finished = new Set(lines(done).map(Number));
        const keep = [];
        for (let i = 0; i < todo.length; i++) {
          if (finished.has(i)) continue; // доставлена до падения процесса
          if (writing()) {
            keep.push(...todo.slice(i).filter((_, k) => !finished.has(i + k)));
            break;
          }
          let entry = null;
          try {
            entry = JSON.parse(todo[i]);
          } catch {
            gone++; // оборванная строка
            append(done, `${i}\n`);
            continue;
          }
          if (Date.now() - entry.at > TTL_MS) {
            gone++;
            append(done, `${i}\n`);
            continue;
          }
          const status = await sender(baseUrl, entry);
          if (status >= 200 && status < 300) sent++;
          else if (status === 0 || status === 429 || status >= 500) {
            keep.push(todo[i]);
            continue;
          } else gone++;
          // доставлена или отброшена: отметка до следующей записи, падение процесса повторит не больше одной «в пути»
          append(done, `${i}\n`);
        }
        // остаток возвращается в очередь, и только потом рабочий файл удаляется
        if (keep.length) {
          append(file, keep.join('\n') + '\n');
          count += keep.length;
          size += byteLength(keep.join('\n')) + 1;
        }
        unlinkSync(working);
        if (existsSync(done)) unlinkSync(done);
        dropped += gone;
        if (sent || gone)
          log.log?.(
            `очередь заявок: возвращено в CRM ${sent}, отброшено ${gone} (всего ${dropped}), осталось ${keep.length}`,
          );
      } catch (error) {
        log.error?.('очередь заявок:', error.message);
      } finally {
        busy = false;
      }
      return sent;
    },
  };
}

function send(baseUrl, entry) {
  return new Promise(resolve => {
    const url = new URL(entry.path, baseUrl);
    const payload = JSON.stringify(entry.body ?? {});
    const req = request(
      url,
      {
        method: 'POST',
        headers: {
          ...entry.headers,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          [REPLAY_HEADER]: REPLAY_TOKEN,
        },
        timeout: 30_000,
      },
      res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(0));
    req.end(payload);
  });
}

// путь заявки с формы сайта
export const LEAD_PATH = /^\/api\/public\/forms\/[^/?]+\/?(?:\?.*)?$/;
