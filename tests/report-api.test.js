// API для отчётов (/api/v4/*) и экраны — две двери, один двигатель: на одинаковых фильтрах и поиске они отдают одни
// и те же записи. Плюс разделы, которых раньше в v4 не было (Неразобранное, журнал, корзина), и подсчёт с группировкой:
// числа и суммы групп сходятся с базой.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieClient, openServer } from './api-harness.mjs';

test('API для отчётов: те же записи, что на экране, новые разделы и подсчёт сходятся с базой', async () => {
  const { db, base, close } = await openServer('report-api');
  // сессия администратора; к /v4/… ещё и ключ, когда он выпущен; годится любой успешный статус
  let bearer = '';
  const client = cookieClient(base, { lenient: true });
  const request = (path, method, body) =>
    client(
      path,
      method,
      body,
      undefined,
      bearer && path.startsWith('/v4/') ? { Authorization: `Bearer ${bearer}` } : {},
    );
  // все страницы списка v4 → номера записей
  const v4all = async (path, key) => {
    const out = [];
    for (let page = 1; ; page++) {
      const body = await request(`${path}${path.includes('?') ? '&' : '?'}limit=50&page=${page}`);
      if (!body) break;
      out.push(...body._embedded[key].map(item => item.id));
      if (!body._links.next) break;
    }
    return out;
  };
  const sorted = list => [...list].sort((a, b) => (a > b ? 1 : a < b ? -1 : 0));
  // сравнение пустого с пустым ничего не доказывает: экран должен что-то найти
  const found = (list, what = '') => {
    assert.ok(list.length > 0, `экран ничего не нашёл: ${what}`);
    return sorted(list);
  };
  const enc = encodeURIComponent;
  try {
    const admin = await request('/setup', 'POST', {
      name: 'Админ',
      email: 'a@example.test',
      password: 'passphrase-for-tests',
    });
    const key = await request('/integrations/keys', 'POST', { name: 'Отчёты', scopes: ['crm:read'] });
    bearer = key.token;
    const pid = db.prepare('SELECT id FROM pipelines ORDER BY id LIMIT 1').get().id;
    const stages = db.prepare('SELECT id,kind FROM stages WHERE pipeline_id=? ORDER BY sort_order,id').all(pid);
    const active = stages.filter(s => s.kind === 'active'),
      won = stages.find(s => s.kind === 'won'),
      lost = stages.find(s => s.kind === 'lost');

    // данные: компании, контакты, сделки с тегами, источниками, своим полем; задачи; заявки; журнал
    const companies = ['Ромашка', 'Лютик', 'Ёлка'].map(
      (name, i) =>
        db
          .prepare('INSERT INTO companies (name,phone,tags) VALUES (?,?,?)')
          .run(name, `+7 495 000-00-0${i}`, i ? '' : 'Партнёр').lastInsertRowid,
    );
    const contacts = [];
    for (let i = 0; i < 40; i++)
      contacts.push(
        Number(
          db
            .prepare('INSERT INTO contacts (name,phone,email,company_id,tags,owner_id) VALUES (?,?,?,?,?,?)')
            .run(
              i % 5 ? `Иван ${i}` : `Пётр ${i}`,
              `+7 (900) 100-${String(i).padStart(2, '0')}-00`,
              `c${i}@x.test`,
              companies[i % 3],
              i % 4 ? 'ЛПР' : 'ЛПР, Встреча',
              i % 2 ? admin.id : null,
            ).lastInsertRowid,
        ),
      );
    const field = Number(
      db.prepare("INSERT INTO custom_fields (entity_type,name,field_type) VALUES ('deal','Город','text')").run()
        .lastInsertRowid,
    );
    const deals = [];
    for (let i = 0; i < 120; i++) {
      const id = Number(
        db
          .prepare(
            'INSERT INTO deals (name,stage_id,price,owner_id,contact_id,company_id,source,tags) VALUES (?,?,?,?,?,?,?,?)',
          )
          .run(
            `Сделка ${i}`,
            active[i % active.length].id,
            i % 6 ? i * 100 : 0,
            i % 3 ? admin.id : null,
            contacts[i % contacts.length],
            companies[i % 3],
            ['Сайт', 'Звонок', ''][i % 3],
            ['VIP', 'VIP, Опт', '', 'опт'][i % 4],
          ).lastInsertRowid,
      );
      deals.push(id);
      db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(
        field,
        id,
        ['Москва', 'Казань', 'Пермь'][i % 3],
      );
    }
    for (const id of deals.slice(0, 15)) db.prepare('UPDATE deals SET stage_id=? WHERE id=?').run(won.id, id);
    for (const id of deals.slice(15, 25)) db.prepare('UPDATE deals SET stage_id=? WHERE id=?').run(lost.id, id);
    db.prepare("UPDATE deals SET deleted_at=datetime('now') WHERE id IN (?,?,?,?)").run(...deals.slice(110, 114));
    const addTask = db.prepare(
      'INSERT INTO tasks (title,task_type,due_at,completed_at,deal_id,contact_id,owner_id,important) VALUES (?,?,?,?,?,?,?,?)',
    );
    for (let i = 0; i < 70; i++)
      addTask.run(
        `Задача ${i}`,
        ['Звонок', 'Встреча', 'Связаться'][i % 3],
        i % 4 ? `2026-11-${String((i % 28) + 1).padStart(2, '0')}T09:00:00.000Z` : null,
        i % 5 ? null : '2026-11-20 10:00:00',
        i % 2 ? deals[i] : null,
        i % 2 ? null : contacts[i % 40],
        i % 3 ? admin.id : null,
        i % 7 ? 0 : 1,
      );
    // задача удалённой сделки не видна ни на экране, ни в API
    addTask.run('На удалённой сделке', 'Звонок', null, null, deals[111], null, admin.id, 0);
    const addLead = db.prepare(
      'INSERT INTO inbox_leads (pipeline_id,title,contact_name,phone,status,source) VALUES (?,?,?,?,?,?)',
    );
    for (let i = 0; i < 33; i++)
      addLead.run(
        pid,
        `Заявка ${i}`,
        `Имя ${i}`,
        `+7 911 ${1000 + i}`,
        ['pending', 'accepted', 'rejected'][i % 3],
        i % 2 ? 'Форма' : '',
      );
    for (let i = 0; i < 90; i++)
      db.prepare('INSERT INTO activity (deal_id,user_id,event) VALUES (?,?,?)').run(
        deals[i % 120],
        admin.id,
        `Правка ${i}`,
      );
    for (let i = 0; i < 25; i++)
      db.prepare("INSERT INTO entity_activity (entity_type,entity_id,user_id,event) VALUES ('contact',?,?,?)").run(
        contacts[i],
        admin.id,
        `Контакт правка ${i}`,
      );

    // 1. сделки: поиск строки «Поиск и фильтр» и фильтры доски — те же записи
    for (const q of ['Пётр', 'Ромашка', '900 100-05', 'Сделка 1', 'опт', 'Казань'])
      assert.deepEqual(
        sorted(await v4all(`/v4/leads?query=${enc(q)}`, 'leads')),
        found(
          (await request(`/deals?pipeline_id=any&limit=3000&q=${enc(q)}`)).map(d => d.id),
          q,
        ),
        `поиск сделок «${q}»`,
      );
    const screenFilter = { tags: ['VIP'], priceFrom: 500, preset: 'open', fields: { [field]: 'моск' } };
    assert.deepEqual(
      sorted(
        await v4all(
          `/v4/leads?filter[tags][]=VIP&filter[price][from]=500&filter[preset]=open&filter[custom_fields][${field}]=${enc('моск')}`,
          'leads',
        ),
      ),
      found(
        (await request(`/deals?pipeline_id=any&limit=3000&filter=${enc(JSON.stringify(screenFilter))}`)).map(d => d.id),
      ),
      'фильтр доски',
    );
    assert.equal((await v4all('/v4/leads?with=only_deleted', 'leads')).length, 4, 'корзина сделок');
    const closedNow = await v4all(`/v4/leads?filter[closed_at][from]=${Math.floor(Date.now() / 1000) - 3600}`, 'leads');
    assert.equal(closedNow.length, 25, 'закрытые за последний час: 15 успешных и 10 отказов');

    // 2. задачи: экран «все» и API без фильтра, поиск
    const screenTasks = (await request('/tasks?state=all&limit=3000')).map(t => t.id);
    assert.deepEqual(sorted(await v4all('/v4/tasks', 'tasks')), sorted(screenTasks), 'все задачи');
    assert.ok(!screenTasks.includes(db.prepare("SELECT id FROM tasks WHERE title='На удалённой сделке'").get().id));
    for (const q of ['Задача 1', 'Сделка 3', 'Иван'])
      assert.deepEqual(
        sorted(await v4all(`/v4/tasks?query=${enc(q)}`, 'tasks')),
        found(
          (await request(`/tasks?state=all&limit=3000&q=${enc(q)}`)).map(t => t.id),
          q,
        ),
        `поиск задач «${q}»`,
      );

    // 3. контакты и компании: список экрана и API
    for (const q of ['Пётр', '900 100 07', 'Ромашка', 'встреча'])
      assert.deepEqual(
        sorted(await v4all(`/v4/contacts?query=${enc(q)}`, 'contacts')),
        found(
          (await request(`/entity-list?kind=contact&page_size=100&q=${enc(q)}`)).items.map(c => c.id),
          q,
        ),
        `поиск контактов «${q}»`,
      );
    assert.deepEqual(
      sorted(await v4all('/v4/contacts?filter[responsible_user_id][]=unassigned&filter[tags][]=Встреча', 'contacts')),
      found(
        (await request('/entity-list?kind=contact&page_size=100&owner_id=unassigned&tag=Встреча')).items.map(c => c.id),
      ),
      'фильтр контактов',
    );

    // 4. Неразобранное и журнал
    assert.equal((await request('/v4/leads/unsorted?limit=5'))._total_items, 11, 'ждут разбора');
    assert.equal((await request('/v4/leads/unsorted?filter[state]=all&limit=5'))._total_items, 33);
    assert.equal((await v4all('/v4/leads/unsorted?filter[state]=all&filter[source]=Форма', 'unsorted')).length, 16);
    const history = await request('/v4/today/history?limit=5');
    const live = db
      .prepare('SELECT COUNT(*) n FROM activity a JOIN deals d ON d.id=a.deal_id AND d.deleted_at IS NULL')
      .get().n;
    const contactRows = db.prepare("SELECT COUNT(*) n FROM entity_activity WHERE entity_type='contact'").get().n;
    const companyRows = db.prepare("SELECT COUNT(*) n FROM entity_activity WHERE entity_type='company'").get().n;
    assert.equal(history._total_items, live + contactRows + companyRows, 'журнал целиком');

    // 5. подсчёт с группировкой
    const groupsOf = async path => {
      const body = await request(path);
      assert.equal(body._has_more, false);
      return body;
    };
    const byStage = await groupsOf('/v4/today/aggregate?entity=leads&group_by[]=status_id');
    const want = db
      .prepare(
        'SELECT stage_id k,COUNT(*) n,COALESCE(SUM(COALESCE(price,0)),0) s FROM deals WHERE deleted_at IS NULL GROUP BY stage_id ORDER BY stage_id',
      )
      .all();
    assert.deepEqual(
      byStage._embedded.groups.map(g => [g.keys.status_id, g.count, g.price_sum]),
      want.map(r => [r.k, r.n, r.s]),
    );
    assert.equal(byStage._total.count, 116);
    const byTag = await groupsOf('/v4/today/aggregate?entity=leads&group_by[]=tag');
    const vip = byTag._embedded.groups.find(g => g.keys.tag === 'VIP');
    assert.equal(vip.count, (await v4all('/v4/leads?filter[tags][]=VIP', 'leads')).length, 'тег VIP');
    const opt = byTag._embedded.groups.filter(g => g.keys.tag.toLowerCase() === 'опт');
    assert.equal(opt.length, 2, 'теги «Опт» и «опт» — как записаны');
    const byMonth = await groupsOf('/v4/today/aggregate?entity=leads&group_by[]=created_month&group_by[]=status_kind');
    assert.equal(
      byMonth._embedded.groups.reduce((sum, g) => sum + g.count, 0),
      116,
    );
    const byCity = await groupsOf(
      `/v4/today/aggregate?entity=leads&group_by[]=custom_field_${field}&filter[preset]=won`,
    );
    assert.equal(byCity._total.count, 15);
    assert.deepEqual(
      byCity._embedded.groups.map(g => g.keys[`custom_field_${field}`]),
      ['Казань', 'Москва', 'Пермь'],
    );
    const closed = await groupsOf('/v4/today/aggregate?entity=leads&group_by[]=closed_day&group_by[]=status_kind');
    const closedCount = closed._embedded.groups.filter(g => g.keys.closed_day).reduce((s, g) => s + g.count, 0);
    assert.equal(closedCount, 25);
    const tasksDone = await groupsOf('/v4/today/aggregate?entity=tasks&group_by[]=is_completed');
    assert.deepEqual(
      tasksDone._embedded.groups.map(g => g.count),
      [
        (await v4all('/v4/tasks?filter[is_completed]=0', 'tasks')).length,
        (await v4all('/v4/tasks?filter[is_completed]=1', 'tasks')).length,
      ],
    );
    const contactsByTag = await groupsOf('/v4/today/aggregate?entity=contacts&group_by[]=tag');
    assert.deepEqual(
      contactsByTag._embedded.groups.map(g => [g.keys.tag, g.count]),
      [
        ['Встреча', 10],
        ['ЛПР', 40],
      ],
    );
    const leadsBySource = await groupsOf('/v4/today/aggregate?entity=unsorted&group_by[]=status&filter[state]=all');
    assert.deepEqual(
      leadsBySource._embedded.groups.map(g => [g.keys.status, g.count]),
      [
        ['accepted', 11],
        ['pending', 11],
        ['rejected', 11],
      ],
    );
    const bad = await fetch(`${base}/v4/today/aggregate?entity=leads&group_by[]=password_hash`, {
      headers: { Authorization: `Bearer ${bearer}` },
    });
    assert.equal(bad.status, 400);
  } finally {
    await close();
  }
});
