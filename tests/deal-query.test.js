// Равенство правил: сделки, которые раньше показывал браузер (matchDealFilter по всем сделкам воронки, порядок доски
// sortForBoard, сортировка списка sortDeals, прежний поиск /deals/search-ids — oldSearchIds), и сделки, которые теперь отдаёт сервер
// (server/deal-query.js + src/deal-query.js). Случайные сделки и 300 случайных фильтров: списки должны совпасть.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchDealFilter, emptyDealFilter } from '../src/deal-filter-match.js';
import { dealParams } from '../src/deal-query.js';
import { sortDeals } from '../src/deal-table-sort.js';
import { cookieClient, openServer } from './api-harness.mjs';

const boardKey = deal => deal.board_position ?? -deal.id;

// прежний поиск доски (/api/deals/search-ids) — эталон для поиска сервера: в любом поле сделки, её
// контактов и компании, их своих полях, примечаниях, письмах и звонках
function oldSearchIds(db, pid, q) {
  const contactMatch = `(contains_search(x.name,@q) OR contains_search(x.phone,@q) OR contains_search(x.email,@q) OR contains_search(x.position,@q) OR contains_search(x.tags,@q) OR contains_search(x.notes,@q)
    OR EXISTS(SELECT 1 FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id AND f.entity_type='contact' WHERE v.entity_id=x.id AND contains_search(v.value,@q)))`;
  const rows = db
    .prepare(
      `SELECT d.id FROM deals d JOIN stages s ON s.id=d.stage_id
    LEFT JOIN companies co ON co.id=d.company_id AND co.deleted_at IS NULL
    WHERE d.deleted_at IS NULL AND (@pid IS NULL OR s.pipeline_id=@pid) AND (@own=0 OR d.owner_id=@me) AND (
      contains_search(d.name,@q) OR contains_search(d.source,@q) OR contains_search(d.tags,@q) OR contains_search(d.description,@q) OR contains_search(d.loss_reason,@q) OR CAST(d.id AS TEXT)=@q
      OR EXISTS(SELECT 1 FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id AND f.entity_type='deal' WHERE v.entity_id=d.id AND contains_search(v.value,@q))
      OR EXISTS(SELECT 1 FROM contacts x WHERE x.deleted_at IS NULL AND (x.id=d.contact_id OR x.id IN (SELECT contact_id FROM deal_contacts WHERE deal_id=d.id)) AND ${contactMatch})
      OR (co.id IS NOT NULL AND (contains_search(co.name,@q) OR contains_search(co.phone,@q) OR contains_search(co.email,@q) OR contains_search(co.website,@q) OR contains_search(co.address,@q) OR contains_search(co.tags,@q) OR contains_search(co.notes,@q)
        OR EXISTS(SELECT 1 FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id AND f.entity_type='company' WHERE v.entity_id=co.id AND contains_search(v.value,@q))))
      OR EXISTS(SELECT 1 FROM notes n WHERE n.deal_id=d.id AND contains_search(n.body,@q))
      OR EXISTS(SELECT 1 FROM deal_communications m WHERE m.deal_id=d.id AND (contains_search(m.body,@q) OR contains_search(m.subject,@q)))
    )`,
    )
    .all({ pid: pid || null, q, own: 0, me: 0 });
  return rows.map(r => r.id);
}

