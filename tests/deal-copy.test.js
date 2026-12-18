// Копирование воронки и массовое «Копировать в» (server/deal-copy.js, server/routes/copy.js):
// этапы копии, первый этап, общие контакты и компании, поля и теги, без задач, примечаний и истории, корзина
// пропускается, права, поток записи (ворота, сбой, очередь) и планы запросов. Копии
// без вебхуков, предел 10 000 у копии воронки, выбор ответственного в «Копировать в», второе копирование — 409 сразу,
// связи с контактами и компаниями из корзины не копируются, роли этапов в отчётах копируются
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const { db, call, owner, newRole, newUser, login, newPipeline, newDeal, setPipelines, disable } =
  await startServer('deal-copy');
const { copyPool } = await import('../server/copy-runtime.js');
const { isWriting } = await import('../server/write-state.js');

const admin = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
const one = (sql, ...params) => db.prepare(sql).get(...params);
const all = (sql, ...params) => db.prepare(sql).all(...params);
const stagesOf = pipelineId =>
  all('SELECT id,name,color,sort_order,kind FROM stages WHERE pipeline_id=? ORDER BY sort_order,id', pipelineId);
const dealsIn = pipelineId =>
  all(
    'SELECT d.* FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=? AND d.deleted_at IS NULL ORDER BY d.id',
    pipelineId,
  );
const dealField = (dealId, fieldId) =>
  one('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?', fieldId, dealId)?.value;
let fieldNo = 0;
const newField = (apiOnly = 0) =>
  Number(
    db
      .prepare("INSERT INTO custom_fields (entity_type,name,field_type,api_only) VALUES ('deal',?,'text',?)")
      .run(`Поле копии ${++fieldNo}`, apiOnly).lastInsertRowid,
  );
const setField = (fieldId, dealId, value) =>
  db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(fieldId, dealId, value);
const newContact = name => Number(db.prepare('INSERT INTO contacts (name) VALUES (?)').run(name).lastInsertRowid);
const newCompany = name => Number(db.prepare('INSERT INTO companies (name) VALUES (?)').run(name).lastInsertRowid);

// воронка с пятью этапами (два рабочих, свой цвет), в группе; сделки: рабочая со всем набором, закрытые, в корзине
async function sourcePipeline(name) {
  const p = await newPipeline(name);
  db.prepare("UPDATE stages SET color='#123456' WHERE id=?").run(p.active);
  const second = Number(
    db
      .prepare(
        "INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,'Переговоры','#abcdef',1,'active')",
      )
      .run(p.id).lastInsertRowid,
  );
  const group = Number(db.prepare("INSERT INTO pipeline_groups (name) VALUES ('Группа копий')").run().lastInsertRowid);
  db.prepare('UPDATE pipelines SET group_id=? WHERE id=?').run(group, p.id);
  db.prepare('INSERT INTO deal_card_layouts (pipeline_id,fields_json,show_avatar) VALUES (?,\'["price"]\',0)').run(
    p.id,
  );
  return { ...p, second, group };
}

