// Превью фото: миниатюра в ленте сделки была полноразмерным фото с телефона
// (2–5 МБ). Теперь при загрузке сервер сохраняет рядом уменьшенную копию — JPEG по длинной стороне не больше 320,
// с поворотом по отметке камеры; ленте отдаётся она (/api/attachments/:id/preview). У старых вложений превью
// делается при первом показе. Права — те же, что у просмотра картинки.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { cleanImage, PREVIEW_SIDE } from '../server/image-clean.js';
import { cookieClient, openServer } from './api-harness.mjs';

const require = createRequire(import.meta.url);
const jpeg = require('../vendor/jpeg-js-0.4.4/index.js');

// фото «с телефона»: 2400×1800, плавные цвета и мелкие детали
const photo = (width = 2400, height = 1800) => {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = (x * 255) / width;
      data[i + 1] = (y * 255) / height;
      data[i + 2] = ((x ^ y) & 31) * 8;
      data[i + 3] = 255;
    }
  return jpeg.encode({ data, width, height }, 92).data;
};

test('превью: JPEG не больше PREVIEW_SIDE по длинной стороне и лёгкий', async () => {
  const original = photo();
  const out = await cleanImage(original);
  assert.ok(out.preview, 'у картинки есть превью');
  const small = jpeg.decode(out.preview);
  assert.equal(Math.max(small.width, small.height), PREVIEW_SIDE);
  assert.equal(small.width / small.height, 2400 / 1800);
  assert.ok(out.preview.length < 40 * 1024, `превью ${out.preview.length} байт`);
  assert.ok(out.preview.length * 20 < out.buffer.length, 'превью в десятки раз легче картинки');
  // маленькая картинка не увеличивается
  const tiny = await cleanImage(photo(200, 100));
  const t = jpeg.decode(tiny.preview);
  assert.deepEqual([t.width, t.height], [200, 100]);
});

test('маршрут превью: отдаётся лёгкая копия, у старого вложения делается при первом показе, права как у просмотра', async () => {
  const { db, dir, base, close } = await openServer('preview');
  // ответ — JSON, статус проверяет сам тест
  const request = cookieClient(base);
  const send = (path, method, body) => request(path, method, body, null);
  try {
    await send('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const stage = db.prepare('SELECT id FROM stages LIMIT 1').pluck().get();
    const deal = await send('/deals', 'POST', { name: 'Сделка с фото', stage_id: stage });
    const upload = async (bytes, name, type) => {
      const r = await fetch(`${base}/attachments/deal/${deal.id}`, {
        method: 'POST',
        headers: {
          Cookie: request.cookie,
          'Content-Type': 'application/octet-stream',
          'x-file-name': name,
          'x-file-type': type,
        },
        body: bytes,
      });
      assert.equal(r.status, 201);
      return (await r.json()).id;
    };
    const id = await upload(photo(), 'photo.jpg', 'image/jpeg');
    const get = path => fetch(base + path, { headers: { Cookie: request.cookie } });
    const preview = await get(`/attachments/${id}/preview`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'image/jpeg');
    const bytes = Buffer.from(await preview.arrayBuffer());
    assert.equal(
      Math.max(...Object.values((({ width, height }) => ({ width, height }))(jpeg.decode(bytes)))),
      PREVIEW_SIDE,
    );

    // старое вложение без превью: делается при первом показе и сохраняется
    const stored = db.prepare('SELECT stored_name FROM attachments WHERE id=?').pluck().get(id);
    const previewFile = join(dir, 'uploads', stored + '.preview.jpg');
    assert.ok(existsSync(previewFile), 'превью сохранено рядом с файлом при загрузке');
    unlinkSync(previewFile);
    const again = await get(`/attachments/${id}/preview`);
    assert.equal(again.status, 200);
    assert.ok(existsSync(previewFile), 'превью старого вложения сохранено при первом показе');

    // ночная уборка файлов без записи в базе превью не трогает
    const { sweepOrphanFiles } = await import('../server/maintenance.js');
    sweepOrphanFiles(db, join(dir, 'uploads'), Date.now() + 3 * 86400000);
    assert.ok(existsSync(previewFile), 'превью не ушло в карантин');

    // не картинка — 415, чужая сделка — как у просмотра
    const doc = await upload(Buffer.from('%PDF-1.4 test'), 'doc.pdf', 'application/pdf');
    assert.equal((await get(`/attachments/${doc}/preview`)).status, 415);
    request.cookie = '';
    assert.equal((await fetch(`${base}/attachments/${id}/preview`)).status, 401);
  } finally {
    await close();
  }
});
