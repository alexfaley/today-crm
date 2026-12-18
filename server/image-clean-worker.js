// today CRM: поток пересохранения картинки (server/image-clean.js). Получает байты, раскладывает в пиксели,
// поворачивает фото по отметке камеры (EXIF Orientation) и сохраняет заново без метаданных.
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PNG } = require('../vendor/pngjs-7.0.0/lib/png.js');
const jpeg = require('../vendor/jpeg-js-0.4.4/index.js');
const MAX_PIXELS = 40_000_000;

// отметка поворота из EXIF (1…8), 1 — как есть
export function exifOrientation(exif) {
  if (!exif) return 1;
  const data = Buffer.from(exif.buffer, exif.byteOffset, exif.byteLength);
  let start = data.indexOf('II*\0', 0, 'latin1');
  if (start < 0) start = data.indexOf('MM\0*', 0, 'latin1');
  if (start < 0 || start + 8 > data.length) return 1;
  const le = data[start] === 0x49;
  const u16 = at => (le ? data.readUInt16LE(at) : data.readUInt16BE(at));
  const u32 = at => (le ? data.readUInt32LE(at) : data.readUInt32BE(at));
  const ifd = start + u32(start + 4);
  if (ifd + 2 > data.length) return 1;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > data.length) break;
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

// поворот и отражение пикселей RGBA по отметке камеры
export function orient({ data, width, height }, orientation) {
  if (orientation === 1) return { data, width, height };
  const swap = orientation >= 5;
  const w = swap ? height : width,
    h = swap ? width : height;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let nx, ny;
      switch (orientation) {
        case 2:
          [nx, ny] = [width - 1 - x, y];
          break;
        case 3:
          [nx, ny] = [width - 1 - x, height - 1 - y];
          break;
        case 4:
          [nx, ny] = [x, height - 1 - y];
          break;
        case 5:
          [nx, ny] = [y, x];
          break;
        case 6:
          [nx, ny] = [height - 1 - y, x];
          break;
        case 7:
          [nx, ny] = [height - 1 - y, width - 1 - x];
          break;
        case 8:
          [nx, ny] = [y, width - 1 - x];
          break;
        default:
          [nx, ny] = [x, y];
      }
      const from = (y * width + x) * 4,
        to = (ny * w + nx) * 4;
      out[to] = data[from];
      out[to + 1] = data[from + 1];
      out[to + 2] = data[from + 2];
      out[to + 3] = data[from + 3];
    }
  return { data: out, width: w, height: h };
}

// PNG до конца картинки (блок IEND): всё, что дописано после, отбрасываем (так прячут HTML в «двойниках»)
export function pngUntilEnd(input) {
  let at = 8;
  while (at + 12 <= input.length) {
    const length = input.readUInt32BE(at);
    const type = input.toString('latin1', at + 4, at + 8);
    const next = at + 12 + length;
    if (next > input.length) break;
    if (type === 'IEND') return input.subarray(0, next);
    at = next;
  }
  return input;
}

// превью для ленты: уменьшенная копия по длинной стороне side, средним по клеткам исходника,
// прозрачное — на белом; JPEG качества 75 (~10–30 КБ вместо мегабайтов фото)
export function preview({ data, width, height }, side) {
  const scale = Math.min(1, side / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)),
    h = Math.max(1, Math.round(height * scale));
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * height) / h),
      y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * width) / w),
        x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / w));
      let r = 0,
        g = 0,
        b = 0,
        n = 0;
      for (let sy = y0; sy < y1; sy++)
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * width + sx) * 4,
            a = data[i + 3] / 255;
          r += data[i] * a + 255 * (1 - a);
          g += data[i + 1] * a + 255 * (1 - a);
          b += data[i + 2] * a + 255 * (1 - a);
          n++;
        }
      const o = (y * w + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = 255;
    }
  }
  return jpeg.encode({ data: out, width: w, height: h }, 75).data;
}

// пиксели картинки: PNG как есть, JPEG — с поворотом по отметке камеры
function pixels(kind, input) {
  if (kind === 'png') {
    const png = PNG.sync.read(pngUntilEnd(input));
    if (png.width * png.height > MAX_PIXELS) throw new Error('big');
    return { data: png.data, width: png.width, height: png.height };
  }
  const raw = jpeg.decode(input, {
    useTArray: true,
    formatAsRGBA: true,
    tolerantDecoding: false,
    maxResolutionInMP: MAX_PIXELS / 1e6,
    maxMemoryUsageInMB: 512,
  });
  return orient(
    {
      data: Buffer.from(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength),
      width: raw.width,
      height: raw.height,
    },
    exifOrientation(raw.exifBuffer),
  );
}

function clean({ kind, bytes, side, only }) {
  const input = Buffer.from(bytes);
  // превью уже сохранённой картинки (старые вложения): только уменьшенная копия
  if (only === 'preview') return { preview: preview(pixels(kind, input), side) };
  // еженедельное сжатие (server/png-compress.js): непрозрачный PNG → JPEG 85% того же размера; с прозрачностью — нет
  if (only === 'tojpeg') {
    const image = pixels('png', input);
    for (let i = 3; i < image.data.length; i += 4) if (image.data[i] !== 255) return { skip: 'alpha' };
    return { buffer: jpeg.encode(image, 85).data, preview: preview(image, side) };
  }
  if (kind === 'png') {
    const png = PNG.sync.read(pngUntilEnd(input));
    if (png.width * png.height > MAX_PIXELS) throw new Error('big');
    const out = new PNG({ width: png.width, height: png.height });
    png.data.copy(out.data);
    return {
      buffer: PNG.sync.write(out, { colorType: 6 }),
      mime: 'image/png',
      width: png.width,
      height: png.height,
      preview: preview(png, side),
    };
  }
  const raw = jpeg.decode(input, {
    useTArray: true,
    formatAsRGBA: true,
    tolerantDecoding: false,
    maxResolutionInMP: MAX_PIXELS / 1e6,
    maxMemoryUsageInMB: 512,
  });
  const image = orient(
    {
      data: Buffer.from(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength),
      width: raw.width,
      height: raw.height,
    },
    exifOrientation(raw.exifBuffer),
  );
  return {
    buffer: jpeg.encode(image, 88).data,
    mime: 'image/jpeg',
    width: image.width,
    height: image.height,
    preview: preview(image, side),
  };
}

if (parentPort) {
  try {
    const result = clean(workerData);
    parentPort.postMessage(result);
  } catch {
    parentPort.postMessage({ error: true });
  }
}