test('копия воронки: те же этапы, все живые сделки на первом этапе, общие контакты, поля и теги; без задач и примечаний', async () => {
  const p = await sourcePipeline('Исходная воронка');
  const field = newField();
  const contact = newContact('Общий контакт'),
    extra = newContact('Второй контакт'),
    company = newCompany('Общая компания');
  const working = newDeal('Рабочая', p.second, admin);
  db.prepare(
    "UPDATE deals SET contact_id=?,company_id=?,price=1500,source='Сайт',tags='VIP, опт',description='Описание',board_position=3 WHERE id=?",
  ).run(contact, company, working);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id,created_at) VALUES (?,?,?)').run(
    working,
    contact,
    '2026-01-01 10:00:00',
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id,created_at) VALUES (?,?,?)').run(
    working,
    extra,
    '2026-01-02 10:00:00',
  );
  setField(field, working, 'значение поля');
  db.prepare("INSERT INTO tasks (title,deal_id,owner_id,due_at) VALUES ('Позвонить',?,?,'2030-01-01T10:00:00Z')").run(
    working,
    admin,
  );
  db.prepare("INSERT INTO notes (deal_id,user_id,body) VALUES (?,?,'Примечание')").run(working, admin);
  newDeal('Успешная', p.won, admin);
  const lost = newDeal('Проигранная', p.lost, admin);
  db.prepare("UPDATE deals SET loss_reason='Дорого' WHERE id=?").run(lost);
  const trashed = newDeal('В корзине', p.active, admin);
  db.prepare("UPDATE deals SET deleted_at='2026-12-01 10:00:00' WHERE id=?").run(trashed);

  const r = await call(owner, 'POST', `/pipelines/${p.id}/copy`, {});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.name, 'Исходная воронка (копия)');
  assert.equal(r.body.copied, 3);
  const copy = r.body.id;

  // этапы: названия, цвета, порядок и виды те же; первый рабочий — тот, куда легли сделки
  const before = stagesOf(p.id),
    after = stagesOf(copy);
  assert.deepEqual(
    after.map(({ name, color, sort_order, kind }) => ({ name, color, sort_order, kind })),
    before.map(({ name, color, sort_order, kind }) => ({ name, color, sort_order, kind })),
  );
  const first = after.find(s => s.kind === 'active');
  assert.equal(r.body.stage_id, first.id);

  // воронка: рабочая, в той же группе, сразу после исходной; внешний вид карточки тот же
  const pipe = one('SELECT * FROM pipelines WHERE id=?', copy);
  assert.equal(pipe.archived_at, null);
  assert.equal(pipe.group_id, p.group);
  assert.equal(pipe.sort_order, one('SELECT sort_order FROM pipelines WHERE id=?', p.id).sort_order + 1);
  assert.deepEqual(one('SELECT fields_json,show_avatar FROM deal_card_layouts WHERE pipeline_id=?', copy), {
    fields_json: '["price"]',
    show_avatar: 0,
  });

  // сделки: живые все, из корзины нет; все на первом этапе, причина отказа пустая
  const copies = dealsIn(copy);
  assert.deepEqual(
    copies.map(d => d.name),
    ['Рабочая', 'Успешная', 'Проигранная'],
  );
  assert.ok(copies.every(d => d.stage_id === first.id && d.loss_reason === '' && d.board_position === null));
  const c = copies[0];
  assert.deepEqual(
    [c.contact_id, c.company_id, c.price, c.source, c.tags, c.description, c.owner_id, c.created_by],
    [contact, company, 1500, 'Сайт', 'VIP, опт', 'Описание', admin, admin],
  );
  // контакты — те же записи, в том же порядке; новых контактов и компаний нет
  assert.deepEqual(
    all('SELECT contact_id,created_at FROM deal_contacts WHERE deal_id=? ORDER BY created_at', c.id),
    all('SELECT contact_id,created_at FROM deal_contacts WHERE deal_id=? ORDER BY created_at', working),
  );
  assert.equal(one("SELECT COUNT(*) n FROM contacts WHERE name='Общий контакт'").n, 1);
  assert.equal(one("SELECT COUNT(*) n FROM companies WHERE name='Общая компания'").n, 1);
  assert.equal(dealField(c.id, field), 'значение поля');
  // задачи, примечания и история не копируются: лента копии — одна строка
  assert.equal(one('SELECT COUNT(*) n FROM tasks WHERE deal_id=?', c.id).n, 0);
  assert.equal(one('SELECT COUNT(*) n FROM notes WHERE deal_id=?', c.id).n, 0);
  assert.deepEqual(all('SELECT event,user_id,via FROM activity WHERE deal_id=?', c.id), [
    { event: `Сделка создана как копия #${working}`, user_id: admin, via: null },
  ]);
  assert.equal(one('SELECT COUNT(*) n FROM deal_field_history WHERE deal_id=?', c.id).n, 0);
  // история этапов — одна строка «создана на первом этапе», автор — копирующий
  assert.deepEqual(all('SELECT from_stage_id,to_stage_id,user_id FROM deal_stage_history WHERE deal_id=?', c.id), [
    { from_stage_id: null, to_stage_id: first.id, user_id: admin },
  ]);
  // исходная не изменилась
  assert.equal(one('SELECT stage_id FROM deals WHERE id=?', working).stage_id, p.second);
  assert.equal(dealsIn(p.id).length, 3);
  // поток отпустил ворота записи
  assert.equal(isWriting(), false);
});

