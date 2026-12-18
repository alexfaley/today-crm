// Привязка звонка или сообщения из подключения: channel_peers, телефон контакта, затем компании, сделка с самым поздним движением,
// заявка во «Входящих» с привязкой к контакту или в воронке подключения, повтор номера — в ту же заявку
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDb } from '../server/db.js';
import { findManager, ResolveError, resolveTarget } from '../server/comms/resolve.js';

function setup() {
  const db = createDb(':memory:');
  const pipeline = Number(db.prepare("INSERT INTO pipelines (name) VALUES ('Продажи')").run().lastInsertRowid);
  const inboxPipeline = Number(db.prepare("INSERT INTO pipelines (name) VALUES ('Звонки')").run().lastInsertRowid);
  const stage = kind =>
    Number(
      db.prepare('INSERT INTO stages (pipeline_id,name,kind) VALUES (?,?,?)').run(pipeline, kind, kind).lastInsertRowid,
    );
  const stages = { active: stage('active'), won: stage('won'), lost: stage('lost') };
  const linkId = Number(
    db
      .prepare(
        "INSERT INTO integration_links (name,kind,channels_json,pipeline_id) VALUES ('Телефония Манго','telephony','[]',?)",
      )
      .run(inboxPipeline).lastInsertRowid,
  );
  const link = db.prepare('SELECT * FROM integration_links WHERE id=?').get(linkId);
  const contact = (name, phone = '', companyId = null) =>
    Number(
      db.prepare('INSERT INTO contacts (name,phone,company_id) VALUES (?,?,?)').run(name, phone, companyId)
        .lastInsertRowid,
    );
  const company = (name, phone = '') =>
    Number(db.prepare('INSERT INTO companies (name,phone) VALUES (?,?)').run(name, phone).lastInsertRowid);
  const deal = ({
    name = 'Сделка',
    kind = 'active',
    contactId = null,
    companyId = null,
    updated = '2026-12-01 10:00:00',
  }) => {
    const id = Number(
      db
        .prepare('INSERT INTO deals (name,stage_id,contact_id,company_id,updated_at) VALUES (?,?,?,?,?)')
        .run(name, stages[kind], contactId, companyId, updated).lastInsertRowid,
    );
    if (contactId) db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(id, contactId);
    return id;
  };
  const lead = id => db.prepare('SELECT * FROM inbox_leads WHERE id=?').get(id);
  return { db, link, pipeline, inboxPipeline, contact, company, deal, lead };
}

test('привязка: по channel_peers — контакт мессенджера без номера', () => {
  const { db, link, contact, deal } = setup();
  const olga = contact('Ольга');
  const dealId = deal({ contactId: olga });
  db.prepare('INSERT INTO channel_peers (integration_id,channel,peer,contact_id) VALUES (?,?,?,?)').run(
    link.id,
    'telegram',
    '9161234567',
    olga,
  );
  assert.deepEqual(resolveTarget(db, { link, channel: 'telegram', peer: '9161234567' }), {
    dealId,
    inboxLeadId: null,
    contactId: olga,
  });
  // номер Telegram без «+» — это не телефон: контакт с похожим номером не находится, заявка новая
  const ivan = contact('Иван', '+7 916 765-43-21');
  deal({ contactId: ivan });
  const other = resolveTarget(db, { link, channel: 'telegram', peer: '9167654321' });
  assert.equal(other.dealId, null);
  assert.equal(other.contactId, null);
  assert.ok(other.inboxLeadId);
  db.close();
});

test('привязка: по телефону контакта в любом написании', () => {
  const { db, link, contact, deal } = setup();
  const anna = contact('Анна', '+7 (916) 123-45-67');
  const dealId = deal({ contactId: anna });
  for (const peer of ['89161234567', '+79161234567', '9161234567'])
    assert.deepEqual(resolveTarget(db, { link, peer }), { dealId, inboxLeadId: null, contactId: anna }, peer);
  // WhatsApp: номер с суффиксом мостика — тот же телефон
  assert.deepEqual(resolveTarget(db, { link, channel: 'whatsapp', peer: '79161234567@c.us' }), {
    dealId,
    inboxLeadId: null,
    contactId: anna,
  });
  db.close();
});

