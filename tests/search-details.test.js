// Поиск без контактных данных (права): телефоны, почты и ники мессенджеров лежат в отдельных
// строках указателя (contact_details, company_details) и ищутся только с правом see.contact_details; текст примечаний —
// только с see.notes. Администратор находит то же, что до разделения указателя (правило 6 CLAUDE.md форка): выдача
// /api/search на большой базе сравнивается с выдачей по строкам прежнего вида (копия построения версии 6).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'today-search-details-'));
const path = join(dir, 'crm.db');
execFileSync(
  process.execPath,
  ['scripts/seed-scale.mjs', path, '--deals', '1500', '--pipelines', '3', '--users', '12'],
  {
    env: { ...process.env, NODE_ENV: 'test' },
    stdio: 'pipe',
  },
);
process.env.DATABASE_PATH = path;
process.env.UPLOAD_DIR = join(dir, 'uploads');
process.env.NODE_ENV = 'test';
const { app } = await import('../server/index.js');
const core = await import('../server/core.js');
const { indexText } = await import('../server/search-index.js');
const { db } = core;

const NAME = 'Канарейкин Пётр',
  EMAIL = 'kanareyka@example.test',
  PHONE = '+7 999 000-77-33',
  NICK = '@kanareyka_tg',
  NOTE = 'Пароль от склада у охраны';
// у фамилии «Канарейкин» в указателе латинская основа kanareikin: «kanar» и «kanareyka» находят
// его по имени у любой роли. Поэтому «почта не находит» проверяет второй контакт — с почтой на то же слово и именем,
// не похожим на него, а у «Канарейкина» — что ответ не зависит от почты и ника (withOtherDetails)
const OTHER = { name: 'Синицына Ольга', email: 'kanareyka.office@example.test', nick: '@kanareyka_office' };
// права менеджера со всем на данные и «Базой»; роли ниже убирают из них see.contact_details или see.notes
const RIGHTS = [
  'deals.create',
  'deals.edit',
  'contacts.create',
  'contacts.edit',
  'tasks.create',
  'tasks.edit',
  'notes.create',
  'see.contact_details',
  'see.files',
  'see.notes',
  'section.base',
];