test('копия воронки: своё название, один ответственный на все или «как в исходной»; архивная — можно', async () => {
  const p = await newPipeline('Воронка ответственных');
  const roleAll = await newRole({ name: 'Все сделки', deal_scope: 'all', rights: ['deals.create'] });
  const manager = await newUser(roleAll.id),
    gone = await newUser(roleAll.id);
  newDeal('Менеджера', p.active, manager.id);
  newDeal('Уволенного', p.active, gone.id);
  newDeal('Без ответственного', p.active, null);
  disable(gone.id);
  db.prepare('UPDATE pipelines SET archived_at=CURRENT_TIMESTAMP WHERE id=?').run(p.id);

  const same = await call(owner, 'POST', `/pipelines/${p.id}/copy`, { name: '  Как в исходной  ', owner_id: null });
  assert.equal(same.status, 201, JSON.stringify(same.body));
  assert.equal(same.body.name, 'Как в исходной');
  assert.equal(one('SELECT archived_at FROM pipelines WHERE id=?', same.body.id).archived_at, null);
  // отключённого назначить нельзя — копия у копирующего; «без ответственного» администратору можно
  assert.deepEqual(
    dealsIn(same.body.id).map(d => [d.name, d.owner_id]),
    [
      ['Менеджера', manager.id],
      ['Уволенного', admin],
      ['Без ответственного', null],
    ],
  );

  const chosen = await call(owner, 'POST', `/pipelines/${p.id}/copy`, { owner_id: manager.id });
  assert.equal(chosen.status, 201);
  assert.ok(dealsIn(chosen.body.id).every(d => d.owner_id === manager.id));
  assert.equal((await call(owner, 'POST', `/pipelines/${p.id}/copy`, { owner_id: gone.id })).status, 400);
  assert.equal((await call(owner, 'POST', `/pipelines/${p.id}/copy`, { name: '' })).status, 400);
  assert.equal((await call(owner, 'POST', `/pipelines/${p.id}/copy`, { name: 'x'.repeat(121) })).status, 400);
  assert.equal((await call(owner, 'POST', '/pipelines/999999/copy', {})).status, 404);
});

test('копия воронки — только администратор: роль с правами воронок и сделок получает 403, база не меняется', async () => {
  const p = await newPipeline('Чужая для копии');
  newDeal('Сделка', p.active, admin);
  const strong = await newRole({
    name: 'Настройщик',
    deal_scope: 'all',
    rights: ['settings.pipelines', 'deals.create', 'deals.edit'],
  });
  const weak = await newRole({ name: 'Без воронок', deal_scope: 'all', rights: ['deals.create'] });
  const pipelines = () => one('SELECT COUNT(*) n FROM pipelines').n;
  const count = pipelines();
  for (const role of [strong, weak]) {
    const cookie = await login((await newUser(role.id)).email);
    const r = await call(cookie, 'POST', `/pipelines/${p.id}/copy`, {});
    assert.equal(r.status, 403, role.name);
  }
  assert.equal(pipelines(), count);
});

test('копия воронки по личному ключу администратора: поля «Только из API» не копируются, в ленте «через API»', async () => {
  const p = await newPipeline('Воронка для ключа');
  const plain = newField(),
    apiOnly = newField(1);
  const deal = newDeal('По ключу', p.active, admin);
  setField(plain, deal, 'обычное');
  setField(apiOnly, deal, 'только из API');
  const key = await call(owner, 'POST', '/me/keys', { kind: 'personal', name: 'Агент копий' });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  const r = await call('', 'POST', `/pipelines/${p.id}/copy`, {}, { Authorization: `Bearer ${key.body.token}` });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const [copy] = dealsIn(r.body.id);
  assert.equal(dealField(copy.id, plain), 'обычное');
  assert.equal(dealField(copy.id, apiOnly), undefined);
  assert.equal(one('SELECT via FROM activity WHERE deal_id=?', copy.id).via, 'api');
});