test('привязка: по телефону компании, когда контакта с номером нет', () => {
  const { db, link, company, deal } = setup();
  const romashka = company('ООО Ромашка', '8 495 111-22-33');
  const old = deal({ companyId: romashka, updated: '2026-11-01 10:00:00' });
  const fresh = deal({ companyId: romashka, updated: '2026-12-02 10:00:00' });
  assert.notEqual(old, fresh);
  assert.deepEqual(resolveTarget(db, { link, peer: '+7 495 111 22 33' }), {
    dealId: fresh,
    inboxLeadId: null,
    contactId: null,
  });
  db.close();
});

test('привязка: открытая сделка с самым поздним движением', () => {
  const { db, link, contact, deal } = setup();
  const anna = contact('Анна', '+79161234567');
  deal({ contactId: anna, updated: '2026-11-20 10:00:00' });
  const latest = deal({ contactId: anna, updated: '2026-12-03 10:00:00' });
  deal({ contactId: anna, updated: '2026-11-25 10:00:00' });
  // закрытая сделка позже открытых не выигрывает
  deal({ contactId: anna, kind: 'won', updated: '2026-12-05 10:00:00' });
  // удалённая сделка не в счёт
  const trashed = deal({ contactId: anna, updated: '2026-12-06 10:00:00' });
  db.prepare("UPDATE deals SET deleted_at='2026-12-06 11:00:00' WHERE id=?").run(trashed);
  assert.equal(resolveTarget(db, { link, peer: '+79161234567' }).dealId, latest);
  db.close();
});

test('привязка: нет открытых — последняя закрытая', () => {
  const { db, link, contact, deal } = setup();
  const anna = contact('Анна', '+79161234567');
  deal({ contactId: anna, kind: 'won', updated: '2026-11-20 10:00:00' });
  const lastClosed = deal({ contactId: anna, kind: 'lost', updated: '2026-12-01 10:00:00' });
  assert.deepEqual(resolveTarget(db, { link, peer: '89161234567' }), {
    dealId: lastClosed,
    inboxLeadId: null,
    contactId: anna,
  });
  db.close();
});

test('привязка: контакт без сделок — заявка с привязкой к контакту', () => {
  const { db, link, inboxPipeline, contact, lead } = setup();
  const anna = contact('Анна Петрова', '+7 916 123-45-67');
  const result = resolveTarget(db, { link, peer: '89161234567' });
  assert.equal(result.dealId, null);
  assert.equal(result.contactId, anna);
  const row = lead(result.inboxLeadId);
  assert.equal(row.pipeline_id, inboxPipeline);
  assert.equal(row.status, 'pending');
  assert.equal(row.source, 'Телефония Манго');
  assert.equal(row.contact_name, 'Анна Петрова');
  // по этому телефону принятие заявки найдёт тот же контакт (existingContact в server/routes/inbox.js)
  assert.equal(row.phone, '+79161234567');
  // повтор от того же контакта — та же заявка
  assert.deepEqual(resolveTarget(db, { link, peer: '+79161234567' }), result);
  db.close();
});

test('привязка: незнакомый номер — заявка в воронке подключения', () => {
  const { db, link, inboxPipeline, lead } = setup();
  const result = resolveTarget(db, { link, peer: '+7 (903) 555-44-33' });
  assert.equal(result.dealId, null);
  assert.equal(result.contactId, null);
  const row = lead(result.inboxLeadId);
  assert.equal(row.pipeline_id, inboxPipeline);
  assert.equal(row.status, 'pending');
  assert.equal(row.source, 'Телефония Манго');
  assert.equal(row.phone, '+79035554433');
  assert.equal(row.title, 'Звонок: +79035554433');
  // сообщение из мессенджера без номера: телефон пустой, в названии — собеседник
  const chat = resolveTarget(db, { link, channel: 'telegram', peer: '@ivan_petrov' });
  const chatRow = lead(chat.inboxLeadId);
  assert.equal(chatRow.phone, '');
  assert.equal(chatRow.title, 'Сообщение: @ivan_petrov');
  db.close();
});

