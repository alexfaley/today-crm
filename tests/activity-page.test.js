// Ленты сделки, контакта и компании: карточка несёт последние 100 изменений и общее число, более ранние
// приходят страницами по before; пройдя все страницы, получаем каждое изменение ровно один раз.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { entityHistoryItems } from '../src/entity-history-filter.js';
import { cookieClient, openServer } from './api-harness.mjs';

test('ленты: последние изменения в карточке, ранние — страницами без пропусков и повторов', async () => {
  const { db, base, close } = await openServer('activity');
  // ответ целиком (статус, данные, X-Total-Count), статус проверяет сам тест
  const client = cookieClient(base);
  const request = (path, method, body) => client.full(path, method, body, null);
  try {
    await request('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' });
    const stage = db.prepare("SELECT id FROM stages WHERE kind='active' ORDER BY id LIMIT 1").get().id;
    const contact = (await request('/contacts', 'POST', { name: 'Анна' })).data;
    const company = (await request('/companies', 'POST', { name: 'Ромашка' })).data;
    const deal = (await request('/deals', 'POST', { name: 'Большая история', stage_id: stage })).data;
    const addDeal = db.prepare("INSERT INTO activity (deal_id,event,created_at) VALUES (?,?,datetime('now'))");
    const addEntity = db.prepare(
      "INSERT INTO entity_activity (entity_type,entity_id,event,created_at) VALUES (?,?,?,datetime('now'))",
    );
    for (let i = 0; i < 250; i++) {
      addDeal.run(deal.id, `Изменение ${i}`);
      addEntity.run('contact', contact.id, `Изменение ${i}`);
      addEntity.run('company', company.id, `Изменение ${i}`);
    }
    for (const [card, path] of [
      [`/deals/${deal.id}`, `/deals/${deal.id}/activity`],
      [`/contacts/${contact.id}`, `/contacts/${contact.id}/activity`],
      [`/companies/${company.id}`, `/companies/${company.id}/activity`],
    ]) {
      const first = (await request(card)).data;
      const all = db
        .prepare(
          path.startsWith('/deals')
            ? 'SELECT id FROM activity WHERE deal_id=? ORDER BY id DESC'
            : `SELECT id FROM entity_activity WHERE entity_type='${path.startsWith('/contacts') ? 'contact' : 'company'}' AND entity_id=? ORDER BY id DESC`,
        )
        .all(Number(path.split('/')[2]))
        .map(row => row.id);
      assert.equal(first.activity.length, 100, card);
      assert.equal(first.activity_total, all.length, card);
      // новое событие после открытия карточки не создаёт ни пропуска, ни повтора: страницы идут от самого раннего
      if (path.startsWith('/deals')) addDeal.run(deal.id, 'Изменение после открытия');
      const seen = first.activity.map(item => item.id);
      while (seen.length < all.length) {
        const page = await request(`${path}?before=${seen.at(-1)}`);
        assert.equal(page.status, 200);
        assert.ok(page.data.length > 0 && page.data.length <= 100);
        seen.push(...page.data.map(item => item.id));
      }
      assert.deepEqual(seen, all, card);
      assert.equal((await request(`${path}?before=${all.at(-1)}`)).data.length, 0);
    }
    // чужой или удалённой записи нет
    assert.equal((await request('/contacts/999999/activity')).status, 404);
    assert.equal((await request('/deals/999999/activity')).status, 404);
  } finally {
    await close();
  }
});

test('история контакта: строка «ранние изменения» на месте, где кончаются загруженные', () => {
  const entity = {
    created_at: '2026-10-01 09:00:00',
    activity: [
      { id: 7, event: 'Изменён телефон', created_at: '2026-10-05 09:00:00' },
      { id: 5, event: 'Изменён ответственный', created_at: '2026-10-03 09:00:00' },
    ],
    timeline_notes: [{ id: 2, body: 'Старая заметка', created_at: '2026-10-02 09:00:00' }],
  };
  // всё загружено — своё «Контакт создан» в конце
  assert.deepEqual(
    entityHistoryItems(entity, 'contact').map(item => item.type + item.id),
    ['event7', 'event5', 'note2', 'event0'],
  );
  // есть незагруженные — строка дозагрузки сразу после самого раннего загруженного, «создан» не выдумываем
  assert.deepEqual(
    entityHistoryItems(entity, 'contact', '', 'all', 40).map(item => item.type + item.id),
    ['event7', 'event5', 'more-1', 'note2'],
  );
  assert.deepEqual(
    entityHistoryItems(entity, 'contact', '', 'note', 40).map(item => item.type),
    ['note'],
  );
});
