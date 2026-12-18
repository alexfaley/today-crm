import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi } from './api-harness.mjs';
import { fillMessageTemplate } from '../src/message-template.js';
import { settingsSections } from '../src/settings-sections.js';

const api = await startApi('comms-templates');
const { admin, db } = api;
const { roleForRights } = await import('../server/access/migrate.js');
const path = '/settings/message-templates';
const example = { name: 'Приветствие', text: 'Здравствуйте, {имя}! Я {менеджер}.', sort_order: 2 };

test('шаблоны: подстановки не раскрываются повторно и не портят произвольный текст', () => {
  const text = '{имя} — {менеджер}\n{сделка} / {имя} / {прочее}';
  assert.equal(
    fillMessageTemplate(text, { contact: 'Анна $&', manager: 'Иван', deal: '{имя}' }),
    'Анна $& — Иван\n{имя} / Анна $& / {прочее}',
  );
  assert.equal(fillMessageTemplate('{имя}{менеджер}{сделка}', {}), '');
});

test('шаблоны: чтение из чата, управление настройками и пункт меню зависят от своих прав', async () => {
  const { client, user } = await api.addMember('Сотрудник');
  const role = async rights => {
    await admin.patch('/users/' + user.id, { role_id: roleForRights(db, rights, 'all') });
    const auth = await client.get('/me');
    assert.equal(
      settingsSections(auth).some(([key]) => key === 'message-templates'),
      rights.includes('settings.integrations'),
    );
  };
  await api.newClient().get('/message-templates', 401);
  for (const rights of [[], ['deals.edit'], ['see.notes'], ['settings.integrations']]) {
    await role(rights);
    await client.get('/message-templates', 403);
  }
  const created = await client.post(path, example, 201);
  await client.get(path);
  await role(['deals.edit', 'see.notes']);
  assert.deepEqual(await client.get('/message-templates'), [created]);
  await client.get(path, 403);
  await client.post(path, example, 403);
  await client.patch(path + '/' + created.id, { name: 'Другое' }, 403);
  await client.del(path + '/' + created.id, null, 403);
  const key = await admin.post('/me/keys', { kind: 'personal', name: 'Проверка' }, 201);
  const headers = { Authorization: 'Bearer ' + key.token };
  assert.equal((await admin.raw('/message-templates', { headers })).status, 403);
  assert.equal((await admin.raw(path, { method: 'POST', headers })).status, 403);
  await admin.del(path + '/' + created.id);
});

test('шаблоны: создание, правка, порядок, страницы, удаление и пределы полей', async () => {
  for (const bad of [
    { name: '' },
    { name: 'я'.repeat(121) },
    { text: '  ' },
    { text: 'я'.repeat(4097) },
    { sort_order: -1 },
    { sort_order: 0.5 },
  ])
    await admin.post(path, { ...example, ...bad }, 400);
  const a = await admin.post(path, example, 201);
  const b = await admin.post(path, { name: 'Прайс', text: 'Отправляю прайс' }, 201);
  const first = await admin.raw('/message-templates?limit=1');
  assert.equal(first.headers.get('x-total-count'), '2');
  assert.equal(first.headers.get('x-next-offset'), '1');
  assert.deepEqual(await first.json(), [b]);
  assert.deepEqual(await admin.get(path + '?limit=1&offset=1'), [a]);
  const edited = await admin.patch(path + '/' + a.id, { sort_order: 0, text: 'Готово' });
  assert.deepEqual(edited, { ...a, sort_order: 0, text: 'Готово' });
  assert.deepEqual(await admin.get(path), [edited, b]);
  await admin.patch(path + '/' + b.id, { text: '' }, 400);
  await admin.del(path + '/' + a.id);
  await admin.del(path + '/' + a.id, null, 404);
  await admin.patch(path + '/' + a.id, { name: 'Недоступен' }, 404);
  assert.deepEqual(await admin.get('/message-templates'), [b]);
});

test('продажа: успешный этап своей воронки и цена меняются вместе, ошибка не переносит сделку', async () => {
  const { stages } = await api.addPipeline();
  const active = stages.find(stage => stage.kind === 'active');
  const won = stages.find(stage => stage.kind === 'won');
  const { id } = await admin.post('/deals', { name: 'Пример', stage_id: active.id, price: 200 }, 201);
  const url = '/deals/' + id;
  await admin.patch(url, { stage_id: won.id, price: 99.5 }, 400);
  const before = await admin.get(url);
  assert.deepEqual([before.stage_id, before.price], [active.id, 200]);
  await admin.patch(url, { stage_id: won.id, price: 5000 });
  const after = await admin.get(url);
  assert.deepEqual([after.stage_id, after.price, after.pipeline_id], [won.id, 5000, active.pipeline_id]);
});