test('привязка: повтор с того же номера — та же неразобранная заявка', () => {
  const { db, link, lead } = setup();
  const first = resolveTarget(db, { link, peer: '+79035554433' });
  // тот же номер в другом написании и сообщением в WhatsApp — та же заявка
  assert.deepEqual(resolveTarget(db, { link, peer: '8 903 555-44-33' }), first);
  assert.deepEqual(resolveTarget(db, { link, channel: 'whatsapp', peer: '79035554433' }), first);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM inbox_leads').get().n, 1);
  // Telegram: повтор того же собеседника того же подключения — та же заявка
  const chat = resolveTarget(db, { link, channel: 'telegram', peer: '@ivan_petrov' });
  assert.deepEqual(resolveTarget(db, { link, channel: 'telegram', peer: '@ivan_petrov' }), chat);
  assert.notEqual(chat.inboxLeadId, first.inboxLeadId);
  // заявку разобрали (отклонили) — следующий звонок даёт новую
  db.prepare("UPDATE inbox_leads SET status='rejected' WHERE id=?").run(first.inboxLeadId);
  const next = resolveTarget(db, { link, peer: '+79035554433' });
  assert.notEqual(next.inboxLeadId, first.inboxLeadId);
  assert.equal(lead(next.inboxLeadId).status, 'pending');
  db.close();
});

test('привязка: deal_id от мостика проверяется: чужой номер → ошибка 400', () => {
  const { db, link, contact, deal } = setup();
  const anna = contact('Анна', '+79161234567');
  const annaDeal = deal({ contactId: anna });
  const other = deal({ name: 'Другая' });
  // мостик знает лучше: его сделка, контакт — по номеру
  assert.deepEqual(resolveTarget(db, { link, peer: '+79161234567', dealId: other }), {
    dealId: other,
    inboxLeadId: null,
    contactId: anna,
  });
  // мостик прислал контакт — сделка по правилу контакта
  assert.deepEqual(resolveTarget(db, { link, peer: '+70000000000', contactId: anna }), {
    dealId: annaDeal,
    inboxLeadId: null,
    contactId: anna,
  });
  const trashed = deal({ name: 'В корзине' });
  db.prepare("UPDATE deals SET deleted_at='2026-12-06 11:00:00' WHERE id=?").run(trashed);
  for (const dealId of [999999, trashed])
    assert.throws(() => resolveTarget(db, { link, peer: '+79161234567', dealId }), { status: 400 }, `сделка ${dealId}`);
  assert.throws(() => resolveTarget(db, { link, peer: '+79161234567', contactId: 999999 }), { status: 400 });
  // ни собеседника, ни записи — привязать не к чему
  assert.throws(() => resolveTarget(db, { link, peer: '' }), { status: 400 });
  // ничего не создано
  assert.equal(db.prepare('SELECT COUNT(*) n FROM inbox_leads').get().n, 0);
  db.close();
});

test('привязка: findManager по почте и по номеру; неизвестный → null', () => {
  const { db } = setup();
  const role = db.prepare("SELECT id FROM roles WHERE kind<>'guest' ORDER BY id LIMIT 1").pluck().get();
  const maria = Number(
    db
      .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Мария','maria@example.test','x',?)")
      .run(role).lastInsertRowid,
  );
  assert.equal(findManager(db, 'maria@example.test'), maria);
  assert.equal(findManager(db, '  Maria@Example.TEST '), maria);
  assert.equal(findManager(db, maria), maria);
  assert.equal(findManager(db, String(maria)), maria);
  for (const unknown of ['nobody@example.test', 999999, '', null, undefined, 'мария'])
    assert.equal(findManager(db, unknown), null, String(unknown));
  // отключённый сотрудник автором не становится
  db.prepare('UPDATE users SET disabled_at=1 WHERE id=?').run(maria);
  assert.equal(findManager(db, 'maria@example.test'), null);
  db.close();
});

test('привязка: контакт от мостика без собеседника — у каждого контакта своя заявка', () => {
  const { db, link, contact, lead } = setup();
  const anna = contact('Анна', '+79161234567');
  const oleg = contact('Олег', '+79037654321');
  const forAnna = resolveTarget(db, { link, contactId: anna });
  const forOleg = resolveTarget(db, { link, contactId: oleg });
  assert.notEqual(forAnna.inboxLeadId, forOleg.inboxLeadId);
  assert.equal(lead(forOleg.inboxLeadId).contact_name, 'Олег');
  assert.deepEqual(resolveTarget(db, { link, contactId: anna }), forAnna);
  db.close();
});

