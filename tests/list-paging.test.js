// Списки страницами (план п. 3): заявки, корзина, другие сделки, теги контактов. Проходим все
// страницы и сверяем с базой: каждая запись ровно один раз, общее число в X-Total-Count верное, поиск — на сервере.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('списки страницами: всё находится, ничего не повторяется', async () => {
  const { db, base, close } = await openServer('paging');
  // ответ целиком (данные и заголовки страниц), любой успешный статус
  const client = cookieClient(base, { lenient: true });
  const request = (path, method, body) => client.full(path, method, body);
  // все страницы по limit: ids по порядку и общее число с первой страницы
  const walk = async (path, limit = 40) => {
    const ids = [];
    let offset = 0,
      total = null;
    for (;;) {
      const page = await request(`${path}${path.includes('?') ? '&' : '?'}limit=${limit}&offset=${offset}`);
      total ??= page.total;
      assert.equal(page.total, total, path);
      ids.push(...page.data.map(item => item.id ?? item.tag));
      if (page.next == null) break;
      offset = Number(page.next);
    }
    assert.equal(ids.length, total, `${path}: число в X-Total-Count`);
    assert.equal(new Set(ids).size, ids.length, `${path}: без повторов`);
    return ids;
  };
  try {
    const admin = (
      await request('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' })
    ).data;
    const stage = db.prepare("SELECT id,pipeline_id FROM stages WHERE kind='active' ORDER BY id LIMIT 1").get();
    const pid = stage.pipeline_id;
    const company = db.prepare("INSERT INTO companies (name) VALUES ('Ромашка')").run().lastInsertRowid;
    const addDeal = db.prepare('INSERT INTO deals (name,stage_id,company_id,owner_id) VALUES (?,?,?,?)');
    const deals = [];
    for (let i = 0; i < 130; i++)
      deals.push(Number(addDeal.run(`Сделка ${i}`, stage.id, company, admin.id).lastInsertRowid));

    // заявки: 3 вкладки, поиск по имени, телефону, почте
    const addLead = db.prepare(
      'INSERT INTO inbox_leads (pipeline_id,title,contact_name,phone,email,status) VALUES (?,?,?,?,?,?)',
    );
    for (let i = 0; i < 620; i++)
      addLead.run(
        pid,
        `Заявка ${i}`,
        i % 7 ? `Имя ${i}` : `Ёлкин ${i}`,
        `+7 900 ${1000 + i}`,
        `l${i}@x.test`,
        ['pending', 'accepted', 'rejected'][i % 3],
      );
    for (const state of ['pending', 'accepted', 'rejected', 'all']) {
      const want = db
        .prepare(
          `SELECT id FROM inbox_leads WHERE pipeline_id=? ${state === 'all' ? '' : 'AND status=?'} ORDER BY id DESC`,
        )
        .all(...(state === 'all' ? [pid] : [pid, state]))
        .map(row => row.id);
      assert.deepEqual(await walk(`/inbox?pipeline_id=${pid}&state=${state}`, 100), want, `заявки ${state}`);
    }
    const elkin = await walk(`/inbox?pipeline_id=${pid}&state=all&q=${encodeURIComponent('ЁЛКИН')}`);
    assert.equal(
      elkin.length,
      db.prepare("SELECT COUNT(*) n FROM inbox_leads WHERE contact_name LIKE 'Ёлкин%'").get().n,
    );
    assert.equal((await walk(`/inbox?pipeline_id=${pid}&state=all&q=${encodeURIComponent('900 1007')}`)).length, 1);
    // телефон в любом написании и «е» вместо «ё», как в поиске контактов
    assert.equal((await walk(`/inbox?pipeline_id=${pid}&state=all&q=${encodeURIComponent('(900) 10-07')}`)).length, 1);
    assert.equal(
      (await walk(`/inbox?pipeline_id=${pid}&state=all&q=${encodeURIComponent('елкин')}`)).length,
      elkin.length,
    );
    // без limit — как раньше, до 500 (старые клиенты API), но с общим числом
    const legacy = await request(`/inbox?pipeline_id=${pid}&state=all`);
    assert.equal(legacy.data.length, 500);
    assert.equal(legacy.total, 620);

    // другие сделки компании: 129 штук, страницами
    const related = await walk(`/deals/${deals[0]}/related`);
    assert.deepEqual(
      related.sort((a, b) => a - b),
      deals.slice(1),
    );
    const card = (await request(`/deals/${deals[0]}`)).data;
    assert.equal(card.related_deals.length, 100);
    assert.equal(card.related_total, 129);

    // корзина: сделки, задачи, контакты
    db.prepare("UPDATE deals SET deleted_at=datetime('now') WHERE id>?").run(deals[9]);
    const trashDeals = await walk('/trash/deals', 50);
    assert.equal(trashDeals.length, 120);
    const addTask = db.prepare("INSERT INTO tasks (title,owner_id,deleted_at) VALUES (?,?,datetime('now'))");
    for (let i = 0; i < 75; i++) addTask.run(`Задача ${i}`, admin.id);
    assert.equal((await walk('/trash/tasks', 50)).length, 75);
    const addContact = db.prepare('INSERT INTO contacts (name,tags,deleted_at) VALUES (?,?,?)');
    for (let i = 0; i < 160; i++)
      addContact.run(`Контакт ${i}`, `тег-${i}, общий`, i < 60 ? new Date().toISOString() : null);
    assert.equal((await walk('/trash/entities?kind=contact', 50)).length, 60);

    // теги контактов: 101 живой тег — все находятся страницами и поиском
    const tags = await walk('/entity-tags?kind=contact', 30);
    assert.equal(tags.length, 101);
    assert.equal(tags[0], 'общий');
    assert.deepEqual(await walk(`/entity-tags?kind=contact&q=${encodeURIComponent('ТЕГ-159')}`), ['тег-159']);
  } finally {
    await close();
  }
});
