// today CRM: запись звонка и вложения сервиса через CRM.
// - GET /api/communications/:id/recording — запись звонка (recording_url строки ленты);
// - GET /api/communications/:id/files/:n — вложение входящего сообщения (n-я ссылка из external_files_json);
// - GET /api/communications/:id/files/:n/preview — превью фото, с диска после первого показа.
// Адрес у сервиса часто с токеном и браузеру не уходит никогда: в ответах ленты вместо него has_recording и
// external_files без url (server/access/present.js), а сюда браузер ходит адресом CRM. Права решает политика
// (seeCommunicationMedia): невидимое — 404, как несуществующее.
// Запрос к сервису — как доставка вебхука (server/integrations/webhook-url.js): адрес проверяется при каждом запросе,
// имя резолвится и соединение идёт ровно на проверенный публичный адрес, перенаправлений нет (3xx — 502), ожидание
// DNS и данных — OUTBOUND_TIMEOUT_MS (не дождались до ответа — 504). Список внутренних имён вебхуков здесь не действует:
// у записи и вложений свой (mediaHostAllowed, только для тестов). HEAD — только заголовки, тело у сервиса не читается. Ответ идёт потоком без буфера в памяти (pipeline), Range и Content-Range
// пробрасываются (перемотка в плеере), больше 50 МБ — обрыв. Потоков не больше 2 у сотрудника (429) и 20 на всю CRM
// (503): каждый держит два соединения, а сервер — одно ядро и 512 МБ.
// Демо: у демо-звонков адрес demo:<файл> — файл из deploy/demo/recordings/ (TODAY_CRM_DEMO_RECORDINGS), только
// в образе демо (VITE_PUBLIC_DEMO=1); имя — по образцу и по списку файлов папки. Пределы потоков к демо-файлам не
// применяются: в демо все посетители — один гость. Фото переписки — demo:<файл> из deploy/demo/files/
import * as http from 'node:http';
import * as https from 'node:https';
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pipeline, Transform } from 'node:stream';
import { db, fail, int, root, uploadDir } from '../core.js';
import { ImageBusyError, makePreview } from '../image-clean.js';
import { publicDemo, setting } from '../env.js';
import { signedIn } from '../access/route-access.js';
import { seeCommunicationMedia } from '../access/policy.js';
import {
  isAllowedMediaUrl,
  mediaHostAllowed,
  OUTBOUND_TIMEOUT_MS,
  pinnedLookup,
  resolvePublicAddress,
} from '../integrations/webhook-url.js';
import { parseJsonList } from '../../src/json.js';
import { previewDir, previewFileName } from './preview-files.js';

export const MAX_BYTES = 50 * 1024 * 1024;
export const STREAMS_PER_USER = 2;
export const STREAMS_TOTAL = 20;
// поток целиком: запись в 50 МБ на медленном канале — минуты; дольше держать соединение не даём
const STREAM_MS = 10 * 60 * 1000;
const RETRY_AFTER_SEC = 5;

// строка ленты — по первичному ключу
export const ROW_SQL =
  'SELECT id,deal_id,inbox_lead_id,recording_url,external_files_json FROM deal_communications WHERE id=@id';

const NOT_FOUND_RECORDING = 'Запись не найдена';
const NOT_FOUND_FILE = 'Файл не найден';
const UNAVAILABLE = 'Сервис не отдал файл';

// --- пределы потоков ---

const streams = { total: 0, byUser: new Map() };
// место под поток: { release } или { status, text }
function takeStream(userId) {
  const mine = streams.byUser.get(userId) ?? 0;
  if (mine >= STREAMS_PER_USER)
    return { status: 429, text: 'Уже открыто два потока записи или файла: дождитесь конца или закройте лишний' };
  if (streams.total >= STREAMS_TOTAL) return { status: 503, text: 'Сервер занят выдачей записей и файлов, повторите' };
  streams.total += 1;
  streams.byUser.set(userId, mine + 1);
  let done = false;
  return {
    release() {
      if (done) return;
      done = true;
      streams.total -= 1;
      const left = (streams.byUser.get(userId) ?? 1) - 1;
      if (left > 0) streams.byUser.set(userId, left);
      else streams.byUser.delete(userId);
    },
  };
}

// --- заголовки ответа ---

