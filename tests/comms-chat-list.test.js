// Список разговоров раздела «Диалоги»: таблицу comms_chats ведут триггеры ленты (server/comms/chat-registry.js).
// После любых действий с лентой — запись, прочтение, принятие заявки, перенос, удаление — список равен пересчёту с нуля.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, uniq } from './api-harness.mjs';

const api = await startApi('comms-chat-list');
const { db, admin, stages } = api;
const activeStage = stages.find(stage => stage.kind === 'active');
const { CHAT_REBUILD_SQL, createChatRegistry } = await import('../server/comms/chat-registry.js');
const { threadKey } = await import('../server/comms/thread-key.js');

const link = name =>
  Number(
    db
      .prepare("INSERT INTO integration_links (name,kind,channels_json) VALUES (?,'messaging',?)")
      .run(name, JSON.stringify(['tg_personal_1', 'tg_personal_2'])).lastInsertRowid,
  );
const linkA = link('Аккаунт А');
const linkB = link('Аккаунт Б');
const deal = (owner = 1) =>
  Number(
    db.prepare('INSERT INTO deals (name,stage_id,owner_id) VALUES (?,?,?)').run(uniq('Сделка'), activeStage.id, owner)
      .lastInsertRowid,
  );
const lead = () =>
  Number(
    db
      .prepare("INSERT INTO inbox_leads (pipeline_id,title,status) VALUES (?,?,'pending')")
      .run(activeStage.pipeline_id, uniq('Заявка')).lastInsertRowid,
  );
const insert = db.prepare(`INSERT INTO deal_communications
  (deal_id,inbox_lead_id,kind,direction,body,source,integration_id,channel,peer,conv_key,seen_at)
  VALUES (@deal,@lead,@kind,@direction,@body,'integration',@link,@channel,@peer,@key,@seen)`);
const put = ({ deal = null, lead = null, link = linkA, channel = 'tg_personal_1', peer = 'tg@1.100', ...row }) =>
  Number(
    insert.run({
      deal,
      lead,
      kind: 'message',
      direction: 'incoming',
      body: 'текст',
      seen: null,
      link,
      channel,
      peer,
      key: threadKey(link, channel, peer),
      ...row,
    }).lastInsertRowid,
  );
const listed = () => db.prepare('SELECT * FROM comms_chats ORDER BY place,conv_key').all();
const rebuilt = () => db.prepare(`SELECT * FROM (${CHAT_REBUILD_SQL}) ORDER BY place,conv_key`).all();
const same = step => assert.deepEqual(listed(), rebuilt(), step);
const row = (place, peer = 'tg@1.100', linkId = linkA, channel = 'tg_personal_1') =>
  db.prepare('SELECT * FROM comms_chats WHERE place=? AND conv_key=?').get(place, threadKey(linkId, channel, peer));

