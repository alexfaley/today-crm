// Ворота сервера перед маршрутами: запись только со своего сайта и предел тела JSON-запроса в 1 МБ.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApi, uniq } from './api-harness.mjs';

const api = await startApi('server-gates');
const KB = 1024;

const postDeal = (size, name) =>
  api.admin.raw('/deals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, pipeline_id: api.pipeline.id, stage_id: api.stages[0].id, pad: 'x'.repeat(size) }),
  });

test('тело меньше 1 МБ доходит до маршрута', async () => {
  const name = uniq('Сделка у предела');
  const reply = await postDeal(1000 * KB, name);
  assert.equal(reply.status, 201, await reply.text());
  assert.equal(api.db.prepare('SELECT count(*) AS n FROM deals WHERE name = ?').get(name).n, 1);
});

test('тело больше 1 МБ не доходит до маршрута', async () => {
  const name = uniq('Сделка за пределом');
  const reply = await postDeal(1030 * KB, name);
  // 413 с понятным текстом; «Ошибка сервера» (500) и запись в журнал ошибок были бы ложной тревогой
  assert.equal(reply.status, 413);
  assert.deepEqual(await reply.json(), { error: 'Запрос больше 1 МБ: сократите текст или отправьте данные частями' });
  const left = api.db.prepare('SELECT count(*) AS n FROM deals WHERE name = ?').get(name).n;
  assert.equal(left, 0);
});

test('большое тело загрузки таблиц — 413 с понятным текстом', async () => {
  const reply = await api.admin.raw('/import/plans', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pad: 'x'.repeat(1100 * KB) }),
  });
  assert.equal(reply.status, 413);
  assert.match((await reply.json()).error, /больше 1 МБ/);
});

// запись в /api: Origin или Referer — тот же хост, Sec-Fetch-Site не cross-site и не same-site
const writeWith = headers =>
  api.admin.raw('/deals', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      name: uniq('Сделка с заголовками'),
      pipeline_id: api.pipeline.id,
      stage_id: api.stages[0].id,
    }),
  });
const host = new URL(api.base).host;

test('запись со своего сайта проходит', async () => {
  for (const headers of [
    {},
    { Origin: `http://${host}` },
    { Referer: `http://${host}/deals/1` },
    { Origin: `http://${host}`, 'Sec-Fetch-Site': 'same-origin' },
    { 'Sec-Fetch-Site': 'none' },
    // Origin важнее Referer
    { Origin: `http://${host}`, Referer: 'https://evil.example/' },
  ])
    assert.equal((await writeWith(headers)).status, 201, JSON.stringify(headers));
});

test('запись с чужого сайта — 403', async () => {
  const foreign = { error: 'Запрос с другого сайта отклонён' };
  for (const headers of [
    { Origin: 'https://evil.example' },
    { Referer: 'https://evil.example/page' },
    { Origin: `http://${host}`, 'Sec-Fetch-Site': 'cross-site' },
    { 'Sec-Fetch-Site': 'same-site' },
  ]) {
    const reply = await writeWith(headers);
    assert.deepEqual([reply.status, await reply.json()], [403, foreign], JSON.stringify(headers));
  }
  const broken = await writeWith({ Origin: 'not a url' });
  assert.deepEqual([broken.status, await broken.json()], [403, { error: 'Неверный Origin' }]);
});

test('чтение с чужого сайта не останавливается', async () => {
  const reply = await api.admin.raw('/pipelines', {
    headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(reply.status, 200);
});
