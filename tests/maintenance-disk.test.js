// «Обслуживание»: шкала диска и сжатие PNG. Шкала и предупреждения — только администраторам,
// пороги 70, 80, 90, 95, 100%; с 90% — красная цифра у «Настроек» (уведомление).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diskLevel, diskNotice } from '../server/maintenance.js';
import { cookieClient, openServer } from './api-harness.mjs';

const GB = 1024 ** 3;
const space = usedPercent => ({ disk_total: 100 * GB, disk_free: (100 - usedPercent) * GB });

test('пороги заполнения диска и текст предупреждения', () => {
  assert.equal(diskLevel(space(69)), 0);
  assert.equal(diskLevel(space(70)), 70);
  assert.equal(diskLevel(space(85)), 80);
  assert.equal(diskLevel(space(92)), 90);
  assert.equal(diskLevel(space(97)), 95);
  assert.equal(diskLevel(space(100)), 100);
  assert.equal(diskLevel({ disk_total: 0, disk_free: 0 }), 0, 'диск не прочитан — без предупреждений');
  assert.equal(diskNotice(space(85)), null, 'до 90% — без красной цифры');
  const notice = diskNotice(space(92));
  assert.equal(notice.id, 'disk');
  assert.equal(notice.count, 1);
  assert.match(notice.title, /92%/);
  assert.match(diskNotice(space(100)).title, /заполнен/);
});

test('маршруты «Обслуживания»: диск, настройки и запуск сжатия — только администратору', async () => {
  const { db, base, close } = await openServer('disk');
  const request = cookieClient(base);
  const { roleForOld } = await import('../server/access/migrate.js');
  try {
    await request('/setup', 'POST', { name: 'Admin', email: 'admin@example.test', password: 'passphrase-for-tests' });
    const data = await request('/maintenance');
    assert.ok(data.now.disk_total > 0 && data.now.disk_free > 0, 'диск прочитан');
    assert.deepEqual(data.compress.settings, { enabled: true, day: 0, hour: 2 });
    assert.equal(data.compress.running, false);
    assert.ok(Date.parse(data.compress.next) > Date.now());

    await request('/maintenance/compress', 'PUT', { enabled: false, day: 6, hour: 1 });
    assert.deepEqual((await request('/maintenance')).compress.settings, { enabled: false, day: 6, hour: 1 });
    await request('/maintenance/compress', 'PUT', { enabled: true, day: 6, hour: 5 }, 400);
    assert.equal((await request('/maintenance/compress/run', 'POST', {}, 202)).started, true);

    await request(
      '/users',
      'POST',
      {
        name: 'Ольга',
        email: 'o@example.test',
        password: 'olga-password-1',
        role_id: roleForOld(db, { role: 'member' }),
      },
      201,
    );
    request.cookie = '';
    await request('/login', 'POST', { email: 'o@example.test', password: 'olga-password-1' });
    await request('/maintenance', 'GET', null, 403);
    await request('/maintenance/compress/run', 'POST', {}, 403);
  } finally {
    await close();
  }
});