test('список разговоров ведёт сама база: запись, ответ, прочтение', () => {
  const d = deal();
  const first = put({ deal: d });
  assert.deepEqual(row(d), {
    place: d,
    conv_key: threadKey(linkA, 'tg_personal_1', 'tg@1.100'),
    integration_id: linkA,
    channel: 'tg_personal_1',
    last_id: first,
    waiting: 1,
    unseen: 1,
    owner_id: 1,
  });
  put({ deal: d });
  const answer = put({ deal: d, direction: 'outgoing' });
  assert.deepEqual([row(d).last_id, row(d).waiting, row(d).unseen], [answer, 0, 2]);
  // второй собеседник и второй аккаунт — свои разговоры в той же сделке
  put({ deal: d, peer: 'tg@1.200' });
  put({ deal: d, link: linkB, channel: 'tg_personal_2', peer: 'tg@2.100' });
  assert.equal(db.prepare('SELECT COUNT(*) FROM comms_chats WHERE place=?').pluck().get(d), 3);
  same('после записи');
  db.prepare("UPDATE deal_communications SET seen_at=CURRENT_TIMESTAMP WHERE deal_id=? AND peer='tg@1.100'").run(d);
  assert.equal(row(d).unseen, 0);
  same('после прочтения');
  // звонки, письма, ручные записи и строки без ключа разговора в список не попадают
  put({ deal: d, kind: 'email', peer: 'a@example.test' });
  put({ deal: d, key: null, peer: 'tg@1.300' });
  db.prepare(
    "INSERT INTO deal_communications (deal_id,kind,direction,body,source) VALUES (?,'call','incoming','','manual')",
  ).run(d);
  assert.equal(db.prepare('SELECT COUNT(*) FROM comms_chats WHERE place=?').pluck().get(d), 3);
  same('после посторонних строк');
  // у сделки сменился ответственный — он же у её разговоров (вкладка «Мои» идёт по индексу ответственного)
  const colleague = Number(
    db
      .prepare('INSERT INTO users (name,email,password_hash) VALUES (?,?,?)')
      .run('Коллега', uniq('c') + '@example.test', 'x').lastInsertRowid,
  );
  db.prepare('UPDATE deals SET owner_id=? WHERE id=?').run(colleague, d);
  assert.deepEqual(db.prepare('SELECT DISTINCT owner_id FROM comms_chats WHERE place=?').pluck().all(d), [colleague]);
  db.prepare('UPDATE deals SET owner_id=NULL WHERE id=?').run(d);
  assert.deepEqual(db.prepare('SELECT DISTINCT owner_id FROM comms_chats WHERE place=?').pluck().all(d), [null]);
  same('после смены ответственного');
});

test('список разговоров: заявка «Входящих», её принятие, удаление сообщений и сделки', () => {
  const l = lead();
  put({ lead: l, peer: 'tg@1.400' });
  const last = put({ lead: l, peer: 'tg@1.400' });
  assert.deepEqual([row(-l, 'tg@1.400').last_id, row(-l, 'tg@1.400').unseen], [last, 2]);
  same('заявка');
  // принятие заявки переносит её переписку в сделку одним UPDATE: разговор переезжает вместе с новыми
  const d = deal();
  put({ deal: d, peer: 'tg@1.400', direction: 'outgoing' });
  db.prepare('UPDATE deal_communications SET deal_id=?, inbox_lead_id=NULL WHERE inbox_lead_id=?').run(d, l);
  assert.equal(row(-l, 'tg@1.400'), undefined);
  assert.deepEqual([row(d, 'tg@1.400').unseen, row(d, 'tg@1.400').waiting], [2, 0]);
  same('после принятия');
  // удалено последнее сообщение — последним становится предыдущее; удалены все — разговора нет
  const tail = put({ deal: d, peer: 'tg@1.400' });
  assert.equal(row(d, 'tg@1.400').last_id, tail);
  db.prepare('DELETE FROM deal_communications WHERE id=?').run(tail);
  assert.deepEqual([row(d, 'tg@1.400').waiting, row(d, 'tg@1.400').unseen], [0, 2]);
  same('после удаления последнего');
  // отключённое подключение: строки ленты теряют его номер и перестают быть разговором
  const other = deal();
  put({ deal: other, link: linkB, channel: 'tg_personal_2', peer: 'tg@2.500' });
  db.prepare('UPDATE deal_communications SET integration_id=NULL WHERE integration_id=? AND deal_id=?').run(
    linkB,
    other,
  );
  assert.equal(db.prepare('SELECT COUNT(*) FROM comms_chats WHERE place=?').pluck().get(other), 0);
  same('после отключения');
  db.prepare('DELETE FROM deals WHERE id=?').run(d);
  assert.equal(db.prepare('SELECT COUNT(*) FROM comms_chats WHERE place=?').pluck().get(d), 0);
  same('после удаления сделки');
});