// безопасные для показа в браузере типы вложений; остальное — скачивание как application/octet-stream. SVG — не
// картинка для показа: в нём бывает скрипт
const SAFE_FILE_TYPE =
  /^(image\/(png|jpeg|gif|webp|avif|bmp|heic|heif)|audio\/[a-z0-9.+-]+|video\/mp4|application\/pdf)$/;
const AUDIO_TYPE = /^audio\/[a-z0-9.+-]+$/;

// имя файла для Content-Disposition (RFC 5987): запасное ASCII-имя и имя в UTF-8
const encodeName = name =>
  encodeURIComponent(name).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
export const disposition = (kind, name) => `${kind}; filename="file"; filename*=UTF-8''${encodeName(name || 'file')}`;

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
};

// Range от браузера: один диапазон байтов, остальное сервису не передаётся
const RANGE = /^bytes=(\d{0,15})-(\d{0,15})$/;
const rangeOf = req => {
  const value = req.get('range');
  return typeof value === 'string' && RANGE.test(value) && value !== 'bytes=-' ? value : null;
};
const CONTENT_RANGE = /^bytes (\d+-\d+|\*)\/(\d+|\*)$/;

// --- запрос к сервису ---

class Unavailable extends Error {}
// сервис или его DNS не ответили за OUTBOUND_TIMEOUT_MS — 504
class TimedOut extends Unavailable {}

// проверенный адрес имени: DNS ждём не дольше OUTBOUND_TIMEOUT_MS, обрыв запроса (signal) прекращает ожидание
function addressInTime(url, signal) {
  return new Promise((done, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      reject(new TimedOut('DNS не ответил вовремя'));
    }, OUTBOUND_TIMEOUT_MS);
    signal.addEventListener('abort', stop, { once: true });
    resolvePublicAddress(url, mediaHostAllowed)
      .then(done, reject)
      .finally(() => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      });
  });
}

// GET к сервису по проверенному адресу; ответ — { request, response } после заголовков. signal обрывает запрос
async function openUpstream(raw, range, signal) {
  if (typeof raw !== 'string' || !isAllowedMediaUrl(raw)) throw new Unavailable('Недопустимый адрес');
  const url = new URL(raw);
  const address = await addressInTime(url, signal);
  signal.throwIfAborted();
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((done, reject) => {
    const request = transport.request(url, {
      method: 'GET',
      // своё соединение на запрос: соединение из общего пула могло быть открыто к другому адресу того же имени
      agent: false,
      lookup: pinnedLookup(address),
      signal,
      headers: {
        'User-Agent': 'today-crm',
        Accept: '*/*',
        'Accept-Encoding': 'identity',
        ...(range ? { Range: range } : {}),
      },
    });
    // без данных дольше предела — обрыв, и до заголовков (504), и посреди потока. Посреди потока он срабатывает и
    // от встречного давления: плеер на паузе не читает, сервис ждёт — соединение рвётся, а плеер при продолжении
    // запрашивает остаток заново с Range. Так и задумано: место потока не держится паузой
    request.setTimeout(OUTBOUND_TIMEOUT_MS, () => request.destroy(new TimedOut('Превышено время ожидания')));
    request.on('response', response => done({ request, response }));
    request.on('error', reject);
    request.end();
  });
}

// объявленный размер ответа сервиса: длина тела и полный размер файла из Content-Range
function declaredTooBig(response) {
  const length = Number(response.headers['content-length']);
  if (Number.isFinite(length) && length > MAX_BYTES) return true;
  const total = CONTENT_RANGE.exec(response.headers['content-range'] || '')?.[2];
  return total !== undefined && total !== '*' && Number(total) > MAX_BYTES;
}

