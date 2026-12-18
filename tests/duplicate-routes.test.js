// Сторож путей защиты от дублей: каждый путь, который заводит контакт или
// компанию или меняет их телефон, почту, ИНН, сайт, пробует завести дубль. Формы отвечают 409 с найденной записью,
// администратор может «Всё равно создать», пути без формы берут найденную. Новый путь записи в контакты и компании —
// строка в WRITERS ниже с проверкой здесь, иначе тест падает.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from './access-helpers.mjs';
import { legacyDuplicates } from './dup-legacy.mjs';

// файлы сервера, которые пишут новые контакты и компании, и чем проверен каждый
const WRITERS = {
  'server/routes/contacts.js': 'формы контакта и компании: 409, force_duplicate',
  'server/routes/deals.js': 'контакт в сделке и быстрая сделка: 409, link_duplicate',
  'server/routes/inbox.js': '«Входящие»: найденный контакт (findDuplicate)',
  'server/routes/import-export.js': 'загрузка CSV: найденная запись дописывается (matched)',
  'server/import/ops.js': 'загрузка через агента: new-deals ищет findDuplicate, fillContact не пишет занятое',
  'server/migration/load-people.js':
    'переезд из ОМА: KeyIndex находит запись, склейка с картой; tests/migration-load-people.test.js',
};

function serverFiles(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? serverFiles(path) : path.endsWith('.js') ? [path] : [];
  });
}

test('новый путь записи контактов и компаний не проходит мимо проверки', () => {
  const found = serverFiles('server').filter(path =>
    /INSERT INTO (contacts|companies)\b/.test(readFileSync(path, 'utf8')),
  );
  const unknown = found.filter(path => !WRITERS[path] && !path.endsWith('duplicate-guard.js'));
  assert.deepEqual(unknown, [], 'новый путь: проверка дублей и строка в WRITERS');
});