test('список разговоров: случайные действия не расходятся с пересчётом, повторная подготовка базы ничего не меняет', () => {
  const deals = [deal(), deal(), deal()];
  const leads = [lead(), lead()];
  let seed = 7;
  const random = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let step = 0; step < 400; step++) {
    const peer = 'tg@1.' + (600 + random(4));
    const where = random(5) < 3 ? { deal: deals[random(3)] } : { lead: leads[random(2)] };
    const action = random(10);
    if (action < 6) put({ ...where, peer, direction: random(3) ? 'incoming' : 'outgoing' });
    else if (action < 8)
      db.prepare(
        `UPDATE deal_communications SET seen_at=CURRENT_TIMESTAMP
         WHERE id IN (SELECT id FROM deal_communications WHERE seen_at IS NULL ORDER BY id DESC LIMIT 3)`,
      ).run();
    else if (action === 8)
      db.prepare('DELETE FROM deal_communications WHERE id=(SELECT MAX(id)-? FROM deal_communications)').run(random(6));
    else
      db.prepare('UPDATE deal_communications SET deal_id=?, inbox_lead_id=NULL WHERE inbox_lead_id=?').run(
        deals[random(3)],
        leads[random(2)],
      );
    if (step % 40 === 0) same('шаг ' + step);
  }
  same('в конце');
  const before = listed();
  createChatRegistry(db);
  assert.deepEqual(listed(), before);
  // таблицы не было (база прежней версии): список собирается из ленты целиком
  db.exec('DROP TABLE comms_chats');
  createChatRegistry(db);
  assert.deepEqual(listed(), before);
  // список прежнего вида (без ответственного) собирается заново вместе с триггерами
  db.exec(`${['insert', 'seen', 'move_out', 'move_in', 'delete', 'owner'].map(name => `DROP TRIGGER comms_chats_${name};`).join('')}
    DROP TABLE comms_chats;
    CREATE TABLE comms_chats (place INTEGER NOT NULL, conv_key TEXT NOT NULL, integration_id INTEGER NOT NULL,
      channel TEXT NOT NULL, last_id INTEGER NOT NULL, waiting INTEGER NOT NULL, unseen INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (place, conv_key)) WITHOUT ROWID;
    INSERT INTO comms_chats VALUES (1,'устаревшая строка',1,'x',1,0,0);`);
  createChatRegistry(db);
  assert.deepEqual(listed(), before);
  put({ deal: deals[0], peer: 'tg@1.777' });
  same('после пересборки');
});

// --- GET /api/chats ---
const { chatsPageSql } = await import('../server/comms/chat-list.js');
const linkC = Number(
  db.prepare("INSERT INTO integration_links (name,kind,channels_json) VALUES (?,'messaging',?)").run(
    'Telegram Personal · Иван',
    JSON.stringify([
      { code: 'tg_personal_9', title: 'Telegram · Иван Продавец' },
      { code: 'tg_personal_8', title: 'Telegram · Отдел продаж' },
    ]),
  ).lastInsertRowid,
);
const OLD_MEMBER = {
  role: 'member',
  deal_access: 'own',
  task_access: 'all',
  contact_access: 'all',
  company_access: 'all',
  permissions_json: '{}',
};
const page = async (client, query) => {
  const reply = await client.raw('/chats?' + query);
  assert.equal(reply.status, 200, query);
  return { items: await reply.json(), before: reply.headers.get('x-next-before') };
};

