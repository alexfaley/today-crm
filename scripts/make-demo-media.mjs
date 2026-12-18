#!/usr/bin/env node
// today CRM: медиа для публичного демо. Нейтральный звук вместо речи
// Записи звонков — мягкий тон с тихим шумом, 6–9 секунд, WAV 8 кГц 16 бит моно;
// фото переписки — PNG-картинка с плавными красками. Своих зависимостей нет, файлы лежат в git (меньше 1 МБ):
//   node scripts/make-demo-media.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const root = new URL('../deploy/demo/', import.meta.url).pathname;
mkdirSync(root + 'recordings', { recursive: true });
mkdirSync(root + 'files', { recursive: true });

let seed = 11;
const noise = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296 - 0.5;
};

function wav(seconds, tones) {
  const rate = 8000,
    count = rate * seconds,
    data = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const t = i / rate;
    // плавное нарастание и затухание, медленное «дыхание» громкости
    const fade = Math.min(1, t / 0.5, (seconds - t) / 0.8);
    const breath = 0.6 + 0.4 * Math.sin(2 * Math.PI * 0.35 * t);
    let sample = 0;
    for (const [hz, volume] of tones) sample += Math.sin(2 * Math.PI * hz * t) * volume;
    sample = (sample * breath + noise() * 0.03) * fade * 0.5;
    data.writeInt16LE(Math.round(sample * 32767), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // моно
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const recordings = {
  'demo-call-1.wav': [
    7,
    [
      [220, 0.5],
      [277, 0.3],
    ],
  ],
  'demo-call-2.wav': [
    6,
    [
      [196, 0.5],
      [247, 0.3],
      [294, 0.15],
    ],
  ],
  'demo-call-3.wav': [
    9,
    [
      [262, 0.45],
      [330, 0.3],
    ],
  ],
  'demo-call-4.wav': [
    8,
    [
      [174, 0.5],
      [220, 0.3],
    ],
  ],
  'demo-call-5.wav': [
    6,
    [
      [233, 0.5],
      [311, 0.25],
    ],
  ],
};
for (const [name, [seconds, tones]] of Object.entries(recordings))
  writeFileSync(root + 'recordings/' + name, wav(seconds, tones));

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc = buf => {
  let c = -1;
  for (const byte of buf) c = CRC[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
const chunk = (type, body) => {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4);
  body.copy(out, 8);
  out.writeUInt32BE(crc(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
};
function png(width, height, color) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      const [r, g, b] = color(x / width, y / height);
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const mix = (a, b, t) => Math.round(a + (b - a) * t);
// «фото стола с бумагами»: тёплый градиент и несколько светлых листов
writeFileSync(
  root + 'files/demo-photo-1.png',
  png(640, 420, (u, v) => {
    const sheet = (x0, y0, x1, y1) => u > x0 && u < x1 && v > y0 && v < y1;
    if (sheet(0.12, 0.18, 0.46, 0.8) || sheet(0.52, 0.28, 0.88, 0.74)) return [244, 242, 236];
    return [mix(168, 196, v), mix(140, 166, u), mix(110, 134, v)];
  }),
);
// «фото витрины»: холодный градиент и крупные блоки
writeFileSync(
  root + 'files/demo-photo-2.png',
  png(640, 420, (u, v) => {
    const block = (x0, y0, x1, y1) => u > x0 && u < x1 && v > y0 && v < y1;
    if (block(0.08, 0.3, 0.3, 0.9) || block(0.38, 0.45, 0.62, 0.9) || block(0.7, 0.2, 0.92, 0.9))
      return [232, 238, 244];
    return [mix(96, 150, v), mix(128, 176, u), mix(158, 200, v)];
  }),
);
console.log('Демо-медиа записаны в deploy/demo/');