test('«Копировать в»: выбранные сделки на этап другой воронки по тем же правилам', async () => {
  const from = await newPipeline('Откуда копируем'),
    to = await newPipeline('Куда копируем');
  const field = newField();
  const contact = newContact('Контакт массовой копии');
  const a = newDeal('Первая', from.active, admin),
    b = newDeal('Вторая', from.won, admin);
  db.prepare("UPDATE deals SET contact_id=?,tags='опт',price=700 WHERE id=?").run(contact, a);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(a, contact);
  setField(field, a, 'поле первой');
  db.prepare("INSERT INTO notes (deal_id,user_id,body) VALUES (?,?,'Не копируется')").run(a, admin);

  const r = await call(owner, 'POST', '/deals/bulk-copy', { ids: [b, a], stage_id: to.active });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.copied, 2);
  const copies = dealsIn(to.id);
  assert.deepEqual(
    copies.map(d => [d.name, d.stage_id, d.contact_id, d.tags, d.price]),
    [
      ['Первая', to.active, contact, 'опт', 700],
      ['Вторая', to.active, null, '', 0],
    ],
  );
  assert.equal(r.body.first_id, copies[0].id);
  assert.equal(dealField(copies[0].id, field), 'поле первой');
  assert.equal(one('SELECT COUNT(*) n FROM deal_contacts WHERE deal_id=?', copies[0].id).n, 1);
  assert.equal(one('SELECT COUNT(*) n FROM notes WHERE deal_id=?', copies[0].id).n, 0);
  // исходные остались на месте
  assert.deepEqual(
    dealsIn(from.id).map(d => d.id),
    [a, b],
  );

  // этап «не реализовано» — только с причиной; причина ложится в копии
  assert.equal((await call(owner, 'POST', '/deals/bulk-copy', { ids: [a], stage_id: to.lost })).status, 400);
  const lost = await call(owner, 'POST', '/deals/bulk-copy', { ids: [a], stage_id: to.lost, loss_reason: 'Дорого' });
  assert.equal(lost.status, 200);
  assert.equal(one('SELECT loss_reason FROM deals WHERE id=?', lost.body.first_id).loss_reason, 'Дорого');

  // «все по фильтру»: тот же запрос, что у доски, и сколько сделок видел человек
  const query = `pipeline_id=${from.id}`;
  const stale = await call(owner, 'POST', '/deals/bulk-copy', { query, expected: 5, stage_id: to.active });
  assert.equal(stale.status, 409);
  const byFilter = await call(owner, 'POST', '/deals/bulk-copy', { query, expected: 2, stage_id: to.active });
  assert.equal(byFilter.status, 200, JSON.stringify(byFilter.body));
  assert.equal(byFilter.body.copied, 2);

  // ответственный — как у копии воронки: один сотрудник на все копии или «как в исходной»; проверка — как у новой сделки
  const roleAll = await newRole({ name: 'Все для «Копировать в»', deal_scope: 'all', rights: ['deals.create'] });
  const manager = await newUser(roleAll.id),
    gone = await newUser(roleAll.id);
  disable(gone.id);
  const chosen = await call(owner, 'POST', '/deals/bulk-copy', {
    ids: [a, b],
    stage_id: to.active,
    owner_id: manager.id,
  });
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.deepEqual(
    all('SELECT owner_id FROM deals WHERE id>=? ORDER BY id', chosen.body.first_id).map(d => d.owner_id),
    [manager.id, manager.id],
  );
  const same = await call(owner, 'POST', '/deals/bulk-copy', { ids: [a], stage_id: to.active, owner_id: null });
  assert.equal(one('SELECT owner_id FROM deals WHERE id=?', same.body.first_id).owner_id, admin);
  assert.equal(
    (await call(owner, 'POST', '/deals/bulk-copy', { ids: [a], stage_id: to.active, owner_id: gone.id })).status,
    400,
  );
});

test('«Копировать в» запускает триггеры этапа назначения, как у новой сделки; копия воронки — нет', async () => {
  const from = await newPipeline('Откуда с триггерами'),
    to = await newPipeline('Куда с триггерами');
  const a = newDeal('С триггером', from.active, admin);
  const trigger = (stageId, action, config) =>
    db
      .prepare("INSERT INTO stage_triggers (stage_id,event,action,config_json) VALUES (?,'enter',?,?)")
      .run(stageId, action, JSON.stringify(config));
  trigger(to.active, 'task', {
    title: 'Позвонить по копии',
    task_type: 'Связаться',
    due_days: 1,
    due_mode: 'days',
    due_time: '',
    assignee: 'deal_owner',
    important: false,
  });
  trigger(to.active, 'tag', { tags: 'из копии' });
  // у исходного этапа свой триггер: копия воронки его не переносит и не запускает
  trigger(from.active, 'tag', { tags: 'не должно быть' });

  const r = await call(owner, 'POST', '/deals/bulk-copy', { ids: [a], stage_id: to.active });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const copy = r.body.first_id;
  const task = one('SELECT title,owner_id,created_by FROM tasks WHERE deal_id=?', copy);
  assert.deepEqual({ ...task }, { title: 'Позвонить по копии', owner_id: admin, created_by: admin });
  assert.match(one('SELECT tags FROM deals WHERE id=?', copy).tags, /из копии/);
  assert.deepEqual(
    all('SELECT event FROM activity WHERE deal_id=? ORDER BY id', copy).map(e => e.event),
    [`Сделка создана как копия #${a}`, 'Триггер: задача «Позвонить по копии»', 'Триггер: тег «из копии»'],
  );
  assert.equal(one('SELECT COUNT(*) n FROM stage_trigger_runs WHERE deal_id=?', copy).n, 2);

  const pc = await call(owner, 'POST', `/pipelines/${from.id}/copy`, { name: 'Копия с триггерами' });
  assert.equal(pc.status, 201, JSON.stringify(pc.body));
  const copied = dealsIn(pc.body.id);
  assert.equal(copied.length, 1);
  assert.doesNotMatch(copied[0].tags || '', /не должно быть/);
  assert.equal(one('SELECT COUNT(*) n FROM tasks WHERE deal_id=?', copied[0].id).n, 0);
});

