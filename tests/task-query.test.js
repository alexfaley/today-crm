// Равенство правил: задачи, которые раньше показывал браузер (visibleTasks из src/task-filter.js по всем задачам),
// и задачи, которые теперь отдаёт сервер по тем же вкладке, фильтру и поиску (server/task-query.js + src/task-query.js).
// Случайные задачи и 300 случайных фильтров: списки номеров должны совпасть один в один.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleTasks, taskPeriods } from '../src/task-filter.js';
import { taskParams } from '../src/task-query.js';
import { cookieClient, openServer } from './api-harness.mjs';

test('задачи: сервер отдаёт ровно то, что раньше отбирал браузер', async () => {
  const { db, base, close } = await openServer('taskq');
  // ответ целиком (данные и заголовки страниц), любой успешный статус
  const client = cookieClient(base, { lenient: true });
  const request = (path, method, body) => client.full(path, method, body);
  try {
    const admin = (
      await request('/setup', 'POST', { name: 'Админ', email: 'a@example.test', password: 'passphrase-for-tests' })
    ).data;
    let state = 11;
    const rnd = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const pick = list => list[Math.floor(rnd() * list.length)];
    const users = [admin.id];
    for (const name of ['Маша', 'Петя'])
      users.push(
        db.prepare("INSERT INTO users (name,email,password_hash) VALUES (?,?,'x')").run(name, name + '@example.test')
          .lastInsertRowid,
      );
    const pipes = [1, 2].map(
      i =>
        db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,?)').run('Воронка ' + i, 10 + i).lastInsertRowid,
    );
    const stages = pipes.flatMap(pid =>
      [1, 2].map(
        i =>
          db
            .prepare("INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,'#ccc',?,'active')")
            .run(pid, 'Этап ' + i, i).lastInsertRowid,
      ),
    );
    const contacts = ['Иван Сёмин', 'Ольга Петрова', 'Анна Ким'].map(
      name => db.prepare('INSERT INTO contacts (name) VALUES (?)').run(name).lastInsertRowid,
    );
    const deals = Array.from(
      { length: 12 },
      (_, i) =>
        db
          .prepare('INSERT INTO deals (name,stage_id,contact_id,owner_id) VALUES (?,?,?,?)')
          .run('Сделка ' + pick(['Альфа', 'Бета', 'Гамма']) + ' ' + i, pick(stages), pick(contacts), pick(users))
          .lastInsertRowid,
    );
    const types = ['Связаться', 'Встреча', 'Письмо', ''];
    const now = new Date();
    // сроки — в середине часа, далеко от границ «сейчас» и полуночи
    const due = () => {
      if (rnd() < 0.1) return null;
      const d = new Date(now);
      d.setDate(d.getDate() + Math.floor(rnd() * 80) - 40);
      d.setHours(Math.floor(rnd() * 20) + 2, 30, 0, 0);
      return d.toISOString();
    };
    for (let i = 0; i < 400; i++) {
      const link = rnd();
      db.prepare(
        'INSERT INTO tasks (title,task_type,due_at,deal_id,contact_id,owner_id,created_by,important,completed_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ).run(
        pick(['Позвонить', 'Отправить КП', 'Пингануть', 'Встреча в офисе']) + ' ' + i,
        pick(types),
        due(),
        link < 0.7 ? pick(deals) : null,
        link >= 0.7 && link < 0.85 ? pick(contacts) : null,
        pick(users),
        rnd() < 0.2 ? null : pick(users),
        rnd() < 0.2 ? 1 : 0,
        rnd() < 0.3 ? now.toISOString() : null,
        rnd() < 0.05 ? now.toISOString() : null,
      );
    }
    // всё, что видит пользователь, — как раньше грузил браузер: все задачи сразу
    const everything = (await request('/tasks?state=all')).data;
    const deleted = (await request('/tasks?state=deleted')).data;
    const states = ['open', 'overdue', 'today', 'done', 'all', 'deleted'];
    const list = values => values.filter(() => rnd() < 0.4);
    let checked = 0;
    for (let i = 0; i < 300; i++) {
      const filter = {
        preset: pick(['', '', '', 'mine', 'overdue']),
        owners: rnd() < 0.3 ? (rnd() < 0.1 ? ['∅'] : list(users.map(String))) : [],
        authors: rnd() < 0.2 ? list(users.map(String)) : [],
        types: rnd() < 0.3 ? list(['Связаться', 'Встреча', 'Письмо']) : [],
        pipelines: rnd() < 0.3 ? list(pipes.map(String)) : [],
        pipeline: rnd() < 0.1 ? String(pick(pipes)) : '',
        stage: rnd() < 0.1 ? String(pick(stages)) : '',
        important: rnd() < 0.15,
        duePeriods: rnd() < 0.3 ? list(taskPeriods.map(([k]) => k)) : [],
        dueFrom: '',
        dueTo: '',
      };
      if (rnd() < 0.15) {
        const a = new Date(now);
        a.setDate(a.getDate() - Math.floor(rnd() * 20));
        const b = new Date(a);
        b.setDate(b.getDate() + Math.floor(rnd() * 20));
        const day = d =>
          `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        filter.dueFrom = rnd() < 0.8 ? day(a) : '';
        filter.dueTo = rnd() < 0.8 ? day(b) : '';
      }
      const tab = pick(states);
      const search = rnd() < 0.25 ? pick(['позвон', 'кп', 'альфа', 'ольга', 'админ', 'сёмин']) : '';
      const want = visibleTasks(tab === 'deleted' ? deleted : everything, {
        state: tab,
        filter,
        search,
        userId: admin.id,
        now,
      })
        .map(t => t.id)
        .sort((a, b) => a - b);
      const got = await request('/tasks?limit=3000&' + taskParams({ state: tab, filter, search, now }));
      assert.deepEqual(
        got.data.map(t => t.id).sort((a, b) => a - b),
        want,
        `вкладка ${tab}, поиск «${search}», фильтр ${JSON.stringify(filter)}`,
      );
      assert.equal(got.total, want.length);
      checked += want.length;
    }
    assert.ok(checked > 1000, 'фильтры должны находить задачи, иначе проверка пустая');
    // поиск на сервере не различает «е» и «ё» (браузер различал): «семин» находит «Сёмин»
    const yo = await request('/tasks?state=all&q=' + encodeURIComponent('семин'));
    assert.equal(yo.total, (await request('/tasks?state=all&q=' + encodeURIComponent('сёмин'))).total);
    assert.ok(yo.total > 0);
    // счётчики вкладок — те же правила
    const counts = (await request('/tasks/counts?' + taskParams({ state: 'open', filter: {}, now }))).data;
    for (const tab of ['open', 'overdue', 'today', 'done'])
      assert.equal(
        counts[tab],
        visibleTasks(everything, { state: tab, filter: {}, userId: admin.id, now }).length,
        tab,
      );
    // страницы: ничего не теряется и не повторяется
    const first = await request('/tasks?state=all&limit=150&offset=0');
    const second = await request('/tasks?state=all&limit=150&offset=150');
    const third = await request('/tasks?state=all&limit=150&offset=300');
    const paged = [...first.data, ...second.data, ...third.data].map(t => t.id);
    assert.equal(new Set(paged).size, paged.length);
    assert.equal(paged.length, everything.length);
    assert.equal(first.total, everything.length);
    // счётчик пунктов «2/5» в строке задачи: в «Задачах» и в задачах сделки
    const counted = db
      .prepare("INSERT INTO tasks (title,task_type,due_at,deal_id,owner_id) VALUES ('С пунктами','Связаться',?,?,?)")
      .run(due() || now.toISOString(), deals[0], admin.id).lastInsertRowid;
    const item = db.prepare(
      'INSERT INTO task_checklist_items (task_id,text,sort_order,created_by,done_at) VALUES (?,?,?,?,?)',
    );
    item.run(counted, 'Раз', 1, admin.id, now.toISOString());
    item.run(counted, 'Два', 2, admin.id, null);
    item.run(counted, 'Три', 3, admin.id, null);
    const listed = (await request('/tasks?state=all&limit=3000')).data;
    const row = listed.find(t => t.id === counted);
    assert.deepEqual([row.checklist_total, row.checklist_done], [3, 1]);
    const plain = listed.find(t => t.id !== counted);
    assert.deepEqual([plain.checklist_total, plain.checklist_done], [0, 0]);
    const card = (await request('/deals/' + deals[0])).data;
    const inDeal = card.tasks.find(t => t.id === counted);
    assert.deepEqual([inDeal.checklist_total, inDeal.checklist_done], [3, 1]);
    assert.ok(card.tasks.every(t => Number.isInteger(t.checklist_total) && Number.isInteger(t.checklist_done)));
    // задачи контакта (и компании — тот же запрос tasksOfEntity)
    const ofContact = db
      .prepare("INSERT INTO tasks (title,task_type,due_at,contact_id,owner_id) VALUES ('Контакту','Связаться',?,?,?)")
      .run(now.toISOString(), contacts[0], admin.id).lastInsertRowid;
    item.run(ofContact, 'Раз', 1, admin.id, now.toISOString());
    item.run(ofContact, 'Два', 2, admin.id, null);
    const person = (await request('/contacts/' + contacts[0])).data;
    const inContact = person.tasks.find(t => t.id === ofContact);
    assert.deepEqual([inContact.checklist_total, inContact.checklist_done], [2, 1]);
  } finally {
    await close();
  }
});