// поток от сервиса браузеру. typeOf(ответ сервиса) → [Content-Type, Content-Disposition]
function relay(req, res, raw, { notFound, typeOf }) {
  const slot = takeStream(req.user.id);
  if (slot.status) {
    res.set('Retry-After', String(RETRY_AFTER_SEC));
    return fail(res, slot.status, slot.text);
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), STREAM_MS).unref();
  // место освобождается при любом конце: отдано, ошибка, браузер закрыл соединение
  const finish = () => {
    clearTimeout(timer);
    slot.release();
  };
  res.once('close', () => {
    finish();
    abort.abort();
  });
  openUpstream(raw, rangeOf(req), abort.signal).then(
    ({ request, response }) => {
      const status = response.statusCode;
      const drop = (code, text) => {
        response.destroy();
        request.destroy();
        if (!res.headersSent && !res.destroyed) fail(res, code, text);
      };
      if (res.destroyed) return drop();
      if (status === 404 || status === 410) return drop(404, notFound);
      if (status === 416) return drop(416, 'Неверный диапазон');
      // перенаправление не выполняем: новый адрес не проверен
      if (status !== 200 && status !== 206) return drop(502, UNAVAILABLE);
      if (declaredTooBig(response)) return drop(502, 'Файл больше 50 МБ');
      const [type, shown] = typeOf(response);
      const headers = { ...BASE_HEADERS, 'Content-Type': type, 'Content-Disposition': shown };
      const length = response.headers['content-length'];
      if (/^\d+$/.test(length || '')) headers['Content-Length'] = length;
      const contentRange = response.headers['content-range'];
      if (status === 206 && CONTENT_RANGE.test(contentRange || '')) headers['Content-Range'] = contentRange;
      if (response.headers['accept-ranges'] === 'bytes') headers['Accept-Ranges'] = 'bytes';
      res.status(status).set(headers);
      // HEAD: заголовков хватает, тело у сервиса не читаем; конец ответа отпускает место потока
      if (req.method === 'HEAD') {
        response.destroy();
        request.destroy();
        return res.end();
      }
      let sent = 0;
      const limit = new Transform({
        transform(chunk, _encoding, next) {
          sent += chunk.length;
          next(sent > MAX_BYTES ? new Unavailable('Файл больше 50 МБ') : null, chunk);
        },
      });
      // ошибка или обрыв посреди потока: pipeline закрывает все три потока, браузер видит оборванный ответ
      pipeline(response, limit, res, error => {
        if (error) {
          request.destroy();
          res.destroy();
        }
      });
    },
    error => {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof TimedOut) fail(res, 504, 'Сервис не ответил вовремя');
      else fail(res, 502, UNAVAILABLE);
    },
  );
}

// --- превью фото от клиента ---
// GET /api/communications/:id/files/:n/preview: при получении фото не скачивается; превью (по длинной стороне
// PREVIEW_SIDE из server/image-clean.js, 320 px) считается при первом показе в потоке картинок (очередь из двух
// потоков, image-clean.js) и сохраняется рядом с загрузками: <UPLOAD_DIR>/comms-previews/<запись>-<n>-<отпечаток>.jpg,
// отпечаток — 12 знаков sha256 адреса файла (финальная проверка, M2): номер записи после удаления может достаться
// новой записи, и старое превью чужого клиента ей не подойдёт. Превью удалённых записей убирает ночная уборка
// (server/comms/preview-files.js). Дальше — с диска, без сервиса. Оригинал за превью идёт тем же
// проверенным адресом, в память — не больше PREVIEW_SOURCE_MAX (как файл сделки). Места потоков сотрудника
// (2 на записи и файлы) превью не занимают (финальная проверка, I2: пять фото в чате разом давали три сломанные
// картинки): у скачиваний оригиналов свой предел на всю CRM, PREVIEW_DOWNLOADS разом (в памяти до 4 × 15 МБ),
// остальные ждут очереди до PREVIEW_WAIT_MS, дольше — 503 с Retry-After. Несколько первых показов одного фото разом —
// один запрос к сервису. Превью только у PNG и JPEG (их раскладывают декодеры CRM); остальное и испорченная
// картинка — 404, браузер показывает ссылку на файл
export const PREVIEW_SOURCE_MAX = 15 * 1024 * 1024;
export const PREVIEW_DOWNLOADS = 4;
export const PREVIEW_WAIT_MS = 20_000;
// скачивание оригинала целиком: место превью не держится минутами (15 МБ за минуту — 250 КБ/с)
const PREVIEW_DOWNLOAD_MS = 60_000;
const PREVIEW_QUEUE_MAX = 200;
const PREVIEW_TYPE = /^image\/(png|jpeg|jpg)$/;
const NO_PREVIEW = 'Превью нет';
const BUSY_PREVIEW = 'Сервер занят подготовкой превью, повторите';
const previewPath = (id, n, url) => resolve(previewDir(uploadDir), previewFileName(id, n, url));
const previewJobs = new Map();