test('«Диалоги»: разговоры всех сделок и заявок от свежих к старым, вкладки, канал, страницы', async () => {
  const own = await api.addMember('Только свои', OLD_MEMBER);
  const contact = Number(db.prepare('INSERT INTO contacts (name) VALUES (?)').run('Анна Клиент').lastInsertRowid);
  const mine = deal(1);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(contact, mine);
  const theirs = deal(own.user.id);
  const l = lead();
  const on9 = { link: linkC, channel: 'tg_personal_9' };
  put({ deal: mine, ...on9, peer: 'tg@9.1', body: 'Здравствуйте' });
  const answered = put({ deal: mine, ...on9, peer: 'tg@9.1', direction: 'outgoing', body: 'Добрый день' });
  const waiting = put({ deal: theirs, ...on9, peer: 'tg@9.2', body: 'Сколько стоит? ' + 'я'.repeat(300) });
  const fromLead = put({ lead: l, ...on9, peer: 'tg@9.3', body: 'Хочу купить' });
  const other = put({ deal: mine, link: linkC, channel: 'tg_personal_8', peer: 'tg@8.1' });

  const all = await page(admin, 'channel=tg_personal_9');
  assert.deepEqual(
    all.items.map(item => item.last_id),
    [fromLead, waiting, answered],
  );
  assert.equal(all.before, null);
  const [leadChat, waitingChat, answeredChat] = all.items;
  assert.deepEqual(
    {
      deal_id: answeredChat.deal_id,
      lead_id: answeredChat.lead_id,
      thread: answeredChat.thread,
      channel_title: answeredChat.channel_title,
      name: answeredChat.name,
      stage_id: answeredChat.stage_id,
      owner_name: answeredChat.owner_name,
      last_direction: answeredChat.last_direction,
      last_text: answeredChat.last_text,
      waiting: answeredChat.waiting,
      unseen: answeredChat.unseen,
    },
    {
      deal_id: mine,
      lead_id: null,
      thread: threadKey(linkC, 'tg_personal_9', 'tg@9.1'),
      channel_title: 'Telegram · Иван Продавец',
      name: 'Анна Клиент',
      stage_id: activeStage.id,
      owner_name: 'Owner',
      last_direction: 'outgoing',
      last_text: 'Добрый день',
      waiting: false,
      unseen: 1,
    },
  );
  assert.deepEqual([leadChat.deal_id, leadChat.lead_id, leadChat.waiting], [null, l, true]);
  assert.ok(leadChat.lead_title);
  assert.equal(waitingChat.last_text.length, 161);
  // собеседника (номер, ник) в списке нет: он открывается в окне чата по его правилам
  assert.equal(JSON.stringify(all.items).includes('tg@9.'), false);

  // вкладки: «Без ответа» — последнее слово за клиентом; «Мои» — сделки сотрудника, без заявок
  assert.deepEqual(
    (await page(admin, 'channel=tg_personal_9&tab=waiting')).items.map(item => item.last_id),
    [fromLead, waiting],
  );
  assert.deepEqual(
    (await page(admin, 'channel=tg_personal_9&tab=mine')).items.map(item => item.last_id),
    [answered],
  );
  assert.equal(
    (await page(admin, 'tab=waiting')).items.every(item => item.waiting),
    true,
  );
  assert.deepEqual(
    (await page(admin, 'channel=tg_personal_8')).items.map(item => item.last_id),
    [other],
  );
  // страницы: курсор — номер последнего сообщения
  const first = await page(admin, 'channel=tg_personal_9&limit=2');
  assert.deepEqual([first.items.length, first.before], [2, String(waiting)]);
  const second = await page(admin, `channel=tg_personal_9&limit=2&before=${first.before}`);
  assert.deepEqual([second.items.map(item => item.last_id), second.before], [[answered], null]);
  // без отбора первым идёт самый свежий разговор всей базы
  assert.equal((await page(admin, 'limit=1')).items[0].last_id, other);

  // сотрудник видит разговоры только своих сделок; заявки — как раздел «Входящие»
  const seen = (await page(own.client, 'channel=tg_personal_9')).items;
  assert.deepEqual(
    seen.filter(item => item.deal_id).map(item => item.deal_id),
    [theirs],
  );
  // его разговоры и заявки собираются из двух половин и остаются в общем порядке — от свежих к старым
  assert.deepEqual(
    seen.map(item => item.last_id),
    seen.map(item => item.last_id).sort((a, b) => b - a),
  );
  assert.deepEqual(
    (await page(own.client, 'channel=tg_personal_9&tab=mine')).items.map(item => item.last_id),
    [waiting],
  );
  const half = await page(own.client, 'channel=tg_personal_9&limit=1');
  assert.deepEqual([half.items.length, half.before], [1, String(seen[0].last_id)]);
  assert.deepEqual(
    (await page(own.client, `channel=tg_personal_9&limit=1&before=${half.before}`)).items.map(item => item.last_id),
    seen.slice(1, 2).map(item => item.last_id),
  );
  // сделка в корзине и разобранная заявка из списка уходят
  db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(theirs);
  db.prepare("UPDATE inbox_leads SET status='rejected' WHERE id=?").run(l);
  assert.deepEqual(
    (await page(admin, 'channel=tg_personal_9')).items.map(item => item.last_id),
    [answered],
  );
  for (const query of ['tab=unknown', 'channel=Плохой', 'before=abc']) await admin.get('/chats?' + query, 400);
});

