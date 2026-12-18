// Пересохранение картинок: от присланного файла остаются только пиксели. «Двойник» PNG+HTML,
// приписанный в конец скрипт, текстовые блоки и EXIF исчезают; фото с камеры поворачивается по отметке EXIF;
// испорченные и огромные картинки отклоняются, не роняя сервер.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import { cleanImage, imageKind, imageQueue, MAX_WORKERS } from '../server/image-clean.js';

const require = createRequire(import.meta.url);
const { PNG } = require('../vendor/pngjs-7.0.0/lib/png.js');
const jpeg = require('../vendor/jpeg-js-0.4.4/index.js');

const makePng = (width, height, paint) => {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) png.data.set(paint(x, y), (y * width + x) * 4);
  return PNG.sync.write(png);
};
// блок PNG (длина, тип, данные, CRC)
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, body, crc]);
};

test('PNG: пиксели те же, приписанный HTML и текстовые блоки исчезают', async () => {
  const red = makePng(4, 3, () => [255, 0, 0, 255]);
  const iend = red.length - 12;
  const evil = Buffer.concat([
    red.subarray(0, iend),
    chunk('tEXt', Buffer.from('Comment\0<script>alert(1)</script>', 'latin1')),
    red.subarray(iend),
    Buffer.from('<html><script>alert(2)</script></html>'),
  ]);
  assert.equal(imageKind(evil), 'png');
  const out = await cleanImage(evil);
  assert.equal(out.mime, 'image/png');
  assert.ok(!out.buffer.includes('script'));
  const back = PNG.sync.read(out.buffer);
  assert.deepEqual([back.width, back.height, ...back.data.subarray(0, 4)], [4, 3, 255, 0, 0, 255]);
});

test('JPEG: EXIF стирается, фото поворачивается по отметке камеры', async () => {
  // 4×2: левая половина белая, правая чёрная; отметка 6 — повернуть на 90° по часовой
  const data = Buffer.alloc(4 * 2 * 4);
  for (let y = 0; y < 2; y++)
    for (let x = 0; x < 4; x++) data.set(x < 2 ? [255, 255, 255, 255] : [0, 0, 0, 255], (y * 4 + x) * 4);
  const plain = jpeg.encode({ data, width: 4, height: 2 }, 95).data;
  const tiff = Buffer.from([
    0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, Buffer.from('GPS 55.75 37.61')]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 0]), payload]);
  app1.writeUInt16BE(payload.length + 2, 2);
  const photo = Buffer.concat([plain.subarray(0, 2), app1, plain.subarray(2)]);
  const out = await cleanImage(photo);
  assert.equal(out.mime, 'image/jpeg');
  assert.deepEqual([out.width, out.height], [2, 4]);
  assert.ok(!out.buffer.includes('Exif') && !out.buffer.includes('GPS'));
  const back = jpeg.decode(out.buffer, { useTArray: true });
  // после поворота верх белый, низ чёрный
  assert.ok(back.data[0] > 200 && back.data[3 * 2 * 4] < 60);
});

test('не картинка, испорченная и огромная — отказ без падения', async () => {
  assert.equal(imageKind(Buffer.from('<svg onload="alert(1)"></svg>')), null);
  await assert.rejects(cleanImage(Buffer.from('<html>не картинка</html>')));
  const broken = makePng(8, 8, () => [0, 0, 0, 255]);
  broken.fill(0x41, 40, 60);
  await assert.rejects(cleanImage(broken), /повреждена/);
  const huge = makePng(1, 1, () => [0, 0, 0, 255]);
  huge.writeUInt32BE(100000, 16);
  huge.writeUInt32BE(100000, 20);
  await assert.rejects(cleanImage(huge), /слишком большая/);
});

test('очередь: не больше двух потоков сразу, остальные ждут своей очереди', async () => {
  const png = makePng(64, 64, (x, y) => [x * 4, y * 4, 0, 255]);
  let peak = 0;
  const watch = setInterval(() => (peak = Math.max(peak, imageQueue().active)), 1);
  const results = await Promise.all(Array.from({ length: 6 }, () => cleanImage(png)));
  clearInterval(watch);
  assert.equal(results.length, 6);
  assert.ok(peak <= MAX_WORKERS, `одновременно ${peak}`);
  assert.deepEqual(imageQueue(), { active: 0, waiting: 0 });
});