test('копия воронки открывается тем же сотрудникам с «только назначенными воронками»; окно знает, кто её не увидит', async () => {
  const p = await newPipeline('Назначенная воронка');
  const role = await newRole({
    name: 'Только назначенные для копии',
    deal_scope: 'own',
    pipeline_scope: 'assigned',
    rights: ['deals.create'],
  });
  const seen = await newUser(role.id),
    unseen = await newUser(role.id);
  await setPipelines(seen.id, [p.id]);
  newDeal('Сделка назначенного', p.active, seen.id);
  newDeal('Сделка неназначенного', p.active, unseen.id);
  newDeal('Сделка администратора', p.active, admin);

  // предпросмотр: число, первый этап; с галочкой не увидит только тот, кому исходная не назначена
  const preview = await call(owner, 'GET', `/pipelines/${p.id}/copy-preview?owner_id=source&assign=1`);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.count, 3);
  assert.equal(preview.body.stage, stagesOf(p.id)[0].name);
  assert.deepEqual(
    preview.body.hidden.map(u => u.id),
    [unseen.id],
  );
  const without = await call(owner, 'GET', `/pipelines/${p.id}/copy-preview?owner_id=source&assign=0`);
  assert.deepEqual(without.body.hidden.map(u => u.id).sort(), [seen.id, unseen.id].sort());
  const toAdmin = await call(owner, 'GET', `/pipelines/${p.id}/copy-preview?owner_id=${admin}&assign=0`);
  assert.deepEqual(toAdmin.body.hidden, []);
  // предпросмотр — только администратору
  const manager = await login(seen.email);
  assert.equal((await call(manager, 'GET', `/pipelines/${p.id}/copy-preview`)).status, 403);

  // копия по умолчанию назначается тем же сотрудникам, строка в «Журнале действий»; ответ говорит, кто не увидит
  const r = await call(owner, 'POST', `/pipelines/${p.id}/copy`, { name: 'Назначенная копия' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.assigned, 1);
  assert.deepEqual(
    r.body.hidden.map(u => u.id),
    [unseen.id],
  );
  assert.ok(one('SELECT 1 FROM user_pipelines WHERE user_id=? AND pipeline_id=?', seen.id, r.body.id));
  assert.equal(one('SELECT COUNT(*) n FROM user_pipelines WHERE pipeline_id=?', r.body.id).n, 1);
  assert.match(
    one("SELECT event FROM access_activity WHERE target_type='user' AND target_id=? ORDER BY id DESC", seen.id).event,
    /воронки: \+ Назначенная копия/,
  );
  // назначенный сотрудник видит свою копию
  const mine = await call(manager, 'GET', `/deals?pipeline_id=${r.body.id}`);
  assert.equal(mine.status, 200);
  assert.deepEqual(
    (mine.body.items || mine.body).map(d => d.name),
    ['Сделка назначенного'],
  );

  // без галочки — назначений нет
  const bare = await call(owner, 'POST', `/pipelines/${p.id}/copy`, { name: 'Копия без назначений', assign: false });
  assert.equal(bare.status, 201);
  assert.equal(bare.body.assigned, 0);
  assert.equal(one('SELECT COUNT(*) n FROM user_pipelines WHERE pipeline_id=?', bare.body.id).n, 0);
  assert.equal(bare.body.hidden.length, 2);
});