// отказ превью: статус, текст и Retry-After
class Refused extends Error {
  constructor(status, text, retry = null) {
    super(text);
    this.status = status;
    this.retry = retry;
  }
}

// место скачивания оригинала для превью: сразу, если свободно, иначе очередь; release() отпускает место следующему
const previewSlots = { active: 0, waiting: [] };
function takePreviewSlot() {
  const release = () => {
    const next = previewSlots.waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      next.done(release);
    } else previewSlots.active -= 1;
  };
  if (previewSlots.active < PREVIEW_DOWNLOADS) {
    previewSlots.active += 1;
    return Promise.resolve(release);
  }
  if (previewSlots.waiting.length >= PREVIEW_QUEUE_MAX)
    return Promise.reject(new Refused(503, BUSY_PREVIEW, RETRY_AFTER_SEC));
  return new Promise((done, reject) => {
    const entry = { done };
    entry.timer = setTimeout(() => {
      previewSlots.waiting.splice(previewSlots.waiting.indexOf(entry), 1);
      reject(new Refused(503, BUSY_PREVIEW, RETRY_AFTER_SEC));
    }, PREVIEW_WAIT_MS).unref();
    previewSlots.waiting.push(entry);
  });
}

// оригинал у сервиса в память: не больше PREVIEW_SOURCE_MAX, место скачивания превью (takePreviewSlot) на это время
async function smallOriginal(raw) {
  const release = await takePreviewSlot();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PREVIEW_DOWNLOAD_MS).unref();
  try {
    const { request, response } = await openUpstream(raw, null, abort.signal);
    const status = response.statusCode;
    const length = Number(response.headers['content-length']);
    if (status !== 200 || (Number.isFinite(length) && length > PREVIEW_SOURCE_MAX)) {
      response.destroy();
      request.destroy();
      throw status === 200 || status === 404 || status === 410
        ? new Refused(404, NO_PREVIEW)
        : new Refused(502, UNAVAILABLE);
    }
    const parts = [];
    let size = 0;
    for await (const part of response) {
      size += part.length;
      if (size > PREVIEW_SOURCE_MAX) {
        request.destroy();
        throw new Refused(404, NO_PREVIEW);
      }
      parts.push(part);
    }
    return Buffer.concat(parts);
  } catch (error) {
    if (error instanceof Refused) throw error;
    if (error instanceof TimedOut) throw new Refused(504, 'Сервис не ответил вовремя');
    throw new Refused(502, UNAVAILABLE);
  } finally {
    clearTimeout(timer);
    release();
  }
}

