import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { cookieClient, openServer, ADMIN_LOGIN } from './api-harness.mjs';

test('облако: диск компании, порог уведомления и отказ до записи файла', async t => {
  const { base, dir, db } = await openServer('company-disk', { TODAY_CRM_COMPANY_DISK: '1' });
  const call = cookieClient(base);
  await call('/setup', 'POST', { name: 'Админ', ...ADMIN_LOGIN });
  const pipeline = await call('/pipelines', 'POST', { name: 'Продажи' }, 201);
  const [stage] = await call('/stages?pipeline_id=' + pipeline.id);
  const deal = await call('/deals', 'POST', { name: 'Сделка', stage_id: stage.id }, 201);

  let free = 103;
  const stat = t.mock.method(fs, 'statfsSync', () => ({ blocks: 1152, bavail: free, bsize: 1024 ** 2 }));
  syncBuiltinESMExports();
  t.after(() => {
    stat.mock.restore();
    syncBuiltinESMExports();
  });
  const notice = async () => (await call('/notifications')).find(row => row.id === 'disk');
  assert.equal(await notice(), undefined);
  free = 102;
  const { now } = await call('/maintenance');
  assert.equal(now.company_disk, true);
  assert.equal(now.disk_total, 1024 ** 3);
  assert.equal(now.disk_free, 102 * 1024 ** 2);
  assert.match((await notice()).title, /компании заполнено на 90%/);
  const upload = status =>
    call('/attachments/deal/' + deal.id, 'POST', Buffer.from('file'), status, {
      'Content-Type': 'application/octet-stream',
      'x-file-name': 'file.txt',
    });
  const files = () => fs.readdirSync(dir + '/uploads');
  const before = files();
  free = 8;
  assert.match((await upload(507)).error, /1 ГБ/);
  assert.deepEqual(files(), before);
  assert.equal(db.prepare('SELECT count(*) n FROM attachments').get().n, 0);
  free = 0;
  assert.equal((await notice()).level, 100);
  free = 500;
  assert.equal(await notice(), undefined);
  await upload(201);
});