test('привязка: заявка помнит контакт (contact_id) — из channel_peers, по телефону и от мостика', () => {
  const { db, link, contact, lead } = setup();
  const olga = contact('Ольга');
  db.prepare('INSERT INTO channel_peers (integration_id,channel,peer,contact_id) VALUES (?,?,?,?)').run(
    link.id,
    'telegram',
    '@olga',
    olga,
  );
  const byPeer = resolveTarget(db, { link, channel: 'telegram', peer: '@olga' });
  assert.equal(lead(byPeer.inboxLeadId).contact_id, olga);
  const anna = contact('Анна', '+79161234567');
  assert.equal(lead(resolveTarget(db, { link, peer: '89161234567' }).inboxLeadId).contact_id, anna);
  const ivan = contact('Иван', '+79162223344');
  const fromBridge = resolveTarget(db, { link, channel: 'whatsapp', peer: '+79035550011', contactId: ivan });
  assert.equal(fromBridge.contactId, ivan);
  assert.equal(lead(fromBridge.inboxLeadId).contact_id, ivan);
  // незнакомый номер — заявка без контакта
  assert.equal(lead(resolveTarget(db, { link, peer: '+79030000001' }).inboxLeadId).contact_id, null);
  db.close();
});

test('привязка: открытая сделка в архивной воронке не выбирается, закрытая из архива — запасной вариант', () => {
  const { db, link, contact, deal } = setup();
  const anna = contact('Анна', '+79161234567');
  const archivedPipeline = Number(
    db.prepare("INSERT INTO pipelines (name,archived_at) VALUES ('Архив','2026-11-01')").run().lastInsertRowid,
  );
  const archivedStage = (kind, name) =>
    Number(
      db.prepare('INSERT INTO stages (pipeline_id,name,kind) VALUES (?,?,?)').run(archivedPipeline, name, kind)
        .lastInsertRowid,
    );
  const archivedDeal = (stageId, updated) => {
    const id = Number(
      db
        .prepare('INSERT INTO deals (name,stage_id,contact_id,updated_at) VALUES (?,?,?,?)')
        .run('Архивная', stageId, anna, updated).lastInsertRowid,
    );
    db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(id, anna);
    return id;
  };
  const openArchived = archivedDeal(archivedStage('active', 'Новые'), '2026-12-05 10:00:00');
  const open = deal({ contactId: anna, updated: '2026-11-01 10:00:00' });
  assert.equal(resolveTarget(db, { link, peer: '+79161234567' }).dealId, open);
  // рабочей открытой нет: самая поздняя из прочих, в том числе из архива
  db.prepare('DELETE FROM deals WHERE id=?').run(open);
  const closedArchived = archivedDeal(archivedStage('won', 'Успех'), '2026-12-06 10:00:00');
  assert.equal(resolveTarget(db, { link, peer: '+79161234567' }).dealId, closedArchived);
  assert.notEqual(closedArchived, openArchived);
  db.close();
});

test('привязка: воронка подключения удалена или в архиве — первая рабочая, в источнике пометка', () => {
  const { db, link, inboxPipeline, lead } = setup();
  const SUFFIX = ' (воронка подключения не найдена)';
  db.prepare("UPDATE pipelines SET archived_at='2026-12-01' WHERE id=?").run(inboxPipeline);
  // первая рабочая воронка по порядку меню (в новой базе — воронка по умолчанию)
  const pipeline = db
    .prepare('SELECT id FROM pipelines WHERE archived_at IS NULL ORDER BY sort_order, id LIMIT 1')
    .pluck()
    .get();
  assert.notEqual(pipeline, inboxPipeline);
  const archived = lead(resolveTarget(db, { link, peer: '+79030000002' }).inboxLeadId);
  assert.equal(archived.pipeline_id, pipeline);
  assert.equal(archived.source, 'Телефония Манго' + SUFFIX);
  const gone = { ...link, pipeline_id: null };
  const missing = lead(resolveTarget(db, { link: gone, peer: '+79030000003' }).inboxLeadId);
  assert.equal(missing.pipeline_id, pipeline);
  assert.equal(missing.source, 'Телефония Манго' + SUFFIX);
  // длинное название подключения: пометка не теряется в пределе поля
  const long = { ...gone, name: 'Т'.repeat(300) };
  const cut = lead(resolveTarget(db, { link: long, peer: '+79030000004' }).inboxLeadId).source;
  assert.ok(cut.length <= 255 && cut.endsWith(SUFFIX), cut);
  // своя воронка на месте — без пометки
  db.prepare('UPDATE pipelines SET archived_at=NULL WHERE id=?').run(inboxPipeline);
  assert.equal(lead(resolveTarget(db, { link, peer: '+79030000005' }).inboxLeadId).source, 'Телефония Манго');
  db.close();
});

