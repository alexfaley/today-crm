// today CRM: пересохранение картинок.
// Присланный файл не хранится как есть: PNG и JPEG раскладываются в пиксели и сохраняются заново. От файла остаются
// только пиксели — вписанный код, «двойники» PNG+HTML, испорченные куски для ошибок декодеров и метаданные (EXIF,
// координаты съёмки) выбрасываются. Декодеры на чистом JS (vendor/, замороженные копии) и работают в отдельном потоке
// с пределами памяти и времени: испорченный файл не уронит сервер.
import { Worker } from 'node:worker_threads';

export const MAX_PIXELS = 40_000_000; // 40 Мп — больше любой камеры телефона
// превью для ленты сделки — по длинной стороне; имя файла превью — рядом с оригиналом
export const PREVIEW_SIDE = 320;
export const previewName = stored => `${stored}.preview.jpg`;
// очередь (проверка безопасности): не больше двух потоков сразу — параллельные загрузки не съедят память сервера;
// ждут не больше двадцати, дальше — «сервер занят» (429)
export const MAX_WORKERS = 2;
export const MAX_WAITING = 20;
let active = 0;
const waiting = [];
export const imageQueue = () => ({ active, waiting: waiting.length });
export class ImageBusyError extends Error {}
const acquire = () =>
  active < MAX_WORKERS
    ? (active++, Promise.resolve())
    : waiting.length >= MAX_WAITING
      ? Promise.reject(new ImageBusyError('Сервер занят обработкой картинок, повторите позже'))
      : new Promise(resolve => waiting.push(resolve));
const release = () => {
  const next = waiting.shift();
  if (next) next();
  else active--;
};
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// тип по содержимому файла, а не по словам браузера: 'png' | 'jpeg' | null
export function imageKind(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  return null;
}

// размеры PNG из заголовка, до раскладки: огромную картинку отказываем сразу
export function pngSize(buffer) {
  if (imageKind(buffer) !== 'png' || buffer.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

// { buffer, mime, width, height, preview } или ошибка «Картинка повреждена или слишком большая»
export function cleanImage(buffer, { timeoutMs = 20000 } = {}) {
  const kind = imageKind(buffer);
  if (!kind) return Promise.reject(new Error('Не картинка PNG или JPEG'));
  const size = pngSize(buffer);
  if (size && (!size.width || !size.height || size.width * size.height > MAX_PIXELS))
    return Promise.reject(new Error('Картинка повреждена или слишком большая'));
  return acquire().then(() => run(kind, buffer, timeoutMs).finally(release));
}

// превью уже сохранённой картинки (старые вложения) → JPEG; та же очередь потоков
export function makePreview(buffer, { timeoutMs = 20000 } = {}) {
  const kind = imageKind(buffer);
  if (!kind) return Promise.reject(new Error('Не картинка PNG или JPEG'));
  return acquire()
    .then(() => run(kind, buffer, timeoutMs, 'preview').finally(release))
    .then(r => r.preview);
}

// еженедельное сжатие PNG (server/png-compress.js): { buffer, preview } или { skip: 'alpha' }; та же очередь потоков
export function pngToJpeg(buffer, { timeoutMs = 60000 } = {}) {
  if (imageKind(buffer) !== 'png') return Promise.reject(new Error('Не картинка PNG'));
  const size = pngSize(buffer);
  if (!size || !size.width || !size.height || size.width * size.height > MAX_PIXELS)
    return Promise.reject(new Error('Картинка повреждена или слишком большая'));
  return acquire().then(() => run('png', buffer, timeoutMs, 'tojpeg').finally(release));
}

function run(kind, buffer, timeoutMs, only = '') {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./image-clean-worker.js', import.meta.url), {
      workerData: { kind, bytes: buffer, side: PREVIEW_SIDE, only },
      execArgv: [], // флаги родителя потоку не передаём
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
    });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('Картинка повреждена или слишком большая'));
    }, timeoutMs);
    worker.once('message', result => {
      clearTimeout(timer);
      worker.terminate();
      if (result.error) reject(new Error('Картинка повреждена или слишком большая'));
      else
        resolve({
          ...result,
          ...(result.buffer ? { buffer: Buffer.from(result.buffer) } : {}),
          ...(result.preview ? { preview: Buffer.from(result.preview) } : {}),
        });
    });
    worker.once('error', () => {
      clearTimeout(timer);
      reject(new Error('Картинка повреждена или слишком большая'));
    });
  });
}