const t = await startServer('duplicate-routes');
const { db, call, owner, newRole, newUser, login } = t;
const MANAGER = [
  'contacts.create',
  'contacts.edit',
  'contacts.import',
  'deals.create',
  'deals.edit',
  'see.contact_details',
  'section.inbox',
];
const manager = async () => {
  const role = await newRole({ rights: MANAGER, contact_access: 'own', company_access: 'own' });
  const user = await newUser(role.id);
  return { ...user, cookie: await login(user.email) };
};
const [stage] = db.prepare("SELECT id,pipeline_id FROM stages WHERE kind='active' ORDER BY id").all();
const make = async (cookie, path, body) => {
  const r = await call(cookie, 'POST', path, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
const count = table => db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;
let phoneNo = 100;
const phone = () => `+7 (912) 000-${String(++phoneNo).slice(-2)}-${String(phoneNo).slice(0, 2)}`;

test('форма контакта: 409 с найденным; администратор — «Всё равно создать» с записью в журнал', async () => {
  const p = phone();
  const first = await make(owner, '/contacts', { name: 'Иван Первый', phone: p, email: 'ivan.first@example.test' });
  const again = await call(owner, 'POST', '/contacts', { name: 'Иван', phone: p.replace(/\D/g, '') });
  assert.equal(again.status, 409);
  assert.equal(again.body.duplicate.id, first.id);
  assert.equal(again.body.duplicate.by, 'phone');
  assert.equal(again.body.duplicate.visible, true);
  assert.equal(again.body.duplicate.name, 'Иван Первый');
  assert.equal(again.body.duplicate.force, true);
  const mail = await call(owner, 'POST', '/contacts', { name: 'Иван', email: 'IVAN.FIRST@example.test' });
  assert.equal(mail.status, 409);
  assert.equal(mail.body.duplicate.by, 'email');
  const forced = await make(owner, '/contacts', { name: 'Иван Второй', phone: p, force_duplicate: true });
  assert.equal(db.prepare('SELECT duplicate_ok FROM contacts WHERE id=?').pluck().get(forced.id), 1);
  assert.ok(
    db
      .prepare("SELECT 1 FROM entity_activity WHERE entity_type='contact' AND entity_id=? AND event LIKE ?")
      .get(forced.id, `%дублем #${first.id}%`),
  );
});

test('менеджер: «Всё равно создать» нельзя; невидимый контакт — без данных, с ответственным', async () => {
  const m = await manager();
  const p = phone();
  await make(owner, '/contacts', { name: 'Секретный Клиент', phone: p });
  const before = count('contacts');
  const r = await call(m.cookie, 'POST', '/contacts', { name: 'Клиент', phone: p, force_duplicate: true });
  assert.equal(r.status, 409);
  assert.equal(r.body.duplicate.visible, false);
  assert.equal(r.body.duplicate.name, null);
  assert.equal(r.body.duplicate.force, false);
  assert.equal(r.body.duplicate.owner_name, 'Админ');
  assert.ok(!JSON.stringify(r.body).includes('Секретный'), 'имя невидимого контакта не отдаётся');
  assert.equal(count('contacts'), before);
});

test('правка: чужой телефон — 409; накопленный дубль правится; уход из компании с общим номером — 409', async () => {
  const p = phone();
  const a = await make(owner, '/contacts', { name: 'Анна', phone: p });
  const b = await make(owner, '/contacts', { name: 'Борис', phone: phone() });
  const taken = await call(owner, 'PATCH', `/contacts/${b.id}`, { phone: p });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.duplicate.id, a.id);
  const legacy = await legacyDuplicates(db, () => make(owner, '/contacts', { name: 'Анна вторая', phone: p }));
  assert.equal((await call(owner, 'PATCH', `/contacts/${legacy.id}`, { name: 'Анна Вторая', phone: p })).status, 200);
  // общий номер офиса
  const office = await make(owner, '/companies', { name: 'Офис Дубли' });
  const shared = phone();
  await make(owner, '/contacts', { name: 'Вера', phone: shared, company_id: office.id });
  const gleb = await make(owner, '/contacts', { name: 'Глеб', phone: shared, company_id: office.id });
  const leave = await call(owner, 'PATCH', `/contacts/${gleb.id}`, { company_id: null });
  assert.equal(leave.status, 409);
  const rename = await call(owner, 'PATCH', `/contacts/${gleb.id}`, { name: 'Вера' });
  assert.equal(rename.status, 409, 'то же имя в той же компании — тот же человек');
});

test('компания: сайт, телефон, ИНН — 409; одно название — можно', async () => {
  const site = await make(owner, '/companies', { name: 'Сайт Один', website: 'https://www.site-one.example/' });
  const r = await call(owner, 'POST', '/companies', { name: 'Другая', website: 'site-one.example/about' });
  assert.equal(r.status, 409);
  assert.equal(r.body.duplicate.by, 'site');
  assert.equal(r.body.duplicate.id, site.id);
  await make(owner, '/companies', { name: 'Сайт Один' });
  const field = await make(owner, '/custom-fields', { entity_type: 'company', name: 'ИНН', field_type: 'text' });
  const second = await make(owner, '/companies', { name: 'Второй ИНН' });
  assert.equal(
    (await call(owner, 'PUT', `/custom-fields/${field.id}/values/${site.id}`, { value: '7707083893' })).status,
    200,
  );
  const inn = await call(owner, 'PUT', `/custom-fields/${field.id}/values/${second.id}`, { value: '7707 083 893' });
  assert.equal(inn.status, 409);
  assert.equal(inn.body.duplicate.by, 'inn');
});

test('контакт в сделке: 409, «Привязать к сделке» берёт найденный, даже невидимый', async () => {
  const m = await manager();
  const p = phone();
  const hidden = await make(owner, '/contacts', { name: 'Чужой Клиент', phone: p });
  const deal = await make(m.cookie, '/deals', { name: 'Сделка с дублем', stage_id: stage.id });
  const r = await call(m.cookie, 'POST', `/deals/${deal.id}/contacts/new`, { name: 'Клиент', phone: p });
  assert.equal(r.status, 409);
  const before = count('contacts');
  const linked = await make(m.cookie, `/deals/${deal.id}/contacts/new`, {
    name: 'Клиент',
    phone: p,
    link_duplicate: true,
  });
  assert.equal(linked.id, hidden.id);
  assert.equal(count('contacts'), before);
  assert.ok(db.prepare('SELECT 1 FROM deal_contacts WHERE deal_id=? AND contact_id=?').get(deal.id, hidden.id));
  // быстрая сделка
  const quick = await call(m.cookie, 'POST', '/deals/quick', { stage_id: stage.id, contact_phone: p });
  assert.equal(quick.status, 409);
  const ok = await make(m.cookie, '/deals/quick', { stage_id: stage.id, contact_phone: p, link_duplicate: true });
  assert.equal(db.prepare('SELECT contact_id FROM deals WHERE id=?').pluck().get(ok.id), hidden.id);
  assert.equal(count('contacts'), before);
});

test('«Создать сделку с этим контактом»: этап менеджера, галочка «Дописать в контакт»', async () => {
  const m = await manager();
  const p = phone();
  const found = await make(owner, '/contacts', { name: 'Найденный Клиент', phone: p });
  const target = db.prepare("SELECT id FROM stages WHERE kind='active' ORDER BY id DESC").get();
  const before = count('contacts');
  // без галочки контакт не меняется
  const plain = await make(m.cookie, '/deals/quick', {
    stage_id: target.id,
    contact_phone: p,
    contact_work_phone: phone(),
    contact_email: 'plain.found@example.test',
    link_duplicate: true,
  });
  assert.deepEqual(
    { contact: plain.contact_id, linked: plain.linked, enriched: plain.enriched },
    { contact: found.id, linked: true, enriched: false },
  );
  assert.equal(db.prepare('SELECT stage_id FROM deals WHERE id=?').pluck().get(plain.id), target.id);
  const untouched = db.prepare('SELECT work_phone,email FROM contacts WHERE id=?').get(found.id);
  assert.deepEqual({ ...untouched }, { work_phone: '', email: '' });
  // с галочкой новые строки уходят в найденный контакт, совпавший телефон не повторяется
  const work = phone();
  const rich = await make(m.cookie, '/deals/quick', {
    stage_id: target.id,
    contact_phone: p,
    contact_work_phone: work,
    contact_email: 'rich.found@example.test',
    link_duplicate: true,
    enrich: true,
  });
  assert.equal(rich.enriched, true);
  const after = db.prepare('SELECT phone,work_phone,email FROM contacts WHERE id=?').get(found.id);
  assert.deepEqual({ ...after }, { phone: p, work_phone: work, email: 'rich.found@example.test' });
  assert.equal(count('contacts'), before);
  // контакт в открытой сделке: то же
  const deal = await make(m.cookie, '/deals', { name: 'Сделка для дописывания', stage_id: stage.id });
  const third = phone();
  const linked = await make(m.cookie, `/deals/${deal.id}/contacts/new`, {
    name: 'Клиент',
    phone: third,
    email: 'rich.found@example.test',
    link_duplicate: true,
    enrich: true,
  });
  assert.deepEqual({ id: linked.id, enriched: linked.enriched }, { id: found.id, enriched: true });
  assert.equal(
    db.prepare('SELECT phone FROM contacts WHERE id=?').pluck().get(found.id),
    `${p}, ${third}`,
    'третий телефон — через запятую',
  );
});

test('открытая сделка контакта в той же воронке: карточка новой сделки предупреждает, чужая сделка не видна', async () => {
  const person = await make(owner, '/contacts', { name: 'Дважды Клиент', phone: phone() });
  const first = await make(owner, '/deals/quick', { stage_id: stage.id, contact_id: person.id });
  const second = await make(owner, '/deals/quick', { stage_id: stage.id, contact_id: person.id });
  const card = await call(owner, 'GET', `/deals/${second.id}`);
  assert.deepEqual(card.body.open_twin, { id: first.id, name: `#${first.id}` });
  assert.ok(card.body.related_total >= 1);
  // менеджер видит только свою сделку: о чужой открытой ни слова
  const m = await manager();
  const mine = await make(m.cookie, '/deals/quick', { stage_id: stage.id, contact_phone: phone() });
  const own = db.prepare('SELECT contact_id FROM deals WHERE id=?').pluck().get(mine.id);
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(first.id, own);
  const seen = await call(m.cookie, 'GET', `/deals/${mine.id}`);
  assert.equal(seen.body.open_twin, null);
  assert.equal((await call(owner, 'GET', `/deals/${mine.id}`)).body.open_twin.id, first.id);
});

test('загрузка CSV: совпавшая строка дописывается в найденный контакт', async () => {
  const p = phone();
  const found = await make(owner, '/contacts', { name: 'Из CSV', phone: p });
  const r = await call(owner, 'POST', '/import/contacts.csv', {
    csv: `name,phone,email\nИз CSV снова,${p.replace(/\D/g, '')},csv.found@example.test\n`,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.imported, 0);
  assert.equal(r.body.matched, 1);
  assert.deepEqual(r.body.matched_ids, [found.id]);
  assert.equal(db.prepare('SELECT email FROM contacts WHERE id=?').pluck().get(found.id), 'csv.found@example.test');
});

test('«Входящие»: заявка с телефоном невидимого контакта — сделка с ним, контакт не дописан', async () => {
  const m = await manager();
  const p = phone();
  const hidden = await make(owner, '/contacts', { name: 'Заявитель', phone: p });
  const lead = db
    .prepare("INSERT INTO inbox_leads (pipeline_id,title,contact_name,phone,email,status) VALUES (?,?,?,?,?,'pending')")
    .run(stage.pipeline_id, 'Заявка дубль', 'Заявитель', p, 'new.mail@example.test').lastInsertRowid;
  const r = await call(m.cookie, 'POST', `/inbox/${lead}/accept`, { stage_id: stage.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const dealId = db.prepare('SELECT deal_id FROM inbox_leads WHERE id=?').pluck().get(lead);
  assert.equal(db.prepare('SELECT contact_id FROM deals WHERE id=?').pluck().get(dealId), hidden.id);
  assert.equal(db.prepare('SELECT email FROM contacts WHERE id=?').pluck().get(hidden.id), '', 'невидимый не дописан');
});

test('корзина: восстановить нельзя, если телефон занят; путь без своей проверки — 409, не 500', async () => {
  const p = phone();
  const old = await make(owner, '/contacts', { name: 'Старый', phone: p });
  assert.equal((await call(owner, 'DELETE', `/contacts/${old.id}`)).status, 200);
  const fresh = await make(owner, '/contacts', { name: 'Новый', phone: p });
  const restore = await call(owner, 'POST', `/contacts/${old.id}/restore`);
  assert.equal(restore.status, 409);
  assert.equal(restore.body.duplicate.id, fresh.id);
  // ИНН сразу нескольким компаниям (массовая правка) — база отменяет, ответ 409
  const field = db.prepare("SELECT id FROM custom_fields WHERE entity_type='company' AND name='ИНН'").get();
  const ids = [
    await make(owner, '/companies', { name: 'Масса 1' }),
    await make(owner, '/companies', { name: 'Масса 2' }),
  ];
  const bulk = await call(owner, 'POST', '/entities/bulk-field', {
    kind: 'company',
    ids: ids.map(row => row.id),
    field_id: field.id,
    value: '500100732259',
  });
  assert.equal(bulk.status, 409, JSON.stringify(bulk.body));
  assert.equal(bulk.body.error, 'Компания с таким ИНН уже есть');
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM custom_field_values WHERE field_id=? AND value=?').get(field.id, '500100732259')
      .n,
    0,
    'запись отменена целиком',
  );
});

// находки проверяющего — каждая своим тестом
test('409: невидимая запись и совпадение по скрытому телефону — без номера и названия', async () => {
  const m = await manager();
  const p = phone();
  await make(owner, '/contacts', { name: 'Чужой Скрытый', phone: p });
  const hidden = await call(m.cookie, 'POST', '/contacts', { name: 'Пробую', phone: p });
  assert.equal(hidden.status, 409);
  assert.deepEqual(
    { id: hidden.body.duplicate.id, name: hidden.body.duplicate.name, visible: hidden.body.duplicate.visible },
    { id: null, name: null, visible: false },
  );
  // своя запись, но роль не видит телефоны: 409 не подтверждает, чей это номер
  const role = await newRole({
    rights: MANAGER.filter(right => right !== 'see.contact_details'),
    contact_access: 'own',
    company_access: 'own',
  });
  const user = await newUser(role.id);
  const cookie = await login(user.email);
  const q = phone();
  const own = await make(cookie, '/contacts', { name: 'Свой Без Телефона', phone: q });
  const again = await call(cookie, 'POST', '/contacts', { name: 'Ещё', phone: q });
  assert.equal(again.status, 409);
  assert.equal(again.body.duplicate.id, null);
  assert.ok(!JSON.stringify(again.body).includes('Свой Без Телефона'));
  assert.ok(own.id);
});

test('слияние: чужой телефон в итоговых значениях — 409; телефон из сливаемых — можно', async () => {
  const m = await manager();
  const role = db.prepare('SELECT role_id FROM users WHERE id=?').pluck().get(m.id);
  db.prepare("UPDATE roles SET rights_json=json_insert(rights_json,'$[#]','contacts.delete') WHERE id=?").run(role);
  const cookie = await login(m.email);
  const alien = phone();
  await make(owner, '/contacts', { name: 'Чужой Для Слияния', phone: alien });
  const mine = phone();
  const a = await make(cookie, '/contacts', { name: 'Слить А', phone: mine });
  const b = await make(cookie, '/contacts', { name: 'Слить Б', phone: phone() });
  const values = { name: 'Слить А', phone: alien, work_phone: '', email: '', position: '', owner_id: m.id };
  const bad = await call(cookie, 'POST', '/merge', { kind: 'contact', target_id: a.id, source_ids: [b.id], values });
  assert.equal(bad.status, 409, JSON.stringify(bad.body));
  assert.equal(bad.body.duplicate.id, null, 'невидимый — без номера');
  assert.equal(db.prepare('SELECT duplicate_ok FROM contacts WHERE id=?').pluck().get(a.id), 0);
  const good = await call(cookie, 'POST', '/merge', {
    kind: 'contact',
    target_id: a.id,
    source_ids: [b.id],
    values: { ...values, phone: mine },
  });
  assert.equal(good.status, 200, JSON.stringify(good.body));
});

test('дописывание: значение, занятое третьей записью, пропускается; привязка — в журнале контакта', async () => {
  const m = await manager();
  const p = phone();
  const found = await make(m.cookie, '/contacts', { name: 'Дописать Сюда', phone: p });
  await make(owner, '/contacts', { name: 'Третий', email: 'third.taken@example.test' });
  const deal = await make(m.cookie, '/deals/quick', {
    stage_id: stage.id,
    contact_phone: p,
    contact_email: 'third.taken@example.test',
    link_duplicate: true,
    enrich: true,
  });
  assert.equal(deal.enriched, false);
  assert.equal(db.prepare('SELECT email FROM contacts WHERE id=?').pluck().get(found.id), '');
  assert.ok(
    db
      .prepare("SELECT 1 FROM entity_activity WHERE entity_type='contact' AND entity_id=? AND event LIKE ?")
      .get(found.id, `Привязан к сделке #${deal.id}%`),
  );
});

test('«Входящие»: компания с тем же сайтом берётся найденной, даже невидимая', async () => {
  const m = await manager();
  const company = await make(owner, '/companies', { name: 'Сайт Заявки', website: 'https://lead-site.example/' });
  const lead = db
    .prepare("INSERT INTO inbox_leads (pipeline_id,title,company_name,website,status) VALUES (?,?,?,?,'pending')")
    .run(stage.pipeline_id, 'Заявка с сайтом', 'Другое Название', 'lead-site.example').lastInsertRowid;
  const r = await call(m.cookie, 'POST', `/inbox/${lead}/accept`, { stage_id: stage.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(db.prepare('SELECT company_id FROM deals WHERE id=?').pluck().get(r.body.deal_id), company.id);
});

test('CSV: номера найденных — только видимых', async () => {
  const m = await manager();
  const p = phone();
  await make(owner, '/contacts', { name: 'Скрытый CSV', phone: p });
  const r = await call(m.cookie, 'POST', '/import/contacts.csv', { csv: `name,phone\nПробую CSV,${p}\n` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.matched, 1);
  assert.deepEqual(r.body.matched_ids, []);
});

test('поле ИНН переименовали: ключи пересобраны; «Длинна» — не ИНН', async () => {
  const field = await make(owner, '/custom-fields', {
    entity_type: 'company',
    name: 'ИНН поставщика',
    field_type: 'text',
  });
  const a = await make(owner, '/companies', { name: 'Поставщик А' });
  const b = await make(owner, '/companies', { name: 'Поставщик Б' });
  assert.equal(
    (await call(owner, 'PUT', `/custom-fields/${field.id}/values/${a.id}`, { value: '7702070139' })).status,
    200,
  );
  // перестало быть ИНН — тот же номер у другой компании можно
  assert.equal((await call(owner, 'PATCH', `/custom-fields/${field.id}`, { name: 'Код поставщика' })).status, 200);
  assert.equal(
    (await call(owner, 'PUT', `/custom-fields/${field.id}/values/${b.id}`, { value: '7702070139' })).status,
    200,
  );
  // снова ИНН — накопленные значения в ключах, новый третий — 409
  assert.equal((await call(owner, 'PATCH', `/custom-fields/${field.id}`, { name: 'ИНН поставщика' })).status, 200);
  const c = await make(owner, '/companies', { name: 'Поставщик В' });
  assert.equal(
    (await call(owner, 'PUT', `/custom-fields/${field.id}/values/${c.id}`, { value: '7702070139' })).status,
    409,
  );
  const length = await make(owner, '/custom-fields', { entity_type: 'company', name: 'Длинна', field_type: 'text' });
  assert.equal(
    (await call(owner, 'PUT', `/custom-fields/${length.id}/values/${c.id}`, { value: '7707083893' })).status,
    200,
  );
});

test('перепроверка: слияние через второе поле ИНН — 409; флаг не пускает чужой ИНН массовой правкой; ответственный скрыт', async () => {
  const m = await manager();
  const role = db.prepare('SELECT role_id FROM users WHERE id=?').pluck().get(m.id);
  db.prepare("UPDATE roles SET rights_json=json_insert(rights_json,'$[#]','contacts.delete') WHERE id=?").run(role);
  const cookie = await login(m.email);
  const first = db.prepare("SELECT id FROM custom_fields WHERE entity_type='company' AND name='ИНН'").get();
  const second = await make(owner, '/custom-fields', {
    entity_type: 'company',
    name: 'ИНН второй',
    field_type: 'text',
  });
  const alien = await make(owner, '/companies', { name: 'Чужая С ИНН' });
  assert.equal(
    (await call(owner, 'PUT', `/custom-fields/${second.id}/values/${alien.id}`, { value: '7728168971' })).status,
    200,
  );
  const a = await make(cookie, '/companies', { name: 'Слить Компанию А' });
  const b = await make(cookie, '/companies', { name: 'Слить Компанию Б' });
  const merge = await call(cookie, 'POST', '/merge', {
    kind: 'company',
    target_id: a.id,
    source_ids: [b.id],
    values: { name: 'Слить Компанию А', phone: '', email: '', website: '', owner_id: m.id },
    custom: { [first.id]: '', [second.id]: '7728168971' },
  });
  assert.equal(merge.status, 409, JSON.stringify(merge.body));
  // флаг «Всё равно создать» не освобождает от проверки нового ИНН
  const flagged = await make(owner, '/companies', { name: 'Чужая С ИНН', force_duplicate: true });
  db.prepare('UPDATE companies SET duplicate_ok=1 WHERE id=?').run(flagged.id);
  const bulk = await call(owner, 'POST', '/entities/bulk-field', {
    kind: 'company',
    ids: [flagged.id],
    field_id: second.id,
    value: '7728168971',
  });
  assert.equal(bulk.status, 409, JSON.stringify(bulk.body));
  // роль без телефонов: ни номера, ни ответственного
  const blind = await newRole({
    rights: MANAGER.filter(right => right !== 'see.contact_details'),
    contact_access: 'own',
    company_access: 'own',
  });
  const user = await newUser(blind.id);
  const blindCookie = await login(user.email);
  const p = phone();
  await make(blindCookie, '/contacts', { name: 'Свой Номер', phone: p });
  const again = await call(blindCookie, 'POST', '/contacts', { name: 'Ещё раз', phone: p });
  assert.equal(again.status, 409);
  assert.equal(again.body.duplicate.owner_name, null);
});