test('«Копировать в»: корзина и чужие сделки — 404, невидимый этап — 400, без права создавать — 403', async () => {
  const from = await newPipeline('Своя для копий'),
    hidden = await newPipeline('Невидимая для копий');
  const ownRole = await newRole({ name: 'Свои с созданием', deal_scope: 'own', rights: ['deals.create'] });
  const viewer = await newRole({ name: 'Только смотрит', deal_scope: 'all', rights: ['deals.edit'] });
  const assigned = await newRole({
    name: 'Назначенные с созданием',
    deal_scope: 'all',
    pipeline_scope: 'assigned',
    rights: ['deals.create'],
  });
  const me = await newUser(ownRole.id);
  const cookie = await login(me.email);
  const mine = newDeal('Моя', from.active, me.id),
    foreign = newDeal('Чужая', from.active, admin),
    trashed = newDeal('Моя в корзине', from.active, me.id);
  db.prepare("UPDATE deals SET deleted_at='2026-12-01 10:00:00' WHERE id=?").run(trashed);
  const total = () => one('SELECT COUNT(*) n FROM deals').n;
  const count = total();
  assert.equal(
    (await call(cookie, 'POST', '/deals/bulk-copy', { ids: [mine, foreign], stage_id: from.active })).status,
    404,
  );
  assert.equal((await call(cookie, 'POST', '/deals/bulk-copy', { ids: [trashed], stage_id: from.active })).status, 404);
  assert.equal(total(), count);
  // «свои»: копия — моя; назначить копии другому роль «свои» не может
  const ok = await call(cookie, 'POST', '/deals/bulk-copy', { ids: [mine], stage_id: from.active });
  assert.equal(ok.status, 200);
  assert.equal(one('SELECT owner_id FROM deals WHERE id=?', ok.body.first_id).owner_id, me.id);
  const toOther = await call(cookie, 'POST', '/deals/bulk-copy', {
    ids: [mine],
    stage_id: from.active,
    owner_id: admin,
  });
  assert.equal(toOther.status, 403);

  const watcher = await login((await newUser(viewer.id)).email);
  assert.equal((await call(watcher, 'POST', '/deals/bulk-copy', { ids: [mine], stage_id: from.active })).status, 403);

  const limited = await newUser(assigned.id);
  await setPipelines(limited.id, [from.id]);
  const limitedCookie = await login(limited.email);
  const toHidden = await call(limitedCookie, 'POST', '/deals/bulk-copy', { ids: [foreign], stage_id: hidden.active });
  assert.equal(toHidden.status, 400);
  assert.equal(toHidden.body.error, 'Этап не найден');
  assert.equal((await call(owner, 'POST', '/deals/bulk-copy', { ids: [], stage_id: from.active })).status, 400);
});

test('поток копирования: пока пишет — ворота закрыты; сбой посреди транзакции не оставляет ничего; второе копирование сотрудника — отказ', async () => {
  const { createCopyPool, CopyFailedError, CopyUserBusyError } = await import('../server/copy-pool.js');
  const { copyGrant } = await import('../server/access/policy.js');
  const p = await newPipeline('Воронка потока');
  for (let i = 0; i < 3; i++) newDeal(`Поток ${i}`, p.active, admin);
  const pool = createCopyPool({ db, testMode: true });
  const req = { user: { id: admin } };
  const job = extra => ({
    kind: 'pipeline',
    userId: admin,
    pipelineId: p.id,
    name: 'Копия потока',
    scope: { sql: '1', params: {} },
    grant: copyGrant(req, { sourceOwners: [admin] }),
    ...extra,
  });
  const count = () => one('SELECT COUNT(*) n FROM pipelines').n;
  const before = count();

  const crashed = pool.run(job({ test: { crash: true } }));
  await assert.rejects(crashed, CopyFailedError);
  const thrown = pool.run(job({ test: { throw: true } }));
  await assert.rejects(thrown, CopyFailedError);
  assert.equal(count(), before);
  assert.equal(isWriting(), false);

  const slow = pool.run(job({ test: { sleepMs: 400 } }));
  await assert.rejects(pool.run(job()), CopyUserBusyError);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(pool.writing(), true);
  assert.equal(isWriting(), true);
  const result = await slow;
  assert.equal(result.copied, 3);
  assert.equal(pool.writing(), false);
  assert.equal(isWriting(), false);
  assert.equal(count(), before + 1);
  assert.equal(copyPool.stats().active, 0);
});