test('«Диалоги»: страница идёт по индексу списка, сделки и заявки — по первичному ключу', () => {
  const scopes = { deal: 'd.owner_id=@me', lead: "(l.status='pending' OR l.resolved_by=@me)" };
  for (const [tab, channel, index, extra] of [
    ['all', null, 'idx_comms_chats_last'],
    ['waiting', null, 'idx_comms_chats_waiting'],
    ['all', 'tg_personal_9', 'idx_comms_chats_channel'],
    ['waiting', 'tg_personal_9', 'idx_comms_chats_channel_waiting'],
    // «Мои» и сотрудник, которому видны только свои сделки, — по индексу ответственного; заявки — своей половиной
    ['mine', null, 'idx_comms_chats_owner'],
    ['mine', 'tg_personal_9', 'idx_comms_chats_owner'],
    ['all', null, 'idx_comms_chats_owner', { owned: true, only: 'deals' }],
    ['waiting', null, 'idx_comms_chats_leads', { owned: true, only: 'leads' }],
  ]) {
    const sql = chatsPageSql({ tab, channel, ...scopes, ...extra });
    const leads = extra?.only === 'leads';
    const params = {
      before: 1e15,
      limit: 51,
      ...(leads && tab === 'mine' ? {} : { me: 1 }),
      ...((tab === 'mine' || extra?.owned) && !leads ? { self: 1 } : {}),
      ...(channel ? { channel } : {}),
    };
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(params)
      .map(step => step.detail);
    const where = `${tab} ${channel ?? ''}: ${plan.join(' | ')}`;
    assert.ok(
      plan.some(step => step.includes(index)),
      where,
    );
    assert.ok(!plan.some(step => /TEMP B-TREE/.test(step)), where);
    assert.ok(!plan.some(step => /SCAN (d|l|deals|inbox_leads)\b/.test(step)), where);
    assert.ok(
      plan.some(step =>
        (leads ? /SEARCH l (EXISTS )?USING INTEGER PRIMARY KEY/ : /SEARCH d (EXISTS )?USING INTEGER PRIMARY KEY/).test(
          step,
        ),
      ),
      where,
    );
  }
});