// превью на диск: сначала во временный файл, потом переименование — соседний запрос не прочтёт половину файла
async function savePreview(raw, path) {
  const source = await smallOriginal(raw);
  let preview;
  try {
    preview = await makePreview(source);
  } catch (error) {
    if (error instanceof ImageBusyError) throw new Refused(429, error.message, RETRY_AFTER_SEC);
    throw new Refused(404, NO_PREVIEW);
  }
  mkdirSync(resolve(path, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, preview, { mode: 0o600 });
  renameSync(temporary, path);
}

// --- демо ---

const DEMO_PREFIX = 'demo:';
const DEMO_NAME = /^[a-z0-9][a-z0-9_-]{0,63}\.(mp3|ogg|oga|opus|m4a|wav)$/i;
const demoDir = () => setting('DEMO_RECORDINGS') || resolve(root, 'deploy/demo/recordings');
function demoFiles(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function sendDemo(res, name) {
  const dir = demoDir();
  if (!publicDemo() || !DEMO_NAME.test(name) || !demoFiles(dir).includes(name))
    return fail(res, 404, NOT_FOUND_RECORDING);
  res.set({ ...BASE_HEADERS, 'Content-Disposition': 'inline' });
  res.sendFile(resolve(dir, name), { cacheControl: false, dotfiles: 'deny' }, error => {
    if (error && !res.headersSent) fail(res, 404, NOT_FOUND_RECORDING);
  });
}

// демо-фото переписки: вложение с адресом demo:<файл> — картинка из deploy/demo/files/ (TODAY_CRM_DEMO_FILES), только
// в образе демо; и оригинал, и превью отдаются самим файлом (превью не считается: файл мал)
const DEMO_IMAGE = /^[a-z0-9][a-z0-9_-]{0,63}\.(png|jpe?g)$/i;
const demoFilesDir = () => setting('DEMO_FILES') || resolve(root, 'deploy/demo/files');
function sendDemoFile(res, name) {
  const dir = demoFilesDir();
  if (!publicDemo() || !DEMO_IMAGE.test(name) || !demoFiles(dir).includes(name)) return fail(res, 404, NOT_FOUND_FILE);
  res.set({
    'Content-Type': name.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=3600',
  });
  res.sendFile(resolve(dir, name), { cacheControl: false, dotfiles: 'deny' }, error => {
    if (error && !res.headersSent) fail(res, 404, NOT_FOUND_FILE);
  });
}

// --- маршруты ---

const rowOf = id => {
  const number = int(id);
  return number ? db.prepare(ROW_SQL).get({ id: number }) : undefined;
};
const FILE_NUMBER = /^(0|[1-9]\d{0,2})$/;
const textOf = value => (typeof value === 'string' ? value : '');

export default function registerCommsMediaRoutes(app) {
  app.get('/api/communications/:id/recording', signedIn, (req, res) => {
    const row = rowOf(req.params.id);
    const raw = row?.recording_url;
    if (!raw || !seeCommunicationMedia(req, row, 'recording')) return fail(res, 404, NOT_FOUND_RECORDING);
    if (raw.startsWith(DEMO_PREFIX)) return sendDemo(res, raw.slice(DEMO_PREFIX.length));
    relay(req, res, raw, {
      notFound: NOT_FOUND_RECORDING,
      typeOf: response => {
        const type = String(response.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        return [AUDIO_TYPE.test(type) ? type : 'application/octet-stream', 'inline'];
      },
    });
  });

  // превью фото: права — как у файла; первый показ считает, дальше — с диска (см. «превью фото от клиента» выше)
  app.get('/api/communications/:id/files/:n/preview', signedIn, async (req, res) => {
    const row = rowOf(req.params.id);
    const n = FILE_NUMBER.test(req.params.n) ? Number(req.params.n) : null;
    const file = row && n !== null ? parseJsonList(row.external_files_json)[n] : null;
    if (!file?.url || !seeCommunicationMedia(req, row, 'file')) return fail(res, 404, NOT_FOUND_FILE);
    if (!PREVIEW_TYPE.test(textOf(file.mime).toLowerCase())) return fail(res, 404, NO_PREVIEW);
    if (file.url.startsWith(DEMO_PREFIX)) return sendDemoFile(res, file.url.slice(DEMO_PREFIX.length));
    const path = previewPath(row.id, n, file.url);
    if (!existsSync(path)) {
      let job = previewJobs.get(path);
      if (!job) {
        job = savePreview(file.url, path).finally(() => previewJobs.delete(path));
        previewJobs.set(path, job);
      }
      try {
        await job;
      } catch (error) {
        if (res.destroyed) return;
        if (error instanceof Refused) {
          if (error.retry) res.set('Retry-After', String(error.retry));
          return fail(res, error.status, error.message);
        }
        throw error;
      }
    }
    res.set({
      'Content-Type': 'image/jpeg',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    });
    res.sendFile(path, { cacheControl: false, dotfiles: 'deny' }, error => {
      if (error && !res.headersSent) fail(res, 404, NOT_FOUND_FILE);
    });
  });

  // тип и имя — из сохранённых при приёме (server/comms/api.js), а не из ответа сервиса
  app.get('/api/communications/:id/files/:n', signedIn, (req, res) => {
    const row = rowOf(req.params.id);
    const file = row && FILE_NUMBER.test(req.params.n) ? parseJsonList(row.external_files_json)[req.params.n] : null;
    if (!file?.url || !seeCommunicationMedia(req, row, 'file')) return fail(res, 404, NOT_FOUND_FILE);
    const mime = textOf(file.mime).toLowerCase();
    if (file.url.startsWith(DEMO_PREFIX)) return sendDemoFile(res, file.url.slice(DEMO_PREFIX.length));
    const safe = SAFE_FILE_TYPE.test(mime);
    relay(req, res, file.url, {
      notFound: NOT_FOUND_FILE,
      typeOf: () => [
        safe ? mime : 'application/octet-stream',
        disposition(safe ? 'inline' : 'attachment', textOf(file.name)),
      ],
    });
  });
}