test('копии без вебхуков, без связей из корзины, с ролями этапов в отчётах', async () => {
  db.prepare(
    "INSERT INTO webhook_endpoints (name,url,secret,events_json) VALUES ('Копии','https://hooks.example.test/x','s','[\"deal.created\",\"deal.stage_changed\"]')",
  ).run();
  const events = () => one("SELECT COUNT(*) n FROM webhook_events WHERE event_type='deal.created'").n;
  const deliveries = () => one('SELECT COUNT(*) n FROM webhook_deliveries').n;
  const p = await newPipeline('Воронка вебхуков');
  db.prepare("INSERT INTO report_stage_roles (stage_id,role) VALUES (?,'first_touch')").run(p.active);
  db.prepare("INSERT INTO report_stage_roles (stage_id,role) VALUES (?,'meeting')").run(p.won);
  const live = newContact('Живой контакт'),
    trashedContact = newContact('Контакт в корзине'),
    trashedCompany = newCompany('Компания в корзине');
  // обычная новая сделка вебхук заводит: проверка, что подписка работает
  const before = events();
  const deal = newDeal('Со связями из корзины', p.active, admin);
  assert.equal(events(), before + 1);
  db.prepare('UPDATE deals SET contact_id=?,company_id=? WHERE id=?').run(trashedContact, trashedCompany, deal);
  for (const contact of [live, trashedContact])
    db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(deal, contact);
  db.prepare("UPDATE contacts SET deleted_at='2026-12-01 10:00:00' WHERE id=?").run(trashedContact);
  db.prepare("UPDATE companies SET deleted_at='2026-12-01 10:00:00' WHERE id=?").run(trashedCompany);
  const counted = [events(), deliveries()];

  const r = await call(owner, 'POST', `/pipelines/${p.id}/copy`, {});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const [copy] = dealsIn(r.body.id);
  assert.deepEqual([copy.contact_id, copy.company_id], [null, null]);
  assert.deepEqual(
    all('SELECT contact_id FROM deal_contacts WHERE deal_id=?', copy.id).map(row => row.contact_id),
    [live],
  );
  // роли этапов: этап копии получил роль этапа исходной
  const copied = stagesOf(r.body.id);
  assert.deepEqual(
    all(
      `SELECT s.kind,r.role FROM report_stage_roles r JOIN stages s ON s.id=r.stage_id WHERE s.pipeline_id=? ORDER BY s.sort_order`,
      r.body.id,
    ),
    [
      { kind: 'active', role: 'first_touch' },
      { kind: 'won', role: 'meeting' },
    ],
  );
  assert.equal(copied.length, stagesOf(p.id).length);
  const bulk = await call(owner, 'POST', '/deals/bulk-copy', { ids: [deal], stage_id: p.active });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.body));
  // ни копия воронки, ни «Копировать в» событий и доставок не завели
  assert.deepEqual([events(), deliveries()], counted);
  // глушение — только на подключении потока: новая сделка после копии снова заводит событие
  newDeal('После копии', p.active, admin);
  assert.equal(events(), counted[0] + 1);
  // подписка теста не должна слать доставки в сеть
  db.prepare(
    "DELETE FROM webhook_deliveries WHERE endpoint_id IN (SELECT id FROM webhook_endpoints WHERE name='Копии')",
  ).run();
  db.prepare("DELETE FROM webhook_endpoints WHERE name='Копии'").run();
});

test('копия воронки: больше 10 000 сделок — 400 с числом и пределом, база не меняется', async () => {
  const { copyLimitText } = await import('../server/deal-copy.js');
  const p = await newPipeline('Огромная воронка');
  db.prepare(
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10001) INSERT INTO deals (name,stage_id) SELECT 'Много '||i,? FROM n",
  ).run(p.active);
  const pipelines = one('SELECT COUNT(*) n FROM pipelines').n;
  const r = await call(owner, 'POST', `/pipelines/${p.id}/copy`, {});
  assert.equal(r.status, 400);
  assert.equal(r.body.error, copyLimitText(10001));
  assert.match(r.body.error, /^Сделок в воронке: 10\s001\. Копия воронки берёт не больше 10\s000/);
  assert.equal(one('SELECT COUNT(*) n FROM pipelines').n, pipelines);
  // в корзину: остальным тестам огромная воронка не нужна
  db.prepare("UPDATE deals SET deleted_at='2026-12-01 10:00:00' WHERE stage_id=?").run(p.active);
});