test('поиск диалогов: название, контакт, собеседник, заявка, видимость и курсор с фильтрами', async () => {
  const { user, client } = await api.addMember('Автор поиска', OLD_MEMBER);
  const own = deal(user.id),
    other = deal(),
    l = lead();
  db.prepare("UPDATE deals SET name='Вишнёвый сад' WHERE id IN (?,?)").run(own, other);
  const contact = name => Number(db.prepare('INSERT INTO contacts(name) VALUES (?)').run(name).lastInsertRowid);
  db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(contact('Юлия Филимонова'), own);
  db.prepare('INSERT INTO deal_contacts(deal_id,contact_id) VALUES (?,?)').run(own, contact('Григорий Куликов'));
  db.prepare(
    "UPDATE inbox_leads SET title='Вишневый заказ',contact_name='Анна Рябова',company_name='Лазурь' WHERE id=?",
  ).run(l);
  const channel = 'tg_personal_9';
  const first = put({ deal: own, channel, peer: 'tg@9.72' });
  db.prepare('UPDATE deal_communications SET contact_id=? WHERE id=?').run(contact('Вадим Собеседников'), first);
  const second = put({ deal: own, channel, peer: 'tg@9.73', direction: 'outgoing' });
  const foreign = put({ deal: other, channel, peer: 'tg@9.74' });
  const inbox = put({ lead: l, channel, peer: 'tg@9.75' });
  db.prepare('UPDATE deal_communications SET contact_id=? WHERE id=?').run(contact('Дарья Зелёная'), inbox);
  const ids = async (q, who = admin, params = '') =>
    (await page(who, 'q=' + encodeURIComponent(q) + params)).items.map(item => item.last_id);
  assert.deepEqual(await ids('вишне'), [inbox, foreign, second, first]);
  assert.deepEqual(await ids('САД виш'), [foreign, second, first]);
  assert.deepEqual(await ids('филимон'), [second, first]);
  assert.deepEqual(await ids('Куликов'), [second, first]);
  assert.deepEqual(await ids('собеседник'), [first]);
  assert.ok((await ids('анна')).includes(inbox));
  assert.deepEqual(await ids('лазурь'), [inbox]);
  assert.deepEqual(await ids('зеленая'), [inbox]);
  assert.deepEqual(await ids('зеленая', admin, '&tab=mine'), []);
  assert.deepEqual(await ids('вишне', client, '&tab=mine'), [second, first]);
  assert.ok(!(await ids('вишне', client)).includes(foreign));
  assert.deepEqual(await ids('вишне', admin, '&channel=tg_personal_8'), []);
  const filter = 'q=вишне&channel=tg_personal_9&tab=waiting&limit=2';
  const one = await page(admin, filter);
  assert.deepEqual([one.items.map(item => item.last_id), one.before], [[inbox, foreign], String(foreign)]);
  assert.deepEqual(
    (await page(admin, filter + '&before=' + one.before)).items.map(item => item.last_id),
    [first],
  );
  for (const q of ['" OR nonexistentphrase *', '***', '(', 'а', 'неттакогоимени']) assert.deepEqual(await ids(q), []);
  await admin.get('/chats?q=один&q=два', 400);
  const { roleForRights } = await import('../server/access/migrate.js');
  const role = rights => admin.patch('/users/' + user.id, { role_id: roleForRights(db, rights, 'own') });
  await role(['see.notes']);
  assert.deepEqual(await ids('вишне', client), [second, first]);
  await role(['see.notes', 'section.inbox']);
  db.prepare("UPDATE inbox_leads SET contact_name='canarybox@example.test' WHERE id=?").run(l);
  assert.deepEqual(await ids('canarybox', client), []);
  assert.deepEqual(await ids('canarybox', admin), [inbox]);
  await role(['see.notes', 'section.base']);
  db.prepare("UPDATE contacts SET name='secretname@example.test' WHERE name='Вадим Собеседников'").run();
  assert.deepEqual(await ids('secretname', client), []);
  assert.ok(!JSON.stringify((await page(client, 'q=вишне')).items).includes('secretname'));
  await role(['section.inbox']);
  assert.deepEqual(await ids('вишне', client), []);
  db.prepare("UPDATE inbox_leads SET status='rejected' WHERE id=?").run(l);
  db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(other);
  assert.deepEqual(await ids('вишне'), [second, first]);
});

