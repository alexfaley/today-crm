// Еженедельное сжатие PNG в JPEG силами самой CRM («не хочу забивать место на сервере»;
// PLAN.md, бэклог): непрозрачные PNG → JPEG 85% того же размера, прозрачные и те, где JPEG больше, не трогаем.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { PNG } = require('../vendor/pngjs-7.0.0/lib/png.js');

// картинка «как скриншот с фото»: шум даёт PNG тяжелее JPEG
function png(width, height, pixel) {
  const image = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) image.data.set(pixel(i), i * 4);
  return PNG.sync.write(image, { colorType: 6 });
}
let seed = 7;
const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 256;

test('сжатие PNG: непрозрачный — в JPEG с превью, прозрачный и мелкий — как были; итог и расписание', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-png-'));
  const uploads = join(dir, 'uploads');
  process.env.DATABASE_PATH = join(dir, 'crm.db');
  process.env.UPLOAD_DIR = uploads;
  process.env.NODE_ENV = 'test';
  const { db } = await import('../server/core.js');
  const { compressPngs, compressSettings, saveCompressSettings, nextCompressAt, lastCompress } =
    await import('../server/png-compress.js');
  const { previewName } = await import('../server/image-clean.js');
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(uploads, { recursive: true });
    const deal = db
      .prepare("INSERT INTO deals (name,stage_id) VALUES ('Сделка',(SELECT id FROM stages LIMIT 1))")
      .run().lastInsertRowid;
    const add = (name, bytes) => {
      const stored = `f-${name}`;
      writeFileSync(join(uploads, stored), bytes);
      return db
        .prepare(
          "INSERT INTO attachments (entity_type,entity_id,filename,mime_type,byte_size,stored_name) VALUES ('deal',?,?,?,?,?)",
        )
        .run(deal, name, 'image/png', bytes.length, stored).lastInsertRowid;
    };
    const opaque = png(240, 160, () => [random(), random(), random(), 255]);
    const photo = add('Скриншот.png', opaque);
    const glass = add(
      'Логотип.png',
      png(120, 80, () => [random(), random(), random(), 128]),
    );
    const flat = add(
      'Точка.png',
      png(8, 8, () => [10, 20, 30, 255]),
    );

    const summary = await compressPngs(db, uploads, { pauseMs: 0 });
    assert.equal(summary.files, 1);
    assert.equal(summary.skipped_alpha, 1);
    assert.equal(summary.skipped_bigger, 1);
    assert.equal(summary.failed, 0);
    assert.ok(summary.saved_bytes > 0);

    const row = db.prepare('SELECT * FROM attachments WHERE id=?').get(photo);
    assert.equal(row.mime_type, 'image/jpeg');
    assert.equal(row.filename, 'Скриншот.jpg');
    assert.notEqual(row.stored_name, 'f-Скриншот.png');
    const bytes = readFileSync(join(uploads, row.stored_name));
    assert.equal(row.byte_size, bytes.length);
    assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'JPEG');
    assert.ok(bytes.length < opaque.length);
    assert.equal(existsSync(join(uploads, 'f-Скриншот.png')), false, 'старый файл удалён');
    assert.ok(existsSync(join(uploads, previewName(row.stored_name))), 'превью собрано');
    for (const [id, name] of [
      [glass, 'f-Логотип.png'],
      [flat, 'f-Точка.png'],
    ]) {
      const kept = db.prepare('SELECT * FROM attachments WHERE id=?').get(id);
      assert.equal(kept.mime_type, 'image/png');
      assert.equal(kept.stored_name, name);
      assert.ok(existsSync(join(uploads, name)));
    }
    assert.equal(lastCompress(db).files, 1, 'итог прогона сохранён');
    const again = await compressPngs(db, uploads, { pauseMs: 0 });
    assert.equal(again.files, 0, 'повтор ничего не трогает');

    // настройки: по умолчанию включено, ночь на воскресенье 02:00 МСК (до обслуживания 03:00 и копий 03:50)
    assert.deepEqual(compressSettings(db), { enabled: true, day: 0, hour: 2 });
    assert.equal(
      nextCompressAt({ enabled: true, day: 0, hour: 2 }, new Date('2026-12-02T10:00:00Z')).toISOString(),
      '2026-12-05T23:00:00.000Z',
      'среда → воскресенье 02:00 МСК',
    );
    assert.equal(saveCompressSettings(db, { enabled: false, day: 3, hour: 1 }), null);
    assert.deepEqual(compressSettings(db), { enabled: false, day: 3, hour: 1 });
    assert.match(saveCompressSettings(db, { enabled: true, day: 9, hour: 2 }), /день/);
    assert.match(saveCompressSettings(db, { enabled: true, day: 1, hour: 4 }), /час/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