test('второе копирование того же сотрудника — 409 сразу, без Retry-After; пока идёт копия, ответы несут отметку «copy»', async () => {
  const { copyGrant } = await import('../server/access/policy.js');
  const p = await newPipeline('Воронка повтора');
  newDeal('Повтор', p.active, admin);
  const running = copyPool.run({
    kind: 'pipeline',
    userId: admin,
    pipelineId: p.id,
    name: 'Медленная копия',
    scope: { sql: '1', params: {} },
    grant: copyGrant({ user: { id: admin } }, { sourceOwners: [admin] }),
    test: { sleepMs: 700 },
  });
  for (let i = 0; i < 100 && !copyPool.writing(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(copyPool.writing(), true);
  const started = Date.now();
  const second = await call(owner, 'POST', `/pipelines/${p.id}/copy`, {});
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.error, 'У вас уже идёт копирование. Дождитесь его конца');
  assert.equal(second.headers.get('retry-after'), null);
  assert.ok(Date.now() - started < 500, 'ответ сразу, без ожидания у ворот записи');
  assert.equal(second.headers.get('x-writing'), 'copy');
  const bulk = await call(owner, 'POST', '/deals/bulk-copy', { ids: [1], stage_id: p.active });
  assert.equal(bulk.status, 409);
  const read = await call(owner, 'GET', '/pipelines');
  assert.equal(read.headers.get('x-writing'), 'copy');
  assert.equal((await running).copied, 1);
  assert.equal(copyPool.writing(), false);
});

test('планы копирования: исходные сделки, связи и поля — по индексам, без перебора больших таблиц', async () => {
  const { COPY_SQL } = await import('../server/deal-copy.js');
  const { accessFor, dealSqlFor, visibilityOf } = await import('../server/access/policy.js');
  const scopes = [
    ['all', 'all'],
    ['own', 'all'],
    ['group', 'all'],
    ['all', 'assigned'],
  ].map(([deal, pipe]) => {
    const access = accessFor({
      id: admin,
      role_id: 1,
      kind: 'staff',
      rights_json: '[]',
      deal_scope: deal,
      pipeline_scope: pipe,
      updated_at: 1,
      group_id: null,
    });
    return dealSqlFor(visibilityOf({ access }), 'd');
  });
  const plan = (sql, params) =>
    db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(params)
      .map(r => r.detail);
  const scanned = details =>
    details.filter(d => {
      const m = /^SCAN (\w+)/.exec(d);
      return (
        m &&
        ['deals', 'deal_contacts', 'custom_field_values', 'contacts', 'companies', 'd', 'dc', 'v', 'c', 'co'].includes(
          m[1],
        )
      );
    });
  for (const scope of scopes) {
    for (const sql of [
      COPY_SQL.pipelineDeals(scope.sql),
      COPY_SQL.pipelineOwners(scope.sql),
      COPY_SQL.pipelineCount(scope.sql),
    ]) {
      const details = plan(sql, { ...scope.params, pipeline: 1 });
      assert.deepEqual(scanned(details), [], `${sql}\n${JSON.stringify(details)}`);
      assert.ok(
        details.some(d => /SEARCH d USING (COVERING )?INDEX idx_deals_(stage_live|owner_live)/.test(d)),
        JSON.stringify(details),
      );
    }
  }
  const named = [
    [COPY_SQL.source, { ids: '[1,2]' }, /SEARCH d USING INTEGER PRIMARY KEY/],
    [COPY_SQL.contacts, { copy: 1, source: 2 }, /SEARCH dc USING (COVERING )?INDEX sqlite_autoindex_deal_contacts_1/],
    [COPY_SQL.stageRole, [1, 2], /SEARCH report_stage_roles USING INTEGER PRIMARY KEY/],
    [COPY_SQL.enterTriggers, [1], /SEARCH stage_triggers USING INDEX idx_stage_triggers_stage/],
    [
      COPY_SQL.fields,
      { copy: 1, source: 2, fields: '[1,2]' },
      /SEARCH v USING INDEX sqlite_autoindex_custom_field_values_1/,
    ],
  ];
  for (const [sql, params, index] of named) {
    const details = plan(sql, params);
    assert.deepEqual(scanned(details), [], `${sql}\n${JSON.stringify(details)}`);
    assert.ok(
      details.some(d => index.test(d)),
      `${sql}\n${JSON.stringify(details)}`,
    );
  }
});