test('поиск диалогов: FTS, ключи записей и связей, разговоры по первичному ключу place', async () => {
  const { chatSearchQueries } = await import('../server/comms/chat-list.js');
  const plan = (sql, args) =>
    db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(...args)
      .map(row => row.detail)
      .join('\n');
  for (const q of ['Анна', 'Сад К']) {
    const queries = chatSearchQueries({ user: { id: 1 } }, 'all', q);
    assert.equal(queries.length, 4);
    for (const { sql, args } of queries) {
      const steps = plan(sql, args);
      assert.match(steps, /VIRTUAL TABLE INDEX .*M/, steps);
      assert.doesNotMatch(steps, /SCAN (?:d|l|ct|c|dc|t|search_index)\b/, steps);
      if (sql.includes('deal_contacts')) {
        for (const idx of ['idx_deals_contact_live', 'idx_deal_contacts_contact', 'idx_deal_communications_contact'])
          assert.ok(steps.includes(idx), steps);
      }
    }
  }
  for (const tab of ['all', 'mine', 'waiting']) {
    const sql = chatsPageSql({ tab, channel: 'telegram', deal: '1', lead: '1', search: true });
    const steps = plan(sql, [{ matches: '[[1],[-1]]', before: 1000, limit: 51, self: 1, channel: 'telegram' }]);
    assert.match(steps, /SEARCH t USING PRIMARY KEY \(place=\?/, steps);
    assert.doesNotMatch(steps, /SCAN (d|l|t)\b/, steps);
  }
});

test('поиск заявок: триггеры после разных правок дают тот же указатель, что и первое заполнение', async () => {
  const { createChatLeadIndex } = await import('../server/comms/chat-lead-index.js');
  const ids = [];
  const read = () => db.prepare('SELECT term,doc,col,offset FROM temp.chat_words ORDER BY term,doc,col,offset').all();
  db.exec("CREATE VIRTUAL TABLE temp.chat_words USING fts5vocab(main,chat_leads_fts,'instance')");
  let seed = 92;
  const random = max => (seed = (seed * 1664525 + 1013904223) >>> 0) % max;
  for (let i = 0; i < 200; i++) {
    const action = random(5);
    if (!ids.length || action === 0) ids.push(lead());
    else if (action === 1) db.prepare('DELETE FROM inbox_leads WHERE id=?').run(ids.splice(random(ids.length), 1)[0]);
    else {
      const field = ['title', 'contact_name', 'company_name'][action - 2];
      db.prepare(`UPDATE inbox_leads SET ${field}=? WHERE id=?`).run('Ёжик ' + i, ids[random(ids.length)]);
    }
  }
  const after = read();
  createChatLeadIndex(db);
  assert.deepEqual(read(), after);
  db.exec(
    'DROP TRIGGER chat_leads_insert; DROP TRIGGER chat_leads_update; DROP TRIGGER chat_leads_delete; DROP TABLE chat_leads_fts',
  );
  createChatLeadIndex(db);
  assert.deepEqual(read(), after);
});

test('прочтение заявки ограничено её разговором и последней показанной строкой, статус «Без ответа» сохраняется', async () => {
  const id = lead(),
    other = lead();
  const first = put({ lead: id });
  const last = put({ lead: id });
  const otherPeer = put({ lead: id, peer: 'tg@1.888' });
  const foreign = put({ lead: other });
  const incoming = put({ lead: id });
  const path = '/inbox/' + id + '/conversations/' + row(-id).conv_key + '/seen';
  const seen = through_id => ({ through_id });
  const { client, user } = await api.addMember('Читатель');
  const { roleForRights } = await import('../server/access/migrate.js');
  const role = rights => admin.patch('/users/' + user.id, { role_id: roleForRights(db, rights, 'all') });
  await role(['see.notes']);
  await client.post(path, seen(last), 403);
  await role(['section.inbox']);
  await client.post(path, seen(last), 404);
  await admin.post(path, seen(otherPeer), 404);
  await admin.post(path, seen(foreign), 404);
  await admin.post(path, {}, 400);
  assert.equal(row(-id).unseen, 3);
  const cursor = await admin.get('/comms/wait');
  assert.deepEqual(await admin.post(path, seen(last)), { ok: true, seen: 2 });
  const result = await admin.get('/comms/wait?after=' + cursor.last);
  assert.ok(result.events.some(e => e.what === 'seen' && e.inbox_lead_id === id && e.communication_id === last));
  const read = id => db.prepare('SELECT seen_at FROM deal_communications WHERE id=?').pluck().get(id);
  assert.ok(read(first));
  assert.ok(read(last));
  assert.equal(read(incoming), null);
  assert.equal(read(otherPeer), null);
  assert.equal(read(foreign), null);
  assert.equal(row(-id).unseen, 1);
  assert.deepEqual(await admin.post(path, seen(last)), { ok: true, seen: 0 });
  assert.deepEqual(await admin.post(path, seen(incoming)), { ok: true, seen: 1 });
  assert.equal(row(-id).unseen, 0);
  assert.equal(row(-id).waiting, 1);
  assert.equal(row(-id, 'tg@1.888').unseen, 1);
  assert.equal(row(-other).unseen, 1);
  same('после прочтения заявки');
});