test('сделки: сервер отдаёт ровно то, что раньше отбирал браузер', async () => {
  const { db, base, close } = await openServer('dealq');
  // ответ целиком; expectOk = false — статус проверяет сам тест
  const client = cookieClient(base, { lenient: true });
  const request = (path, method, body, expectOk = true) => client.full(path, method, body, expectOk ? undefined : null);
  try {
    const admin = (
      await request('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' })
    ).data;
    let state = 7;
    const rnd = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const pick = list => list[Math.floor(rnd() * list.length)];
    const some = list => list.filter(() => rnd() < 0.4);
    const users = [admin.id];
    for (const name of ['Маша', 'Петя'])
      users.push(
        db.prepare("INSERT INTO users (name,email,password_hash) VALUES (?,?,'x')").run(name, name + '@example.test')
          .lastInsertRowid,
      );
    const pid = db.prepare("INSERT INTO pipelines (name,sort_order) VALUES ('Продажи',50)").run().lastInsertRowid;
    const stages = ['active', 'active', 'active', 'won', 'lost'].map(
      (kind, i) =>
        db
          .prepare("INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,'#ccc',?,?)")
          .run(pid, 'Этап ' + i, i, kind).lastInsertRowid,
    );
    const role = db
      .prepare(
        "INSERT INTO custom_fields (entity_type,name,field_type,options_json) VALUES ('deal','Роль ЛПР','select','[\"Директор\",\"Закупщик\",\"Юрист\"]')",
      )
      .run().lastInsertRowid;
    const okved = db
      .prepare("INSERT INTO custom_fields (entity_type,name,field_type) VALUES ('deal','Осн. ОКВЭД','text')")
      .run().lastInsertRowid;
    const size = db
      .prepare("INSERT INTO custom_fields (entity_type,name,field_type) VALUES ('deal','Штат','number')")
      .run().lastInsertRowid;
    // у каждой компании свой телефон: одинаковый — дубль (server/duplicate-guard.js)
    const companies = ['ООО Ромашка', 'Ёлка и Ко', 'Альфа Строй'].map(
      (name, i) =>
        db
          .prepare('INSERT INTO companies (name,phone,notes) VALUES (?,?,?)')
          .run(name, `+7 900 123-45-6${i}`, 'склад в Твери').lastInsertRowid,
    );
    const contacts = ['Иван Сёмин', 'Ольга Петрова', 'Анна Ким'].map(
      (name, i) =>
        db
          .prepare('INSERT INTO contacts (name,email,company_id,notes) VALUES (?,?,?,?)')
          .run(name, `c${i}@example.test`, pick(companies), i === 1 ? 'любит звонки утром' : '').lastInsertRowid,
    );
    const tagPool = ['VIP', 'Тендер', 'повтор', 'Сайт'];
    const now = new Date();
    const stamp = () => {
      const d = new Date(now);
      d.setDate(d.getDate() - Math.floor(rnd() * 60));
      d.setHours(Math.floor(rnd() * 20) + 2, 30, 0, 0);
      return d.toISOString().slice(0, 19).replace('T', ' ');
    };
    const deals = [];
    for (let i = 0; i < 220; i++) {
      const id = db
        .prepare(
          'INSERT INTO deals (name,stage_id,owner_id,price,source,tags,description,contact_id,company_id,created_by,updated_by,created_at,updated_at,board_position) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          pick(['Поставка', 'Монтаж', 'Аудит', 'Ремонт']) + ' ' + pick(['Альфа', 'Бета', 'Ёж']) + ' ' + i,
          pick(stages),
          rnd() < 0.1 ? null : pick(users),
          Math.floor(rnd() * 10) * 25000,
          pick(['', 'Сайт', 'Звонок', ' Рекомендация ', 'Выставка']),
          some(tagPool).join(', '),
          rnd() < 0.1 ? 'нужен выезд замерщика' : '',
          rnd() < 0.7 ? pick(contacts) : null,
          rnd() < 0.5 ? pick(companies) : null,
          rnd() < 0.2 ? null : pick(users),
          rnd() < 0.3 ? null : pick(users),
          stamp(),
          stamp(),
          rnd() < 0.5 ? Math.floor(rnd() * 1000) / 10 : null,
        ).lastInsertRowid;
      deals.push(id);
      if (rnd() < 0.6)
        db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(
          role,
          id,
          pick(['Директор', 'Закупщик', 'Юрист']),
        );
      if (rnd() < 0.5)
        db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(
          okved,
          id,
          pick(['43.21 Электромонтаж', '41.20 Строительство', '62.01 Разработка ПО']),
        );
      if (rnd() < 0.5)
        db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(
          size,
          id,
          String(Math.floor(rnd() * 300)),
        );
      if (rnd() < 0.1)
        db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(id, pick(contacts));
      if (rnd() < 0.08) db.prepare("INSERT INTO notes (deal_id,body) VALUES (?,'клиент просит рассрочку')").run(id);
      if (rnd() < 0.05)
        db.prepare(
          "INSERT INTO deal_communications (deal_id,kind,direction,subject,body) VALUES (?,'email','incoming','Счёт на оплату','пришлите реквизиты')",
        ).run(id);
      const tasks = Math.floor(rnd() * 3);
      for (let t = 0; t < tasks; t++) {
        const due = new Date(now.getTime() + (rnd() < 0.5 ? -1 : 1) * (2 + rnd() * 100) * 3600000);
        db.prepare('INSERT INTO tasks (title,deal_id,owner_id,due_at,completed_at) VALUES (?,?,?,?,?)').run(
          'Задача',
          id,
          pick(users),
          due.toISOString(),
          rnd() < 0.3 ? now.toISOString() : null,
        );
      }
    }
    db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id IN (?,?)').run(deals[3], deals[4]);

    // всё, что раньше получал браузер: все сделки воронки сразу
    const everything = (await request(`/deals?pipeline_id=${pid}`)).data;
    assert.equal(everything.length, 218);
    // фильтр по воронкам: чужая воронка — ни одной сделки, своя — все
    const byPipes = async ids =>
      (
        await request(
          '/deals?limit=3000&' + dealParams({ pipeline: pid, filter: { ...emptyDealFilter, pipelineIds: ids } }),
        )
      ).total;
    assert.equal(await byPipes([pid + 999]), 0);
    assert.equal(await byPipes([pid]), 218);
    const day = d =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    let checked = 0;
    for (let i = 0; i < 300; i++) {
      const filter = {
        ...emptyDealFilter,
        preset: pick(['', '', '', 'open', 'mine', 'won', 'lost', 'noTasks', 'overdue']),
        owners: rnd() < 0.25 ? some(users.map(String)) : [],
        tags: rnd() < 0.25 ? some([...tagPool, 'vip']) : [],
        sources: rnd() < 0.2 ? some(['Сайт', 'Звонок', 'Рекомендация', 'Выставка']) : [],
        stageIds: rnd() < 0.25 ? some(stages) : [],
        // фильтр по воронкам: своя воронка или чужая — ни одной сделки
        pipelineIds: rnd() < 0.15 ? pick([[pid], [pid + 999], [pid, pid + 999]]) : [],
        createdBy: rnd() < 0.15 ? some(['0', ...users.map(String)]) : [],
        updatedBy: rnd() < 0.15 ? some(['0', ...users.map(String)]) : [],
        tasks: rnd() < 0.2 ? pick(['none', 'open', 'overdue']) : '',
        name: rnd() < 0.15 ? pick(['альфа', 'МОНТАЖ', ' ёж ', '1']) : '',
        priceFrom: rnd() < 0.15 ? String(pick([0, 50000, 100000])) : '',
        priceTo: rnd() < 0.15 ? String(pick([50000, 150000])) : '',
        dateField: pick(['created', 'updated']),
        fields: {},
      };
      if (rnd() < 0.2) filter.fields[role] = some(['Директор', 'Закупщик', 'Юрист']);
      if (rnd() < 0.2) filter.fields[okved] = pick(['43', 'строит', ' разработка ']);
      if (rnd() < 0.15) {
        const a = new Date(now);
        a.setDate(a.getDate() - Math.floor(rnd() * 40));
        const b = new Date(a);
        b.setDate(b.getDate() + Math.floor(rnd() * 30));
        filter.createdFrom = rnd() < 0.8 ? day(a) : '';
        filter.createdTo = rnd() < 0.8 ? day(b) : '';
      }
      const want = everything
        .filter(d => matchDealFilter(d, filter, [], admin.id))
        .sort((a, b) => boardKey(a) - boardKey(b) || 0);
      const params = dealParams({ pipeline: pid, filter });
      const got = await request('/deals?order=board&limit=3000&' + params);
      assert.deepEqual(
        got.data.map(d => d.id).sort((a, b) => a - b),
        want.map(d => d.id).sort((a, b) => a - b),
        `фильтр ${JSON.stringify(filter)}`,
      );
      assert.equal(got.total, want.length);
      // доска: числа и суммы колонок и порядок карточек в колонке
      if (i % 10 === 0) {
        const board = (await request('/deals/board?per=200&' + params)).data;
        assert.equal(board.count, want.length);
        assert.equal(
          board.amount,
          want.reduce((n, d) => n + d.price, 0),
        );
        for (const column of board.stages) {
          const mine = everything
            .filter(d => d.stage_id === column.id && matchDealFilter(d, filter, [], admin.id))
            .sort((a, b) => boardKey(a) - boardKey(b));
          assert.equal(column.count, mine.length);
          assert.deepEqual(
            column.items.map(d => boardKey(d)),
            mine.map(d => boardKey(d)),
          );
        }
      }
      checked += want.length;
    }
    assert.ok(checked > 3000, 'фильтры должны находить сделки, иначе проверка пустая');

    // сортировка списка: тот же порядок, что у sortDeals по выдаче «свежие сверху»
    const fields = (await request('/custom-fields?entity_type=deal')).data;
    for (const key of [
      'name',
      'contact',
      'company',
      'stage',
      'price',
      'owner',
      'source',
      'tags',
      'created',
      'updated',
      `field:${role}`,
      `field:${size}`,
    ])
      for (const dir of ['asc', 'desc']) {
        const want = sortDeals(everything, key, dir, fields).map(d => d.id);
        const got = (await request(`/deals?pipeline_id=${pid}&sort=${encodeURIComponent(key)}&dir=${dir}`)).data.map(
          d => d.id,
        );
        assert.deepEqual(got, want, `сортировка ${key} ${dir}`);
      }

    // телефон: sort=funnel — по порядку этапов воронки
    {
      const order = (await request(`/stages?pipeline_id=${pid}`)).data.map(st => st.id);
      const got = (await request(`/deals?pipeline_id=${pid}&sort=funnel`)).data.map(d => order.indexOf(d.stage_id));
      assert.deepEqual(
        got,
        [...got].sort((a, b) => a - b),
        'сделки идут по порядку этапов',
      );
    }

    // поиск: то же, что находил прежний /deals/search-ids, и «е» = «ё»
    for (const q of [
      'альфа',
      'сёмин',
      'семин',
      'ромашка',
      'елка',
      'рассрочку',
      'реквизиты',
      'замерщика',
      'утром',
      'твери',
      'VIP',
      'c1@example',
      String(deals[10]),
    ]) {
      const old = oldSearchIds(db, pid, q).sort((a, b) => a - b);
      const got = await request('/deals?limit=3000&' + dealParams({ pipeline: pid, search: q }));
      assert.deepEqual(
        got.data.map(d => d.id).sort((a, b) => a - b),
        old,
        `поиск «${q}»`,
      );
      assert.ok(old.length > 0, `поиск «${q}» должен что-то находить`);
    }

    // страницы колонки: ничего не теряется и не повторяется
    const stage = stages[0];
    const full = await request(`/deals?pipeline_id=${pid}&stage_id=${stage}&order=board`);
    const paged = [];
    for (let offset = 0; offset < full.total; offset += 7)
      paged.push(
        ...(await request(`/deals?pipeline_id=${pid}&stage_id=${stage}&order=board&limit=7&offset=${offset}`)).data,
      );
    assert.deepEqual(
      paged.map(d => d.id),
      full.data.map(d => d.id),
    );

    // «все по фильтру» в массовом действии: сервер берёт тот же запрос и проверяет число
    const query = dealParams({ pipeline: pid, filter: { ...emptyDealFilter, tags: ['Тендер'] } }).toString();
    const tagged = everything.filter(d => matchDealFilter(d, { tags: ['Тендер'] }, [], admin.id));
    const stale = await request(
      '/deals/bulk',
      'POST',
      { action: 'tags', mode: 'add', tags: 'Проверка', query, expected: tagged.length + 1 },
      false,
    );
    assert.equal(stale.status, 409);
    const done = await request('/deals/bulk', 'POST', {
      action: 'tags',
      mode: 'add',
      tags: 'Проверка',
      query,
      expected: tagged.length,
    });
    assert.equal(done.data.updated, tagged.length);
    const after = await request('/deals?limit=3000&' + dealParams({ pipeline: pid, filter: { tags: ['проверка'] } }));
    assert.deepEqual(
      after.data.map(d => d.id).sort((a, b) => a - b),
      tagged.map(d => d.id).sort((a, b) => a - b),
    );
    // источники и теги окна фильтра — по всей воронке
    const facets = (await request(`/deals/facets?pipeline_id=${pid}`)).data;
    assert.deepEqual(facets.sources, ['Выставка', 'Звонок', 'Рекомендация', 'Сайт']);
    assert.ok(facets.tags.some(([tag]) => tag === 'Проверка'));
  } finally {
    await close();
  }
});
