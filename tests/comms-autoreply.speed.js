// Необязательный замер на копии базы scripts/seed-scale.mjs:
// node --test tests/comms-autoreply.speed.js с AUTOREPLY_SCALE=/tmp/scale.db
import { temporaryDb } from './autoreply-test-db.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';

test('приём входящего сообщения на большой базе', { skip: !process.env.AUTOREPLY_SCALE }, async t => {
  const file = temporaryDb();
  copyFileSync(process.env.AUTOREPLY_SCALE, file);
  const { keyPrefix, newKeyToken, sha256 } = await import('../server/integrations/api-keys.js');
  const { app, db } = await import('../server/index.js');
  assert.equal(db.name, file);
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
  });
  const token = newKeyToken();
  const key = db
    .prepare("INSERT INTO api_keys(name,token_hash,prefix,scopes_json) VALUES ('Тест',?,?,?)")
    .run(sha256(token), keyPrefix(token), '["comms:write"]').lastInsertRowid;
  const hook = db
    .prepare(
      "INSERT INTO webhook_endpoints(name,url,secret,events_json) VALUES ('Тест','https://example.test/','test',?)",
    )
    .run('["message.send"]').lastInsertRowid;
  const link = db
    .prepare(
      "INSERT INTO integration_links(name,kind,channels_json,api_key_id,webhook_endpoint_id) VALUES ('Тест','messaging',?,?,?)",
    )
    .run('["telegram"]', key, hook).lastInsertRowid;
  const url = 'http://127.0.0.1:' + server.address().port + '/api/v1/messages';
  const deal_id = db.prepare('SELECT min(id) FROM deals').pluck().get();
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
  // Клиент в том же процессе прочтёт ответ только после setImmediate. Замеряем до отправки ответа сервером.
  let seq = 0,
    elapsed;
  server.prependListener('request', (_req, res) => {
    const start = performance.now();
    res.once('finish', () => {
      elapsed = performance.now() - start;
    });
  });
  async function measure(n) {
    const times = [];
    for (let i = 0; i < n; i++) {
      const body = JSON.stringify({
        channel: 'telegram',
        text: 'Сколько стоит?',
        external_id: String(++seq),
        direction: 'incoming',
        deal_id,
        peer: 'peer' + seq,
      });
      const response = await fetch(url, { headers, method: 'POST', body });
      await response.text();
      times.push(elapsed);
      assert.equal(response.status, 201);
    }
    return times;
  }
  await measure(50);
  const median = times => times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(3);
  const before = await measure(200);
  t.diagnostic('Без правил, 200 POST, медиана мс ' + median(before));
  db.prepare(
    "INSERT INTO autoreply_rules (integration_id,kind,keywords_json,text,enabled) VALUES (?,'keywords',?,'Ответ',1)",
  ).run(link, '["сколько стоит"]');
  // По 20 разных собеседников в каждой серии, не упираясь в минутный предел.
  const times = [];
  for (let i = 0; i < 10; i++) {
    db.prepare('DELETE FROM autoreply_state WHERE integration_id=?').run(link);
    times.push(...(await measure(20)));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(db.prepare('SELECT count(*) FROM autoreply_state WHERE integration_id=?').pluck().get(link), 20);
  }
  t.diagnostic('Со срабатыванием, 200 POST, медиана мс ' + median(times));
});