// ни одной рабочей воронки — заявке некуда лечь, ResolveError (ответ 400
// мостику), заявка не заводится
test('привязка: ни одной рабочей воронки — ResolveError, заявки нет', () => {
  const { db, link } = setup();
  db.prepare("UPDATE pipelines SET archived_at='2026-12-01'").run();
  const before = db.prepare('SELECT COUNT(*) FROM inbox_leads').pluck().get();
  assert.throws(
    () => resolveTarget(db, { link, peer: '+79030000009' }),
    error => error instanceof ResolveError && error.status === 400 && /Нет воронки для заявки/.test(error.message),
  );
  assert.throws(() => resolveTarget(db, { link: { ...link, pipeline_id: null }, peer: '+79030000010' }), ResolveError);
  assert.equal(db.prepare('SELECT COUNT(*) FROM inbox_leads').pluck().get(), before);
  db.close();
});

// финальная проверка, I1: склейка контактов переносит собеседников мессенджера, переписку и заявки «Входящих»
// на главный контакт. Иначе следующее сообщение «@nick» искало бы контакт в корзине и падало новой заявкой
test('привязка: после склейки «@nick» в настоящий контакт сообщение ложится в его сделку, откат всё возвращает', async () => {
  const { createDuplicates } = await import('../server/duplicates.js');
  const { db, link, contact, deal } = setup();
  const ivan = contact('Иван Петров', '+7 916 111-22-33');
  const dealId = deal({ contactId: ivan });
  const nick = contact('@nick');
  db.prepare('INSERT INTO channel_peers (integration_id,channel,peer,contact_id) VALUES (?,?,?,?)').run(
    link.id,
    'telegram',
    '@nick',
    nick,
  );
  const leadId = Number(
    db
      .prepare(
        "INSERT INTO inbox_leads (pipeline_id,title,source,status,contact_id) VALUES (?,'Заявка','Telegram','pending',?)",
      )
      .run(link.pipeline_id, nick).lastInsertRowid,
  );
  const comm = Number(
    db
      .prepare(
        "INSERT INTO deal_communications (inbox_lead_id,kind,direction,body,channel,peer,contact_id,integration_id,source) VALUES (?,'message','incoming','Привет','telegram','@nick',?,?,'integration')",
      )
      .run(leadId, nick, link.id).lastInsertRowid,
  );
  const owners = () => ({
    peer: db.prepare('SELECT contact_id FROM channel_peers WHERE peer=?').pluck().get('@nick'),
    comm: db.prepare('SELECT contact_id FROM deal_communications WHERE id=?').pluck().get(comm),
    lead: db.prepare('SELECT contact_id FROM inbox_leads WHERE id=?').pluck().get(leadId),
  });
  const duplicates = createDuplicates(db);
  const target = db.prepare('SELECT * FROM contacts WHERE id=?').get(ivan);
  const values = Object.fromEntries(duplicates.FIELDS.contact.map(field => [field, target[field]]));
  const merged = duplicates.merge({
    kind: 'contact',
    targetId: ivan,
    sourceIds: [nick],
    values,
    custom: {},
    userId: null,
    event: () => {},
  });
  assert.deepEqual(owners(), { peer: ivan, comm: ivan, lead: ivan });
  assert.deepEqual(resolveTarget(db, { link, channel: 'telegram', peer: '@nick' }), {
    dealId,
    inboxLeadId: null,
    contactId: ivan,
  });
  duplicates.undoMerge(merged.id, null, () => {});
  assert.deepEqual(owners(), { peer: nick, comm: nick, lead: nick });
  db.close();
});