let server, base, admin, F;
const call = async (cookie, method, url, body) => {
  const response = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  assert.ok(response.status < 300, `${method} ${url}: ${response.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
};
const login = async email => {
  const r = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: email.endsWith('@load.test') ? 'load-test-only' : 'person-password' }),
  });
  assert.equal(r.status, 200, `вход ${email}`);
  return r.headers.get('set-cookie').split(';')[0];
};
let personNo = 0;
const person = async rights => {
  const role = await call(admin, 'POST', '/roles', {
    name: `Поиск ${++personNo}`,
    kind: 'staff',
    deal_scope: 'all',
    pipeline_scope: 'all',
    rights,
  });
  const email = `search${personNo}@example.test`;
  await call(admin, 'POST', '/users', {
    name: `Ищущий ${personNo}`,
    email,
    password: 'person-password',
    role_id: role.id,
  });
  return login(email);
};

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api`;
  admin = await login('load01@load.test');
  const stage = db.prepare("SELECT id,pipeline_id FROM stages WHERE kind='active' ORDER BY id LIMIT 1").get();
  const field = await call(admin, 'POST', '/custom-fields', {
    entity_type: 'contact',
    field_type: 'text',
    name: 'Telegram',
  });
  const contact = await call(admin, 'POST', '/contacts', { name: NAME, phone: PHONE, email: EMAIL, notes: NOTE });
  await call(admin, 'PUT', `/custom-fields/${field.id}/values/${contact.id}`, { value: NICK });
  const other = await call(admin, 'POST', '/contacts', { name: OTHER.name, email: OTHER.email });
  await call(admin, 'PUT', `/custom-fields/${field.id}/values/${other.id}`, { value: OTHER.nick });
  const otherDeal = await call(admin, 'POST', '/deals', {
    name: 'Аренда склада',
    stage_id: stage.id,
    contact_id: other.id,
  });
  const deal = await call(admin, 'POST', '/deals', {
    name: 'Поставка кормов',
    stage_id: stage.id,
    contact_id: contact.id,
  });
  const task = await call(admin, 'POST', '/tasks', {
    title: 'Позвонить насчёт кормов',
    deal_id: deal.id,
    due_at: new Date().toISOString(),
  });
  F = {
    pipelineId: stage.pipeline_id,
    field,
    contact,
    other,
    otherDeal,
    deal,
    task,
    noDetails: await person(RIGHTS.filter(code => code !== 'see.contact_details')),
    withDetails: await person(RIGHTS),
    noNotes: await person(RIGHTS.filter(code => code !== 'see.notes')),
  };
});
after(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

// что нашёл каждый поиск: номера сделок, контактов, задач
const found = async (cookie, q) => {
  const e = encodeURIComponent(q);
  const search = await call(cookie, 'GET', `/search?q=${e}&limit=50`);
  return {
    search: {
      deals: search.deals.map(d => d.id),
      contacts: search.contacts.map(c => c.id),
      companies: search.companies.map(c => c.id),
      fuzzy: !!search.fuzzy,
    },
    deals: (await call(cookie, 'GET', `/deals?pipeline_id=${F.pipelineId}&q=${e}`)).map(d => d.id),
    contacts: (await call(cookie, 'GET', `/contacts?q=${e}`)).map(c => c.id),
    tasks: (await call(cookie, 'GET', `/tasks?q=${e}`)).map(t => t.id),
  };
};
const hasContact = (r, contact = F.contact) =>
  r.search.contacts.includes(contact.id) || r.contacts.includes(contact.id);
const hasDeal = (r, deal = F.deal) => r.search.deals.includes(deal.id) || r.deals.includes(deal.id);
// тот же поиск, когда почты и ники обоих контактов — другие слова: ответ роли без see.contact_details не должен
// от них зависеть
const withOtherDetails = async fn => {
  const set = (id, email, nick) => {
    db.prepare('UPDATE contacts SET email=? WHERE id=?').run(email, id);
    db.prepare('UPDATE custom_field_values SET value=? WHERE field_id=? AND entity_id=?').run(nick, F.field.id, id);
  };
  set(F.contact.id, 'zz.qq@example.test', '@zzqq_tg');
  set(F.other.id, 'zz.ww@example.test', '@zzww_tg');
  try {
    return await fn();
  } finally {
    set(F.contact.id, EMAIL, NICK);
    set(F.other.id, OTHER.email, OTHER.nick);
  }
};

test('строка данных: телефоны, почта и мессенджеры — в contact_details, в основной строке записи их нет', async () => {
  await call(admin, 'GET', '/search?q=x1'); // поиск сначала пересчитывает отмеченные записи
  const text = type =>
    db.prepare('SELECT text FROM search_index WHERE entity_type=? AND entity_id=?').pluck().get(type, F.contact.id);
  const main = text('contact'),
    details = text('contact_details');
  assert.ok(main.includes('канарейкин'), main);
  for (const hidden of ['kanareyka', '9990007733', '000-77-33'])
    assert.ok(!main.includes(hidden), `${hidden}: ${main}`);
  // знаки в строке индекса — пробелы (версия 8): «kanareyka@example.test» лежит словами и слитно
  for (const shown of ['kanareyka example test', 'kanareykaexampletest', '9990007733', 'kanareyka tg'])
    assert.ok(details.includes(shown), `${shown}: ${details}`);
  // строка данных — вся запись, как строка записи до версии 7
  assert.ok(details.includes('канарейкин петр'), details);
});

test('роль без контактных данных: начало почты и ник мессенджера не находят ничего', async () => {
  const queries = ['kanareyka', 'kanareyka_tg', 'kanar', 'kanareyka.office', 'kanareyka_office'];
  const got = [];
  for (const q of queries) {
    const r = await found(F.noDetails, q);
    got.push(r);
    // контакт, у которого это слово только в почте и нике, не находится нигде
    assert.ok(!hasContact(r, F.other) && !hasDeal(r, F.otherDeal), `${q}: ${JSON.stringify(r)}`);
    assert.ok(!r.tasks.includes(F.task.id), `${q}: задача`);
  }
  // ответ не зависит от скрытых значений: с другими почтами и никами — тот же
  const was = await withOtherDetails(async () => {
    const out = [];
    for (const q of queries) out.push(await found(F.noDetails, q));
    return out;
  });
  assert.deepEqual(got, was);
  // контроль: по фамилии контакт и сделка находятся
  const control = await found(F.noDetails, 'Канарейкин');
  assert.ok(control.search.contacts.includes(F.contact.id), JSON.stringify(control));
  assert.ok(control.search.deals.includes(F.deal.id), JSON.stringify(control));
  assert.ok(control.contacts.includes(F.contact.id) && control.deals.includes(F.deal.id), JSON.stringify(control));
  assert.ok(control.tasks.includes(F.task.id), JSON.stringify(control));
});

test('с правом видеть контакты — находит, как раньше', async () => {
  for (const q of ['kanareyka', 'kanar', '000-77-33', 'kanareyka_tg']) {
    const r = await found(F.withDetails, q);
    assert.ok(r.search.contacts.includes(F.contact.id), `${q}: ${JSON.stringify(r.search)}`);
    assert.ok(r.search.deals.includes(F.deal.id), `${q}: ${JSON.stringify(r.search)}`);
    assert.ok(r.contacts.includes(F.contact.id) && r.deals.includes(F.deal.id), `${q}: ${JSON.stringify(r)}`);
    assert.ok(!r.search.fuzzy, `${q}: точная находка`);
  }
  for (const q of ['kanareyka', 'kanareyka.office', 'kanareyka_office']) {
    const r = await found(F.withDetails, q);
    assert.ok(hasContact(r, F.other) && hasDeal(r, F.otherDeal), `${q}: ${JSON.stringify(r)}`);
  }
  // слова из имени и почты в одном запросе — запись находится, хотя слова лежат в двух строках указателя
  for (const q of ['Пётр kanareyka', 'Ольга kanareyka.office', 'Синицына kanareyka_office']) {
    const both = await found(F.withDetails, q);
    const [contact, deal] = q.startsWith('Пётр') ? [F.contact, F.deal] : [F.other, F.otherDeal];
    assert.ok(both.search.contacts.includes(contact.id) && both.contacts.includes(contact.id), JSON.stringify(both));
    assert.ok(both.deals.includes(deal.id) && !both.search.fuzzy, `${q}: точная находка ${JSON.stringify(both)}`);
  }
});

test('опечатка не выдаёт скрытое слово', async () => {
  // «kanareika» — опечатка в почте и одновременно латинская основа фамилии «Канарейкин»: находится только он, по имени
  const typo = await found(F.noDetails, 'kanareika');
  assert.ok(!hasContact(typo, F.other) && !hasDeal(typo, F.otherDeal), JSON.stringify(typo));
  // опечатка в почте второго контакта, на имена не похожая: как у выдуманного слова — ничего и тот же признак fuzzy
  const typoOther = await found(F.noDetails, 'kanareykaoffise');
  const invented = await found(F.noDetails, 'zzqqxx');
  assert.ok(!hasContact(typoOther, F.other) && !hasDeal(typoOther, F.otherDeal), JSON.stringify(typoOther));
  assert.deepEqual(typoOther, invented, 'ответ на опечатку в скрытом слове — как на выдуманное слово');
  // признак похожих слов и выдача не зависят от скрытых значений
  const was = await withOtherDetails(async () => [
    await found(F.noDetails, 'kanareika'),
    await found(F.noDetails, 'kanareykaoffise'),
  ]);
  assert.deepEqual([typo, typoOther], was);
  // с правом — опечатка в почте исправляется, как раньше
  const shown = await found(F.withDetails, 'kanareika');
  assert.ok(shown.search.contacts.includes(F.contact.id) && shown.search.fuzzy, JSON.stringify(shown.search));
});

test('без see.notes текст примечания контакта не находит', async () => {
  const hidden = await found(F.noNotes, 'склада');
  assert.ok(!hasDeal(hidden) && !hasContact(hidden), JSON.stringify(hidden));
  const shown = await found(F.withDetails, 'склада');
  assert.ok(shown.deals.includes(F.deal.id), JSON.stringify(shown));
  // контроль: название сделки «Аренда склада» находится и без see.notes
  assert.ok(hidden.deals.includes(F.otherDeal.id), JSON.stringify(hidden));
});

// указатель прежнего вида (прежнего вида): одна строка на контакт и компанию, с телефонами, почтой и всеми своими полями
const OLD_FIELDS = {
  contact: ['name', 'phone', 'work_phone', 'email', 'position', 'tags'],
  company: ['name', 'phone', 'email', 'website', 'address', 'tags'],
};
const oldIndexRows = type =>
  db
    .prepare(
      `SELECT id,${OLD_FIELDS[type].join(',')} FROM ${type === 'contact' ? 'contacts' : 'companies'} WHERE deleted_at IS NULL`,
    )
    .all()
    .map(({ id, ...fields }) => {
      const custom = db
        .prepare(
          "SELECT v.value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id WHERE f.entity_type=? AND v.entity_id=? AND v.value<>''",
        )
        .pluck()
        .all(type, id);
      return [type, id, indexText([...Object.values(fields), ...custom], { keyValues: [fields.name] })];
    });

test('ответ администратора тот же', async () => {
  // 20 запросов: из tests/search-speed.speed.js и два, где слова лежат в разных строках указателя
  const company = db.prepare('SELECT name FROM companies WHERE id=7').pluck().get();
  const companyWord = company.match(/«([^-]+)-/)[1];
  const [surname, name] = db.prepare('SELECT name FROM contacts WHERE id=11').pluck().get().split(' ');
  const phone = db.prepare("SELECT phone FROM contacts WHERE phone<>'' LIMIT 1").pluck().get();
  const email = db.prepare("SELECT email FROM contacts WHERE email<>'' LIMIT 1").pluck().get();
  const own = db.prepare('SELECT phone,email FROM contacts WHERE id=11').get();
  const swap = {
    к: 'r',
    е: 't',
    д: 'l',
    р: 'h',
    о: 'j',
    а: 'f',
    н: 'y',
    м: 'v',
    и: 'b',
    л: 'k',
    в: 'd',
    с: 'c',
    т: 'n',
  };
  const queries = [
    companyWord,
    companyWord.slice(0, -1) + 'ы',
    [...companyWord.toLowerCase()].map(c => swap[c] ?? c).join(''),
    surname,
    `${name} ${surname}`,
    surname.slice(0, 2),
    phone.slice(0, 6),
    phone.replace(/\D/g, '').slice(-4),
    'Сделка 12',
    '1234',
    'zzzz',
    phone,
    `+7 (${phone.replace(/\D/g, '').slice(1, 4)}) ${phone.replace(/\D/g, '').slice(4, 7)}`,
    email.slice(0, 9),
    `${companyWord}-1`,
    `${name} ${surname.slice(0, 2)}`,
    'Сделка 1',
    'опт',
    `${surname} ${(own.phone || phone).replace(/\D/g, '').slice(-7)}`,
    `${name} ${(own.email || email).split('@')[0]}`,
  ];
  const answers = async () => {
    const out = [];
    for (const q of queries)
      for (const extra of ['&limit=50', '&limit=50&kind=contacts', '&limit=50&kind=companies'])
        out.push([q + extra, await call(admin, 'GET', `/search?q=${encodeURIComponent(q)}${extra}`)]);
    return out;
  };
  const now = await answers();
  // тот же поиск по указателю прежнего вида: строки контактов и компаний — с телефонами и почтой (копия построения
  // версии 6). Администратор ищет строку данных — в неё и в строку записи кладём строку прежнего вида
  db.transaction(() => {
    const put = db.prepare('INSERT OR REPLACE INTO search_index (entity_type,entity_id,text) VALUES (?,?,?)');
    for (const type of ['contact', 'company'])
      for (const [, id, text] of oldIndexRows(type)) {
        put.run(type, id, text);
        put.run(`${type}_details`, id, text);
      }
    // отметка одной сделки: пересчёт индекса обновит словарь опечаток (строка сделки та же, что прежде)
    db.prepare("INSERT INTO search_dirty (entity_type,entity_id) VALUES ('deal',?)").run(F.deal.id);
  })();
  try {
    const was = await answers();
    let compared = 0;
    for (const [i, [url, got]] of now.entries()) {
      assert.deepEqual(got, was[i][1], url);
      compared += got.totals.deals + got.totals.contacts + got.totals.companies;
    }
    assert.ok(compared > 1000, `запросы что-то находят: ${compared}`);
  } finally {
    // указатель — снова нового вида
    db.prepare("INSERT OR IGNORE INTO search_dirty (entity_type,entity_id) SELECT 'contact',id FROM contacts").run();
    db.prepare("INSERT OR IGNORE INTO search_dirty (entity_type,entity_id) SELECT 'company',id FROM companies").run();
    core.searchIndex.refresh();
  }
});

test('поле переименовали в мессенджер — его значения ищутся только с правом видеть контакты', async () => {
  const field = await call(admin, 'POST', '/custom-fields', {
    entity_type: 'contact',
    field_type: 'text',
    name: 'Прозвище',
  });
  await call(admin, 'PUT', `/custom-fields/${field.id}/values/${F.other.id}`, { value: 'Кенарь' });
  const finds = async cookie => (await found(cookie, 'Кенарь')).contacts.includes(F.other.id);
  assert.equal(await finds(F.noDetails), true, 'обычное своё поле ищется у всех');
  await call(admin, 'PATCH', `/custom-fields/${field.id}`, { name: 'WhatsApp' });
  assert.equal(await finds(F.noDetails), false, 'поле-мессенджер без права не ищется');
  assert.equal(await finds(F.withDetails), true, 'с правом — ищется');
  await call(admin, 'PATCH', `/custom-fields/${field.id}`, { name: 'Прозвище' });
  assert.equal(await finds(F.noDetails), true, 'снова обычное поле');
});

// контакт и компания без имени называются почтой или телефоном (быстрая сделка, принятие заявки); роль без права видит
// такое имя как «скрыто» (present.js) — и по нему не находит
test('имя-почта: роль без контактных данных не находит запись по части имени', async () => {
  const stage = db
    .prepare('SELECT id FROM stages WHERE pipeline_id=? AND kind=? ORDER BY id LIMIT 1')
    .get(F.pipelineId, 'active');
  const company = await call(admin, 'POST', '/companies', {
    name: 'gorlitsahidden@example.test',
    email: 'gorlitsahidden@example.test',
  });
  const contact = await call(admin, 'POST', '/contacts', {
    name: 'zhuravlsecret@example.test',
    email: 'zhuravlsecret@example.test',
  });
  const worker = await call(admin, 'POST', '/contacts', { name: 'Дроздов Иван', company_id: company.id });
  const deal = await call(admin, 'POST', '/deals', {
    name: 'Поставка воды',
    stage_id: stage.id,
    contact_id: contact.id,
  });
  const task = await call(admin, 'POST', '/tasks', {
    title: 'Отгрузить воду',
    deal_id: deal.id,
    due_at: new Date().toISOString(),
  });
  const companies = async (cookie, q) =>
    (await call(cookie, 'GET', `/companies?q=${encodeURIComponent(q)}`)).map(c => c.id);
  for (const q of ['zhuravlsecret', 'zhuravl']) {
    const r = await found(F.noDetails, q);
    assert.ok(!hasContact(r, contact) && !hasDeal(r, deal), `${q}: ${JSON.stringify(r)}`);
    assert.ok(!r.tasks.includes(task.id), `${q}: задача ${JSON.stringify(r.tasks)}`);
  }
  for (const q of ['gorlitsahidden', 'gorlits']) {
    const r = await found(F.noDetails, q);
    assert.ok(!r.search.companies.includes(company.id), `${q}: ${JSON.stringify(r.search)}`);
    assert.ok(!(await companies(F.noDetails, q)).includes(company.id), `${q}: /api/companies`);
    // контакт ищется и по названию своей компании — по названию, как его видит роль
    assert.ok(!r.contacts.includes(worker.id), `${q}: контакт компании ${JSON.stringify(r.contacts)}`);
  }
  // с правом — находит, как раньше
  const shown = await found(F.withDetails, 'zhuravlsecret');
  assert.ok(hasContact(shown, contact) && hasDeal(shown, deal) && shown.tasks.includes(task.id), JSON.stringify(shown));
  const shownCompany = await found(F.withDetails, 'gorlitsahidden');
  assert.ok(shownCompany.search.companies.includes(company.id), JSON.stringify(shownCompany.search));
  assert.ok((await companies(F.withDetails, 'gorlitsahidden')).includes(company.id), '/api/companies с правом');
  assert.ok(shownCompany.contacts.includes(worker.id), 'контакт по названию компании с правом');
  // роль без права видит имя «скрыто» — по нему запись и находится
  const masked = await found(F.noDetails, 'скрыто');
  assert.ok(masked.search.contacts.includes(contact.id), JSON.stringify(masked.search));
});
