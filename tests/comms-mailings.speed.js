// Проверяем на копии, без подключения к сети и без изменения исходной базы.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('отбор 2 000 адресатов и такт рассылки', { skip: !process.env.MAILING_SCALE }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'today-mailing-scale-'));
  const file = join(dir, 'copy.db');
  copyFileSync(process.env.MAILING_SCALE, file);
  Object.assign(process.env, {
    DATABASE_PATH: file,
    UPLOAD_DIR: join(dir, 'uploads'),
    NODE_ENV: 'test',
    TODAY_CRM_WEBHOOK_WORKER: '0',
  });
  const { db } = await import('../server/index.js');
  const { selectRecipients, recipientsQuery } = await import('../server/comms/mailing-recipients.js');
  const { mailingTick } = await import('../server/comms/mailing-queue.js');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const user = db.prepare("SELECT id FROM users WHERE email='load01@load.test'").get();
  const link = db.prepare("SELECT id FROM integration_links WHERE kind='messaging'").pluck().get();
  const hook = db
    .prepare(
      `INSERT INTO webhook_endpoints(name,url,secret,events_json)
    VALUES ('Тест','https://example.test/','test','["message.send"]')`,
    )
    .run().lastInsertRowid;
  db.prepare('UPDATE integration_links SET webhook_endpoint_id=? WHERE id=?').run(hook, link);
  const id = db
    .prepare(
      `INSERT INTO mailings(creator_id,integration_id,channel,name,text,filters,pause_sec,start_time,end_time,state,total)
    VALUES (?,?,'telegram','Проверка','Добрый день, {имя}!','{}',20,'10:00','20:00','running',2000)`,
    )
    .run(user.id, link).lastInsertRowid;
  const mailing = db.prepare('SELECT * FROM mailings WHERE id=?').get(id);
  const now = Date.parse('2026-12-16T08:00:00Z');
  function bench(title, fn) {
    const times = [];
    let result;
    for (let i = 0; i < 32; i++) {
      const start = performance.now();
      result = fn(i);
      if (i >= 2) times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    t.diagnostic(title + ' (мс) p50 ' + times[14].toFixed(3) + ', p95 ' + times[28].toFixed(3));
    return result;
  }
  for (const integration_id of [link, link + 1]) {
    const { sql, params } = recipientsQuery({ user }, { ...mailing, integration_id }, now);
    for (const index of ['idx_comms_chats_channel', 'idx_mailing_account']) {
      const q = db.prepare(sql.replace('idx_mailing_account', index));
      bench(index + (link === integration_id ? ' — 2 000' : ' — пусто'), () => q.all(params));
    }
  }
  const rows = bench('отбор с исключением дублей', () => selectRecipients({ user }, mailing, now));
  assert.equal(rows.length, 2000);
  const insert = db.prepare(
    'INSERT INTO mailing_recipients(mailing_id,seq,deal_id,conv_key,contact_id) VALUES (?,?,?,?,?)',
  );
  db.transaction(() => rows.forEach((r, i) => insert.run(id, i + 1, r.deal_id, r.conv_key, r.contact_id)))();
  let last;
  const sent = db.prepare("UPDATE deal_communications SET status='sent' WHERE id=?");
  const times = [];
  for (let i = 0; i < 32; i++) {
    if (last) sent.run(last);
    const start = performance.now();
    last = mailingTick(new Date(now + i * 31000));
    if (i >= 2) times.push(performance.now() - start);
    assert.ok(last);
  }
  times.sort((a, b) => a - b);
  t.diagnostic('такт (мс) p50 ' + times[14].toFixed(3) + ', p95 ' + times[28].toFixed(3));
});
