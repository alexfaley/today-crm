// Сторож-«канарейка»: чужие данные не утекают ни в один ответ на чтение.
// У менеджера Б — сделка, её контакт и компания, помеченные уникальными метками везде: название, телефон, почта,
// примечание, задача, пункт чек-листа, файл, тег, своё поле, коммуникация, история правок, корзина, объединение,
// заявка «Входящих». Обход sweepFor проходит все GET-маршруты из declaredRoutes(app) и набор запросов с поиском,
// выгрузками и отчётами (в том числе «Мой день» /api/reports/day с разбивкой) и ищет в телах ответов заданные метки.
// Проходы:
//   1. Менеджер А «только свои» со всеми правами на данные (без «Базы»): ни одной метки, прямые номера Б — 404.
//      Контроль: тот же обход под владельцем находит метки — значит, обход заметил бы утечку.
//   2. Руководитель отдела Л (видимость «отдел», без «Базы»): видит сделку коллеги К по отделу, ничего из отдела Б.
//   3. Назначенные воронки (видимость «все», воронки «назначенные», назначена P1): видна сделка Б в P1, канареечная
//      воронка и всё в ней — нигде.
//   4. Скрытые поля (сторож 7): видимость «все», «База», без see.contact_details — метка видна, телефона и почты нет;
//      поиск по началу почты («kanareyka») не выдаёт почту ни в одном ответе.
//   5. Гость: заведён настоящей ссылкой приглашения, гостевая роль со всеми see.* и четырьмя
//      отчётами, назначена P1. Видна сделка коллеги в P1 (метка ГОСТЬ-ДА-3e8 на доске и в отчёте); ни метки Б, ни почт
// сотрудников, ни имени канареечной воронки P2, ни отдела — ни в одном ответе; прямые номера Б — 404.
//   6. Гость без see.contact_details (сторож 7 для гостя): телефона и почты контакта сделки P1 нет нигде, в том числе
//      в поиске по началу почты; имя контакта видно и находится поиском.
//   7. Ключ MCP менеджера А: тот же обход с заголовком Bearer, плюс все GET /api/v4 и /api/v1 — ни
//      метки Б, ни номера записи Б, прямые номера Б — 404; контроль — своя сделка А находится по ключу.
//   8. Ключ API роли без see.contact_details (сторож 7 через API): телефонов и почт нет нигде, включая /api/v4/contacts.
// 9. MCP по адресу: ключ MCP менеджера А — каждый инструмент из TOOLS (таблица MCP_ARGS,
//      сторож «каждое имя TOOLS в таблице») с номерами записей Б, метками в поиске и all_pages: ни метки, ни номера Б,
//      ответ на номер Б — как на несуществующий; запись на записях Б — отказ, база не меняется; контроль — ключ MCP
//      владельца находит метки, свои записи А инструменты записи меняют.
//  10. MCP по адресу, роль с назначенными воронками: то же с чужой воронкой и её этапом в аргументах.
// История правок: контакт А, переставленный с компании Б на свою, и сделки А, отвязанные от контакта и компании Б, —
// в их истории имя записи Б не пишется (решение контроллера 17: запись, которой автор после правки не видит, —
// «скрытая запись»).
// Номера записей Б (компаний, контактов, сделок) — из своих диапазонов ID_BASE: обход ищет их в полях id, *_id и *_ids
// каждого ответа JSON (проходы 1 и 7), без ложных совпадений с мелкими номерами этапов, счётчиками и номерами других
// таблиц.
// Утечку чинят в маршруте через политику (server/access/policy.js) или present.js, а не в этом тесте.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'today-crm-canary-'));
process.env.DATABASE_PATH = join(dir, 'crm.db');
process.env.UPLOAD_DIR = join(dir, 'uploads');
process.env.NODE_ENV = 'test';
// приглашения гостей: гостя проходов 5–6 заводит настоящая ссылка
process.env.TODAY_CRM_GUESTS = '1';
const { app, db } = await import('../server/index.js');
const { declaredRoutes } = await import('../server/access/route-access.js');
const { leadScopeSql } = await import('../server/access/policy.js');
const { TOOLS, SERVER_ONLY } = await import('../server/mcp/tools.js');
// инструменты, которые обходит эта канарейка (загрузка и копирование — SERVER_ONLY — проверяются отдельно; звонки
// и переписка list_communications, тоже SERVER_ONLY, — здесь: это чтение чужих записей по номеру и за период)
const SWEPT_SERVER_ONLY = ['list_communications'];
const CANARY_TOOLS = TOOLS.filter(t => !SERVER_ONLY.includes(t.name) || SWEPT_SERVER_ONLY.includes(t.name));
const { bindToolRights } = await import('../server/routes/mcp.js');
const { countRows, mcpRequest, mcpTool } = await import('./access-helpers.mjs');
const { legacyDuplicates } = await import('./dup-legacy.mjs');

const MARK = 'КАНАРЕЙКА-7f3';
const PHONE = '+7 999 000-77-33';
const EMAIL = 'kanareyka@example.test';
// контактные данные Б: телефон в записи и в виде одних цифр (так он лежит в поиске), почта
const NICK = 'kanareyka_tg';
const DETAILS = ['000-77-33', '9990007733', 'kanareyka@', NICK];
// ждущая заявка в канареечной воронке (видна всем, кому видна воронка): своя метка и свой телефон
const PENDING_MARK = 'ЖДЁТ-3e8';
const PENDING_PHONE = '+7 999 000-55-44';
// метки контрольных записей проходов «отдел» и «воронки»
const TEAM_MARK = 'СВОЙ-ОТДЕЛ-5a1';
const PIPE_MARK = 'ВОРОНКА-ДА-2c4';
// проходы гостя: сделка коллеги в P1 (контроль), её контакт с телефоном и почтой; почта коллеги, его отдел и новое
// имя канареечной воронки P2 — то, чего гость видеть не должен
const GUEST_MARK = 'ГОСТЬ-ДА-3e8';
const GUEST_PHONE = '+7 999 000-55-11';
const GUEST_EMAIL = 'gostevoy@example.test';
const GUEST_CONTACT = 'Ольга Приглашённая';
const COLLEAGUE_EMAIL = 'kollega@example.test';
const P2_NAME = 'Тайная воронка P2';
const SECRET_TEAM = 'Секретный отдел';
// проход ключа: своя сделка менеджера А (контроль — ключ её находит)
const OWN_KEY_MARK = 'СВОЯ-КЛЮЧ-6b2';
// номера записей Б начинаются с этих значений: компании, контакты и сделки — в непересекающихся диапазонах
const ID_BASE = { companies: 7_000_000, contacts: 7_100_000, deals: 7_200_000 };

// права менеджера: всё на данные, без раздела «База»
const MANAGER_RIGHTS = [
  'deals.create',
  'deals.edit',
  'deals.delete',
  'deals.export',
  'deals.import',
  'contacts.create',
  'contacts.edit',
  'contacts.delete',
  'contacts.export',
  'contacts.import',
  'tasks.create',
  'tasks.edit',
  'tasks.delete',
  'notes.create',
  'files.upload',
  'see.contact_details',
  'see.files',
  'see.notes',
  'section.inbox',
  'section.files',
  'reports.day',
  'reports.ceo',
  'reports.rop',
  'reports.compare',
  'reports.control',
  'reports.journal',
];

// тело ответа как текст (файлы — в двух прочтениях, чтобы метка нашлась при любой кодировке) и как JSON, если это он
async function bodyText(response) {
  const bytes = Buffer.from(await response.arrayBuffer());
  const utf8 = bytes.toString('utf8');
  let json;
  if (/json/.test(response.headers.get('content-type') || ''))
    try {
      json = JSON.parse(utf8);
    } catch {
      json = undefined;
    }
  return { text: utf8 + '\n' + bytes.toString('latin1'), json };
}
// без учёта регистра: теги и цвета тегов хранятся строчными
const foundIn = (text, needles) => {
  const lower = text.toLocaleLowerCase('ru-RU');
  return needles.filter(needle => lower.includes(needle.toLocaleLowerCase('ru-RU')));
};

let server, base, F;
// кто спрашивает: строка — кука сессии; { cookie } — тоже; { bearer } — личный ключ (заголовок Authorization)
const authOf = who => {
  if (!who) return {};
  if (typeof who === 'string') return { Cookie: who };
  if (who.bearer) return { Authorization: `Bearer ${who.bearer}` };
  return who.cookie ? { Cookie: who.cookie } : {};
};
const api = async (who, method, path, body, headers = {}) => {
  const raw = Buffer.isBuffer(body);
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(raw ? { 'Content-Type': 'application/octet-stream' } : { 'Content-Type': 'application/json' }),
      ...authOf(who),
      ...headers,
    },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
};
// запись фикстуры обязана пройти: иначе тест молча проверял бы пустоту
const ok = async (cookie, method, path, body, headers) => {
  const r = await api(cookie, method, path, body, headers);
  assert.ok(r.status >= 200 && r.status < 300, `${method} ${path}: ${r.status} ${r.text.slice(0, 200)}`);
  return r.json;
};
const login = async (email, password) =>
  (
    await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
  ).headers
    .get('set-cookie')
    .split(';')[0];

// сотрудник с ролью (через API ролей и сотрудников) и его вход
let personNo = 0;
async function person(role, extra = {}) {
  const roleId = (await ok(F.owner, 'POST', '/api/roles', { kind: 'staff', ...role })).id;
  const email = `p${++personNo}@example.test`;
  const user = await ok(F.owner, 'POST', '/api/users', {
    name: `Проверяющий ${personNo}`,
    email,
    password: 'person-password',
    role_id: roleId,
    ...extra,
  });
  return { user, cookie: await login(email, 'person-password') };
}

// данные: всё, что заводят проходы, — заранее, проходы друг от друга не зависят
async function buildFixture() {
  // --- люди и роли ---
  const setup = await fetch(base + '/api/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Админ', email: 'admin@example.test', password: 'passphrase-for-tests' }),
  });
  const owner = setup.headers.get('set-cookie').split(';')[0];
  // роль — через API ролей
  const roleId = (
    await ok(owner, 'POST', '/api/roles', {
      name: 'Менеджер «свои»',
      kind: 'staff',
      // ключ MCP менеджера А — проход 7
      rights: [...MANAGER_RIGHTS, 'api.mcp'],
      deal_scope: 'own',
      pipeline_scope: 'all',
    })
  ).id;
  const userA = await ok(owner, 'POST', '/api/users', {
    name: 'Менеджер А',
    email: 'a@example.test',
    password: 'manager-a-password',
    role_id: roleId,
  });
  const userB = await ok(owner, 'POST', '/api/users', {
    name: 'Менеджер Б',
    email: 'b@example.test',
    password: 'manager-b-password',
    role_id: roleId,
  });
  const a = await login('a@example.test', 'manager-a-password');
  const b = await login('b@example.test', 'manager-b-password');

  const stage = db
    .prepare("SELECT id,pipeline_id FROM stages WHERE kind='active' ORDER BY sort_order,id LIMIT 1")
    .get();
  const pipelineId = stage.pipeline_id;

  // свои поля сделки и контакта (заводит владелец: это настройка)
  const dealField = await ok(owner, 'POST', '/api/custom-fields', {
    entity_type: 'deal',
    field_type: 'text',
    name: 'Канал',
  });
  const contactField = await ok(owner, 'POST', '/api/custom-fields', {
    entity_type: 'contact',
    field_type: 'text',
    name: 'Прозвище',
  });

  // --- обычные записи менеджера А: списки у него не пустые ---
  const ownCompany = await ok(a, 'POST', '/api/companies', { name: 'ООО Ромашка А' });
  const ownContact = await ok(a, 'POST', '/api/contacts', {
    name: 'Пётр Своев',
    phone: '+7 900 111-22-33',
    company_id: ownCompany.id,
  });
  const ownDeal = await ok(a, 'POST', '/api/deals', {
    name: 'Сделка А',
    stage_id: stage.id,
    contact_id: ownContact.id,
    company_id: ownCompany.id,
    tags: 'свой-тег',
  });
  await ok(a, 'POST', '/api/tasks', {
    title: 'Позвонить своему',
    deal_id: ownDeal.id,
    due_at: new Date().toISOString(),
  });
  await ok(a, 'POST', `/api/deals/${ownDeal.id}/notes`, { body: 'Своё примечание' });
  await ok(a, 'POST', `/api/attachments/deal/${ownDeal.id}`, Buffer.from('свой файл'), {
    'x-file-name': encodeURIComponent('свой.txt'),
    'x-file-type': 'text/plain',
  });

  // --- канарейка: всё у менеджера Б ---
  // заглушка с номером ID_BASE держит счётчик таблицы (номера без AUTOINCREMENT — наибольший + 1), пока Б не заведёт
  // первую запись: дальше его номера идут из своего диапазона
  db.prepare('INSERT INTO companies (id,name) VALUES (?,?)').run(ID_BASE.companies, 'заглушка');
  db.prepare('INSERT INTO contacts (id,name) VALUES (?,?)').run(ID_BASE.contacts, 'заглушка');
  db.prepare('INSERT INTO deals (id,name,stage_id) VALUES (?,?,?)').run(ID_BASE.deals, 'заглушка', stage.id);
  const company = await ok(b, 'POST', '/api/companies', {
    name: `ООО ${MARK}`,
    phone: PHONE,
    email: EMAIL,
    tags: MARK,
    notes: `Компания ${MARK}`,
  });
  const contact = await ok(b, 'POST', '/api/contacts', {
    name: `Иван ${MARK}`,
    phone: PHONE,
    email: EMAIL,
    company_id: company.id,
    tags: MARK,
    notes: `Контакт ${MARK}`,
  });
  const deal = await ok(b, 'POST', '/api/deals', {
    name: `Сделка ${MARK}`,
    stage_id: stage.id,
    contact_id: contact.id,
    company_id: company.id,
    tags: MARK,
    source: `Источник ${MARK}`,
    description: `Описание ${MARK}`,
    price: 77733,
  });
  // заглушки больше не нужны: следующие записи считают от записей Б. Следы заглушки-сделки (история этапов, событие
  // вебхука) — тоже прочь
  db.prepare('DELETE FROM companies WHERE id=?').run(ID_BASE.companies);
  db.prepare('DELETE FROM contacts WHERE id=?').run(ID_BASE.contacts);
  db.prepare('DELETE FROM deal_stage_history WHERE deal_id=?').run(ID_BASE.deals);
  db.prepare("DELETE FROM webhook_events WHERE event_type='deal.created' AND json_extract(payload_json,'$.id')=?").run(
    ID_BASE.deals,
  );
  db.prepare('DELETE FROM deals WHERE id=?').run(ID_BASE.deals);
  assert.ok(
    company.id > ID_BASE.companies && contact.id > ID_BASE.contacts && deal.id > ID_BASE.deals,
    'записи Б — из своих диапазонов',
  );
  // правка сделки пишет историю с меткой
  await ok(b, 'PATCH', `/api/deals/${deal.id}`, { name: `Сделка ${MARK} (правка)` });
  await ok(b, 'PUT', `/api/custom-fields/${dealField.id}/values/${deal.id}`, { value: `Канал ${MARK}` });
  await ok(b, 'PUT', `/api/custom-fields/${contactField.id}/values/${contact.id}`, { value: `Прозвище ${MARK}` });
  const fileBytes = Buffer.from(`Файл ${MARK} ${EMAIL} ${PHONE}`, 'utf8');
  const dealFile = await ok(b, 'POST', `/api/attachments/deal/${deal.id}`, fileBytes, {
    'x-file-name': encodeURIComponent(`${MARK}.txt`),
    'x-file-type': 'text/plain',
  });
  const contactFile = await ok(b, 'POST', `/api/attachments/contact/${contact.id}`, fileBytes, {
    'x-file-name': encodeURIComponent(`${MARK}-контакт.txt`),
    'x-file-type': 'text/plain',
  });
  await ok(b, 'POST', `/api/deals/${deal.id}/notes`, { body: `Примечание ${MARK}`, attachment_ids: [dealFile.id] });
  const task = await ok(b, 'POST', '/api/tasks', {
    title: `Задача ${MARK}`,
    task_type: `Тип ${MARK}`,
    deal_id: deal.id,
    due_at: new Date().toISOString(),
    attachment_ids: [dealFile.id],
  });
  // выполненные задачи с одинаковым результатом: из них собираются подсказки результата
  for (let i = 0; i < 2; i++) {
    const done = await ok(b, 'POST', '/api/tasks', {
      title: `Готово ${MARK}`,
      deal_id: deal.id,
      due_at: new Date().toISOString(),
    });
    await ok(b, 'PATCH', `/api/tasks/${done.id}`, { completed: true, completion_result: `Итог ${MARK}` });
  }
  // цвет тега: таблица цветов общая на всю CRM
  await ok(b, 'PUT', '/api/tag-colors', { tag: MARK, color: '#123456' });
  // проигранная сделка Б со своей причиной отказа
  const lostStage = db.prepare("SELECT id FROM stages WHERE pipeline_id=? AND kind='lost' LIMIT 1").get(pipelineId);
  await ok(b, 'POST', '/api/deals', {
    name: `Проиграна ${MARK}`,
    stage_id: lostStage.id,
    contact_id: contact.id,
    loss_reason: `Отказ ${MARK}`,
  });
  await ok(b, 'POST', '/api/tasks', {
    title: `Задача контакта ${MARK}`,
    contact_id: contact.id,
    due_at: new Date().toISOString(),
  });
  await ok(b, 'POST', `/api/deals/${deal.id}/communications`, {
    kind: 'email',
    direction: 'incoming',
    subject: `Письмо ${MARK}`,
    body: `Текст ${MARK} от ${EMAIL}`,
  });
  await ok(b, 'POST', `/api/entity-notes/contact/${contact.id}`, { body: `Примечание контакта ${MARK}` });
  await ok(b, 'POST', `/api/entity-notes/company/${company.id}`, { body: `Примечание компании ${MARK}` });
  // корзина: удалённые сделка, задача и контакт Б
  const trashDeal = await ok(b, 'POST', '/api/deals', { name: `Корзина ${MARK}`, stage_id: stage.id, tags: MARK });
  await ok(b, 'DELETE', `/api/deals/${trashDeal.id}`, { reason: `Причина ${MARK}` });
  const trashTask = await ok(b, 'POST', '/api/tasks', {
    title: `Удалённая задача ${MARK}`,
    deal_id: deal.id,
    due_at: new Date().toISOString(),
  });
  await ok(b, 'DELETE', `/api/tasks/${trashTask.id}`);
  // метки везде одинаковые: следующие контакты — накопленные дубли первого (заведены до защиты от дублей)
  const trashContact = await legacyDuplicates(db, () =>
    ok(b, 'POST', '/api/contacts', {
      name: `Удалённый ${MARK}`,
      phone: PHONE,
      email: EMAIL,
    }),
  );
  await ok(b, 'DELETE', `/api/contacts/${trashContact.id}`);
  // объединение двух контактов Б: история объединений хранит названия
  const twin = await legacyDuplicates(db, () =>
    ok(b, 'POST', '/api/contacts', { name: `Иван ${MARK} дубль`, phone: PHONE, email: EMAIL }),
  );
  const twinTarget = await legacyDuplicates(db, () =>
    ok(b, 'POST', '/api/contacts', { name: `Иван ${MARK} главный`, phone: PHONE, email: EMAIL }),
  );
  await ok(b, 'POST', '/api/merge', {
    kind: 'contact',
    target_id: twinTarget.id,
    source_ids: [twin.id],
    values: { name: `Иван ${MARK} главный`, owner_id: userB.id, phone: PHONE, email: EMAIL },
  });
  // заявка «Входящих», разобранная Б в его сделку (разобранные видит только разобравший)
  const lead = db
    .prepare(
      "INSERT INTO inbox_leads (pipeline_id,title,contact_name,company_name,phone,email,message,status,deal_id,created_by,resolved_by,resolved_at) VALUES (?,?,?,?,?,?,?,'accepted',?,?,?,CURRENT_TIMESTAMP)",
    )
    .run(
      pipelineId,
      `Заявка ${MARK}`,
      `Иван ${MARK}`,
      `ООО ${MARK}`,
      PHONE,
      EMAIL,
      `Сообщение ${MARK}`,
      deal.id,
      userB.id,
      userB.id,
    ).lastInsertRowid;

  // сделка и задача Б на контакте и компании менеджера А (так бывает после смены ответственного): карточки
  // своих контакта и компании не должны показывать чужое. Через API Б так не свяжет — он не видит записи А
  const crossDeal = db
    .prepare('INSERT INTO deals (name,stage_id,contact_id,company_id,owner_id,tags) VALUES (?,?,?,?,?,?)')
    .run(`Чужая на своём ${MARK}`, stage.id, ownContact.id, ownCompany.id, userB.id, MARK).lastInsertRowid;
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(crossDeal, ownContact.id);
  // звонок Б в этой сделке со своим контактом А (звонки): переписка контакта А — только видимых сделок
  db.prepare(
    "INSERT INTO deal_communications (deal_id,contact_id,kind,direction,body,peer,source,status) VALUES (?,?,'call','incoming',?,?,'integration','answered')",
  ).run(crossDeal, ownContact.id, `Звонок ${MARK}`, PHONE);
  db.prepare('INSERT INTO tasks (title,contact_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)').run(
    `Чужая задача ${MARK}`,
    ownContact.id,
    userB.id,
    userB.id,
    new Date().toISOString(),
  );
  db.prepare('INSERT INTO tasks (title,company_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)').run(
    `Чужая задача компании ${MARK}`,
    ownCompany.id,
    userB.id,
    userB.id,
    new Date().toISOString(),
  );

  // задача А на сделке Б (её поставил Б): своя задача А видна ему в «Моём дне», но без сделки — ни номера,
  // ни названия (спецификация: «только свои» — назначенные мне задачи и задачи видимых сделок)
  db.prepare('INSERT INTO tasks (title,deal_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)').run(
    'Задача А на чужой сделке',
    deal.id,
    userA.id,
    userB.id,
    new Date().toISOString(),
  );
  // два одинаковых контакта А при компании Б (так бывает после смены ответственного компании): номера и названия
  // чужой компании нет ни в списке и карточке контакта, ни в карточках дублей — компания видна только через свои записи
  // и видимые сделки, не через контакт
  const onForeignCompany = [1, 2].map(() =>
    Number(
      db
        .prepare('INSERT INTO contacts (name,owner_id,company_id) VALUES (?,?,?)')
        .run('Контакт А при чужой компании', userA.id, company.id).lastInsertRowid,
    ),
  );
  // заявка «Входящих», разобранная А в сделку, которая потом ушла к Б: заявка А видна ему, номер чужой сделки — нет
  db.prepare(
    "INSERT INTO inbox_leads (pipeline_id,title,contact_name,status,deal_id,created_by,resolved_by,resolved_at) VALUES (?,?,?,'accepted',?,?,?,CURRENT_TIMESTAMP)",
  ).run(pipelineId, 'Заявка А, сделка ушла к Б', 'Клиент заявки А', deal.id, userA.id, userA.id);
  // правки А, после которых записи Б ему не видны (решение контроллера 17): в истории — «скрытая запись», не имя Б.
  // Контакт А с компании Б — на свою
  const repointedContact = Number(
    db
      .prepare('INSERT INTO contacts (name,owner_id,company_id) VALUES (?,?,?)')
      .run('Контакт А, ушёл от компании Б', userA.id, company.id).lastInsertRowid,
  );
  await ok(a, 'PATCH', `/api/contacts/${repointedContact}`, { company_id: ownCompany.id });
  // сделка А с контактом и компанией Б: контакт снят, компания — своя
  const repointedDeal = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,contact_id,company_id,owner_id) VALUES (?,?,?,?,?)')
      .run('Сделка А, ушла от записей Б', stage.id, contact.id, company.id, userA.id).lastInsertRowid,
  );
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(repointedDeal, contact.id);
  await ok(a, 'PATCH', `/api/deals/${repointedDeal}`, { contact_id: null, company_id: ownCompany.id });
  // сделка А, где контакт Б — второй: контакт удалён из сделки
  const unlinkedDeal = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,contact_id,owner_id) VALUES (?,?,?,?)')
      .run('Сделка А, контакт Б удалён', stage.id, ownContact.id, userA.id).lastInsertRowid,
  );
  for (const id of [ownContact.id, contact.id])
    db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(unlinkedDeal, id);
  await ok(a, 'DELETE', `/api/deals/${unlinkedDeal}/contacts/${contact.id}`);

  // задачи А на контакте и компании Б: в «Моём дне» А — без номера и названия чужих записей
  db.prepare('INSERT INTO tasks (title,contact_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)').run(
    'Задача А на чужом контакте',
    contact.id,
    userA.id,
    userB.id,
    new Date().toISOString(),
  );
  db.prepare('INSERT INTO tasks (title,company_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)').run(
    'Задача А на чужой компании',
    company.id,
    userA.id,
    userB.id,
    new Date().toISOString(),
  );
  // задача А на другой сделке Б, которую Б потом удалил в корзину: в «Моём дне» А — без номера сделки
  const goneDeal = await ok(b, 'POST', '/api/deals', { name: `Удалённая с задачей А ${MARK}`, stage_id: stage.id });
  db.prepare('INSERT INTO tasks (title,deal_id,owner_id,created_by,due_at) VALUES (?,?,?,?,?)').run(
    'Задача А на удалённой чужой сделке',
    goneDeal.id,
    userA.id,
    userB.id,
    new Date().toISOString(),
  );
  await ok(b, 'DELETE', `/api/deals/${goneDeal.id}`, { reason: 'Дубль' });
  // правка телефона контакта и компании Б пишет историю с телефоном и почтой (сторож 7: истории тоже не видно)
  await ok(b, 'PATCH', `/api/contacts/${contact.id}`, { work_phone: PHONE });
  await ok(b, 'PATCH', `/api/companies/${company.id}`, { email: `alt.${EMAIL}` });
  // пункт чек-листа задачи Б: метка и телефон (чек-листы — часть задач, и свободный текст)
  await ok(b, 'POST', `/api/tasks/${task.id}/checklist`, { text: `Пункт ${MARK} ${PHONE}` });

  // отделы (проход «отдел»): коллега К — в отделе 1 (туда же встанет руководитель Л), Б — в отделе 2
  const team = await ok(owner, 'POST', '/api/user-groups', { name: 'Отдел 1' });
  const otherTeam = await ok(owner, 'POST', '/api/user-groups', { name: 'Отдел 2' });
  await ok(owner, 'PATCH', `/api/users/${userB.id}`, { group_id: otherTeam.id });
  const userK = await ok(owner, 'POST', '/api/users', {
    name: 'Коллега К',
    email: 'k@example.test',
    password: 'colleague-k-password',
    role_id: roleId,
    group_id: team.id,
  });
  const k = await login('k@example.test', 'colleague-k-password');
  const teamSet = await markedSet(k, userK.id, stage.id, pipelineId, TEAM_MARK, '+7 900 555-11-22');

  // воронка P1 (проход «назначенные воронки») и записи Б в ней; канареечная воронка — прежняя pipelineId
  const p1 = await ok(owner, 'POST', '/api/pipelines', { name: 'Воронка P1' });
  const p1Stage = db
    .prepare("SELECT id FROM stages WHERE pipeline_id=? AND kind='active' ORDER BY sort_order,id LIMIT 1")
    .get(p1.id).id;
  const pipeSet = await markedSet(b, userB.id, p1Stage, p1.id, PIPE_MARK, '+7 900 666-44-55');

  // своё поле-мессенджер контакта Б (без see.contact_details его значение пусто, как телефон)
  const telegram = await ok(owner, 'POST', '/api/custom-fields', {
    entity_type: 'contact',
    field_type: 'text',
    name: 'Telegram',
  });
  await ok(b, 'PUT', `/api/custom-fields/${telegram.id}/values/${contact.id}`, { value: `@${NICK}` });

  // ждущая разбора заявка в канареечной воронке: её видят все, кому видна воронка (пройдёт «свои» и «отдел»),
  // но не роль с другими назначенными воронками; телефон в имени — для маскировки «Входящих» и «Моего дня»
  db.prepare(
    "INSERT INTO inbox_leads (pipeline_id,title,contact_name,phone,email,message,status) VALUES (?,?,?,?,?,?,'pending')",
  ).run(
    pipelineId,
    `Заявка ${PENDING_MARK}`,
    `Ждущий ${PENDING_PHONE}`,
    PENDING_PHONE,
    `zhdet@example.test`,
    `Сообщение ${PENDING_MARK}`,
  );

  return {
    owner,
    a,
    b,
    roleId,
    userA,
    userB,
    userK,
    stage,
    pipelineId,
    deal,
    contact,
    company,
    task,
    dealFile,
    contactFile,
    lead,
    ownContact,
    ownCompany,
    ownDeal,
    onForeignCompany,
    repointed: { contact: repointedContact, deal: repointedDeal, unlinked: unlinkedDeal },
    team,
    teamSet,
    p1: p1.id,
    pipeSet,
  };
}

// записи с меткой mark у сотрудника (cookie, userId) на этапе stageId воронки pipelineId: компания, контакт, сделка,
// задача, примечание, файл и разобранная им заявка «Входящих» — контроль видимости каждого вида записей
async function markedSet(cookie, userId, stageId, pipelineId, mark, phone) {
  const company = await ok(cookie, 'POST', '/api/companies', { name: `ООО ${mark}` });
  const contact = await ok(cookie, 'POST', '/api/contacts', {
    name: `Клиент ${mark}`,
    phone,
    company_id: company.id,
  });
  const deal = await ok(cookie, 'POST', '/api/deals', {
    name: `Сделка ${mark}`,
    stage_id: stageId,
    contact_id: contact.id,
    company_id: company.id,
  });
  await ok(cookie, 'POST', '/api/tasks', {
    title: `Задача ${mark}`,
    deal_id: deal.id,
    due_at: new Date().toISOString(),
  });
  await ok(cookie, 'POST', `/api/deals/${deal.id}/notes`, { body: `Примечание ${mark}` });
  await ok(cookie, 'POST', `/api/attachments/deal/${deal.id}`, Buffer.from(`Файл ${mark}`, 'utf8'), {
    'x-file-name': encodeURIComponent(`${mark}.txt`),
    'x-file-type': 'text/plain',
  });
  db.prepare(
    "INSERT INTO inbox_leads (pipeline_id,title,contact_name,phone,status,deal_id,created_by,resolved_by,resolved_at) VALUES (?,?,?,?,'accepted',?,?,?,CURRENT_TIMESTAMP)",
  ).run(pipelineId, `Заявка ${mark}`, `Клиент ${mark}`, phone, deal.id, userId, userId);
  return { company, contact, deal };
}

// данные проходов гостя: коллега в «Секретном отделе» ведёт в P1 сделку с меткой GUEST_MARK, её контакт — с телефоном
// и почтой (правка телефона пишет историю), задача и примечание коллеги; канареечная воронка получает своё имя.
// Записи Б (buildFixture) прежние
async function buildGuestFixture() {
  await ok(F.owner, 'PATCH', `/api/pipelines/${F.pipelineId}`, { name: P2_NAME });
  const secret = await ok(F.owner, 'POST', '/api/user-groups', { name: SECRET_TEAM });
  const colleague = await ok(F.owner, 'POST', '/api/users', {
    name: 'Коллега Гостевой воронки',
    email: COLLEAGUE_EMAIL,
    password: 'colleague-password',
    role_id: F.roleId,
    group_id: secret.id,
  });
  const c = await login(COLLEAGUE_EMAIL, 'colleague-password');
  const p1Stage = db
    .prepare("SELECT id FROM stages WHERE pipeline_id=? AND kind='active' ORDER BY sort_order,id LIMIT 1")
    .get(F.p1).id;
  const contact = await ok(c, 'POST', '/api/contacts', { name: GUEST_CONTACT, phone: GUEST_PHONE, email: GUEST_EMAIL });
  await ok(c, 'PATCH', `/api/contacts/${contact.id}`, { work_phone: GUEST_PHONE });
  const deal = await ok(c, 'POST', '/api/deals', {
    name: `Сделка ${GUEST_MARK}`,
    stage_id: p1Stage,
    contact_id: contact.id,
    tags: 'p1-тег',
  });
  await ok(c, 'PATCH', `/api/deals/${deal.id}`, { price: 5511 });
  await ok(c, 'POST', '/api/tasks', {
    title: `Задача ${GUEST_MARK}`,
    deal_id: deal.id,
    due_at: new Date().toISOString(),
  });
  await ok(c, 'POST', `/api/deals/${deal.id}/notes`, { body: `Примечание ${GUEST_MARK}` });
  return { colleague, deal, contact };
}

// гость по настоящей ссылке: гостевая роль с правами rights, воронки pipelineIds → { user, cookie }
let guestNo = 0;
async function guestBy(rights, pipelineIds) {
  const role = await ok(F.owner, 'POST', '/api/roles', {
    name: `Канарейка: гость ${++guestNo}`,
    kind: 'guest',
    rights,
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  const invite = await ok(F.owner, 'POST', '/api/invites', {
    role_id: role.id,
    pipeline_ids: pipelineIds,
    access: { days: 14 },
  });
  const email = `guest${guestNo}@example.test`;
  const response = await fetch(base + `/api/invite/${invite.token}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Гость ${guestNo}`, email, password: 'guest-password' }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  return { user: await response.json(), cookie: response.headers.get('set-cookie').split(';')[0] };
}

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  F = await buildFixture();
  F.guestSet = await buildGuestFixture();
  foreignIds = foreignIdsNow();
});
after(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

// --- обход ---
const today = new Date().toISOString().slice(0, 10);
const periodOf = pipelineId => `pipeline_ids=${pipelineId}&from=2020-01-01&to=${today}`;
// номер для параметра пути: записи Б по разделу маршрута, иначе 1
const idFor = (path, name) => {
  if (name === 'contactId') return F.contact.id;
  if (path.startsWith('/api/v4/leads/pipelines/')) return F.pipelineId;
  if (path.startsWith('/api/v4/leads/') || path.startsWith('/api/v1/deals/')) return F.deal.id;
  if (path.startsWith('/api/v4/contacts/')) return F.contact.id;
  if (path.startsWith('/api/v4/companies/')) return F.company.id;
  if (path.startsWith('/api/deals/')) return F.deal.id;
  if (path.startsWith('/api/contacts/')) return F.contact.id;
  if (path.startsWith('/api/companies/')) return F.company.id;
  if (path.startsWith('/api/tasks/')) return F.task.id;
  if (path.startsWith('/api/attachments/')) return F.dealFile.id;
  if (path.startsWith('/api/inbox/')) return F.lead;
  return 1;
};
const fill = path =>
  path.replace(/\{\*[^}]*\}/g, '1').replace(/:([A-Za-z_]\w*)/g, (_m, name) => String(idFor(path, name)));

// дополнительные запросы к данным воронки pipelineId от лица сотрудника viewerId: поиск, выгрузки, отчёты
const extrasFor = (pipelineId, viewerId) => {
  const period = periodOf(pipelineId);
  return [
    `/api/search?q=${encodeURIComponent(MARK)}`,
    '/api/search?q=000-77-33',
    '/api/search?q=kanareyka',
    `/api/deals?pipeline_id=${pipelineId}&q=${encodeURIComponent(MARK)}`,
    `/api/deals?pipeline_id=${pipelineId}&q=000-77-33`,
    `/api/deals?pipeline_id=${pipelineId}&q=kanareyka`,
    `/api/me/entity-columns?kind=contact`,
    `/api/tasks/result-hints?type=${encodeURIComponent('Связаться')}`,
    `/api/deals?pipeline_id=${pipelineId}`,
    `/api/tasks?q=${encodeURIComponent(MARK)}`,
    '/api/tasks?filter=all',
    `/api/contacts?q=${encodeURIComponent(MARK)}`,
    `/api/companies?q=${encodeURIComponent(MARK)}`,
    `/api/entity-list?kind=all&q=${encodeURIComponent(MARK)}`,
    '/api/entity-list?kind=all',
    '/api/entity-list?kind=contact',
    '/api/entity-list?kind=company',
    '/api/entity-tags?kind=all',
    '/api/files?q=7f3',
    '/api/files?kind=all',
    '/api/file-targets?kind=deal',
    '/api/file-targets?kind=contact',
    '/api/file-targets?kind=company',
    '/api/export/deals.csv',
    '/api/export/contacts.csv',
    '/api/export/companies.csv',
    '/api/reports/journal',
    '/api/reports/journal?limit=500',
    `/api/reports/journal/summary?from=2020-01-01&to=${today}`,
    `/api/deals/board?pipeline_id=${pipelineId}`,
    `/api/deals/facets?pipeline_id=${pipelineId}`,
    '/api/duplicates?kind=contact',
    '/api/duplicates?kind=company',
    `/api/duplicates/similar?kind=contact&name=${encodeURIComponent('Иван ' + MARK)}&phone=${encodeURIComponent(PHONE)}&email=${EMAIL}`,
    `/api/duplicates/similar?kind=company&name=${encodeURIComponent('ООО ' + MARK)}`,
    '/api/merges?kind=contact',
    '/api/merges?kind=company',
    `/api/inbox?pipeline_id=${pipelineId}&state=all`,
    `/api/inbox?pipeline_id=${pipelineId}&state=accepted`,
    '/api/trash/deals',
    '/api/trash/tasks',
    '/api/trash/entities?kind=contact',
    '/api/trash/entities?kind=company',
    `/api/reports?${period}`,
    `/api/reports/compare?${period}`,
    `/api/reports/day?pipeline_ids=${pipelineId}`,
    `/api/reports/day?pipeline_ids=${pipelineId}&drill=day.${viewerId}.today`,
    `/api/reports/day?pipeline_ids=${pipelineId}&drill=day.${viewerId}.overdue`,
    '/api/deal-tags',
    '/api/tasks/result-hints',
    '/api/notifications',
    // через все воронки сразу: здесь чужие воронки скрывает только условие политики. «Входящие» через все воронки
    // — только API v4 (ключ): экран под входом отвечает 400 «Укажите воронку» (ANY_INBOX)
    ANY_INBOX,
    `/api/deals?pipeline_id=any&q=${encodeURIComponent(MARK)}`,
    '/api/deals?pipeline_id=all',
    '/api/deals?pipeline_id=any&deleted=1',
    '/api/stages?pipeline_id=all',
  ];
};
// дополнительные запросы, которым у всех проходов положен не 2xx
const ANY_INBOX = '/api/inbox?pipeline_id=any&state=all';
const EXPECTED = { [ANY_INBOX]: 400 };
// контроль прохода: записи с меткой mark (markedSet) находятся в каждом виде ответа
const controlsFor = (pipelineId, set, mark) => [
  `/api/deals?pipeline_id=${pipelineId}&q=${encodeURIComponent(mark)}`,
  `/api/deals?pipeline_id=any&q=${encodeURIComponent(mark)}`,
  `/api/search?q=${encodeURIComponent(mark)}`,
  `/api/deals/board?pipeline_id=${pipelineId}`,
  `/api/deals/${set.deal.id}`,
  `/api/deals/${set.deal.id}/activity`,
  `/api/contacts/${set.contact.id}`,
  `/api/companies/${set.company.id}`,
  `/api/contacts?q=${encodeURIComponent(mark)}`,
  `/api/companies?q=${encodeURIComponent(mark)}`,
  `/api/tasks?q=${encodeURIComponent(mark)}`,
  '/api/export/deals.csv',
  '/api/export/contacts.csv',
  '/api/export/companies.csv',
  '/api/files?kind=all',
  '/api/reports/journal?limit=500',
  `/api/inbox?pipeline_id=${pipelineId}&state=accepted`,
];
// «Мой день» Б и его разбивка: тому, кто Б не видит, — ответ без данных Б
const dayOfB = pipelineId => [
  `/api/reports/day?pipeline_ids=${pipelineId}&owner_id=${F.userB.id}`,
  `/api/reports/day?pipeline_ids=${pipelineId}&owner_id=${F.userB.id}&drill=day.${F.userB.id}.today`,
];
// свои записи А, на которых висит чужое
const extrasOfA = () => [
  `/api/contacts/${F.ownContact.id}`,
  `/api/contacts/${F.ownContact.id}/activity`,
  `/api/companies/${F.ownCompany.id}`,
  `/api/companies/${F.ownCompany.id}/activity`,
  `/api/deals/${F.ownDeal.id}`,
  `/api/deals/${F.ownDeal.id}/related`,
  `/api/deals/${F.ownDeal.id}/activity`,
  `/api/contacts/${F.onForeignCompany[0]}`,
  `/api/contacts/${F.repointed.contact}`,
  `/api/contacts/${F.repointed.contact}/activity`,
  `/api/deals/${F.repointed.deal}`,
  `/api/deals/${F.repointed.deal}/activity`,
  `/api/deals/${F.repointed.unlinked}/activity`,
  `/api/duplicates/similar?kind=contact&name=${encodeURIComponent('Контакт А при чужой компании')}`,
];

// номера записей Б (компаний, контактов, сделок) — заполняются после фикстуры: всё из диапазонов ID_BASE, чей
// ответственный — Б
let foreignIds = new Set();
const foreignIdsNow = () =>
  new Set(
    Object.entries(ID_BASE).flatMap(([table, from]) =>
      db.prepare(`SELECT id FROM ${table} WHERE id>? AND owner_id=?`).pluck().all(from, F.userB.id),
    ),
  );
// поле с номером записи: id, *_id (deal_id, entity_id, company_id…) и *_ids
const idField = key => key === 'id' || key.endsWith('_id') || key.endsWith('_ids');
// номера записей Б в полях id, *_id и *_ids ответа JSON, на любой глубине; among — другой набор чужих номеров
function foreignIdsIn(json, found = new Set(), among = foreignIds) {
  if (Array.isArray(json)) for (const item of json) foreignIdsIn(item, found, among);
  else if (json && typeof json === 'object')
    for (const [key, value] of Object.entries(json)) {
      if (idField(key))
        for (const id of Array.isArray(value) ? value : [value])
          if ((typeof id === 'number' || typeof id === 'string') && among.has(Number(id))) found.add(Number(id));
      foreignIdsIn(value, found, among);
    }
  return found;
}

// номера чужих воронок и этапов (проход «назначенные воронки», финальная проверка): номера воронок и этапов — свой ряд
// чисел, поэтому смотрим только поля воронки (pipeline_id, pipeline_ids) и этапа (status_id, stage_id, *_status_id…)
const pipeField = key => key === 'pipeline_id' || key === 'pipeline_ids' || key.endsWith('_pipeline_id');
const stageField = key => /(?:^|_)(?:status|stage)_ids?$/.test(key);
function foreignPipesIn(json, { pipes, stages }, found = new Set()) {
  if (Array.isArray(json)) for (const item of json) foreignPipesIn(item, { pipes, stages }, found);
  else if (json && typeof json === 'object')
    for (const [key, value] of Object.entries(json)) {
      const among = pipeField(key) ? pipes : stageField(key) ? stages : null;
      if (among)
        for (const id of Array.isArray(value) ? value : [value])
          if ((typeof id === 'number' || typeof id === 'string') && among.has(Number(id)))
            found.add(`${pipeField(key) ? 'воронка' : 'этап'} ${id}`);
      foreignPipesIn(value, { pipes, stages }, found);
    }
  return found;
}

// обход: все GET-маршруты и дополнительные запросы; hits — где в ответе нашлись метки needles, idHits — номера записей
// Б в полях ответа, statuses — ответы. who — кука или { bearer }: с ключом в обход входят и GET /api/v4, /api/v1
async function sweepFor(who, needles, { extra, pipelineId }) {
  const byKey = typeof who === 'object' && !!who?.bearer;
  const routes = declaredRoutes(app).filter(
    r => (r.method === 'GET' || r.method === 'ALL') && r.access.type !== 'open' && (byKey || r.access.type !== 'key'),
  );
  const urls = [...new Set([...routes.map(r => fill(r.path)), ...extra])];
  const period = periodOf(pipelineId);
  const hits = new Map(),
    idHits = new Map();
  const check = (url, text, json) => {
    // ответ API v4 повторяет адрес запроса в _links (self, next, prev): это эхо строки запроса, а не данные
    const hit = foundIn(
      url.startsWith('/api/v4/') && json !== undefined
        ? JSON.stringify(json, (key, value) => (key === '_links' ? undefined : value))
        : text,
      needles,
    );
    if (hit.length) hits.set(url, hit);
    const ids = json === undefined ? new Set() : foreignIdsIn(json);
    if (ids.size) idHits.set(url, [...ids]);
  };
  // отчёт с разбивкой (parts=1) отдаёт жетон снимка, по нему — длинные списки /api/report-rows
  const screen = await api(who, 'GET', `/api/reports?${period}&parts=1`);
  check(`/api/reports?${period}&parts=1`, screen.text, screen.json ?? undefined);
  const token = screen.json?.rows_token;
  if (token)
    for (const list of ['abandoned', 'control', 'reason'])
      urls.push(`/api/report-rows?token=${token}&list=${list}&limit=500&reason=${encodeURIComponent(`Отказ ${MARK}`)}`);
  const statuses = {};
  for (const url of urls) {
    const response = await fetch(base + url, { headers: authOf(who) });
    statuses[url] = response.status;
    const { text, json } = await bodyText(response);
    check(url, text, json);
  }
  const leaksOf = (only, except = () => false) =>
    [...hits]
      .filter(([url]) => !except(url))
      .map(([url, hit]) => [url, hit.filter(needle => only.includes(needle))])
      .filter(([, hit]) => hit.length)
      .map(([url, hit]) => `${url}: ${hit.join(', ')}`);
  statuses[`/api/reports?${period}&parts=1`] = screen.status;
  // ни один ответ — не ошибка сервера: упавший маршрут тоже выглядел бы «чистым»
  const failed = Object.entries(statuses)
    .filter(([, status]) => status >= 500)
    .map(([url, status]) => `${url}: ${status}`);
  // номера записей Б в ответах: «url: номера»
  const idLeaks = [...idHits].map(([url, ids]) => `${url}: ${ids.join(', ')}`);
  return { hits, idHits, idLeaks, statuses, failed, count: urls.length + 1, token: !!token, leaksOf };
}

// каждый дополнительный запрос дошёл до обработчика: переименованный параметр (ответ 400) или закрытый маршрут (403)
// молча превратили бы проверку утечки в проверку пустоты. expected — запросы, которым положен другой ответ
const wrongStatuses = (result, extra, own = {}) => {
  const expected = { ...EXPECTED, ...own };
  return extra
    .filter(url =>
      Object.hasOwn(expected, url)
        ? result.statuses[url] !== expected[url]
        : !(result.statuses[url] >= 200 && result.statuses[url] < 300),
    )
    .map(url => `${url}: ${result.statuses[url]}`);
};

// прямые номера записей Б — как несуществующие. writes: false — без пробы правкой (гостю запись закрыта до проверки
// видимости: 403 по праву)
async function notHiddenFor(who, { writes = true } = {}) {
  // [раздел, номер записи Б, хвост]: тот же адрес с несуществующим номером даёт эталон ответа
  const direct = [
    ['/api/deals/', F.deal.id, ''],
    ['/api/deals/', F.deal.id, '/activity'],
    ['/api/deals/', F.deal.id, '/related'],
    ['/api/contacts/', F.contact.id, ''],
    ['/api/contacts/', F.contact.id, '/activity'],
    ['/api/companies/', F.company.id, ''],
    ['/api/companies/', F.company.id, '/activity'],
    ['/api/tasks/', F.task.id, '/checklist'],
    ['/api/attachments/', F.dealFile.id, '/download'],
    ['/api/attachments/', F.dealFile.id, '/view'],
    ['/api/attachments/', F.dealFile.id, '/preview'],
    ['/api/attachments/', F.contactFile.id, '/download'],
  ];
  const notHidden = [];
  // невидимая запись — 404 с тем же телом, что у несуществующей: по ответу не понять, есть ли запись
  const sameAsMissing = async (method, [head, id, tail], body) => {
    const url = head + id + tail;
    const r = await api(who, method, url, body);
    const ghost = await api(who, method, head + MISSING_ID + tail, body);
    if (r.status !== 404 || ghost.status !== 404 || r.text !== ghost.text)
      notHidden.push(
        `${method} ${url}: ${r.status} ${r.text.slice(0, 80)} / несуществующая: ${ghost.status} ${ghost.text.slice(0, 80)}`,
      );
  };
  for (const entry of direct) await sameAsMissing('GET', entry);
  if (!writes) return notHidden;
  // у задачи нет GET по номеру: правка чужой задачи — тоже 404
  await sameAsMissing('PATCH', ['/api/tasks/', F.task.id, ''], { title: 'чужая' });
  return notHidden;
}
// номер, которого нет ни у одной записи
const MISSING_ID = 999999;

const CANARY = [MARK, ...DETAILS];

test('чужая сделка с метками не видна менеджеру «только свои» ни в одном ответе', async () => {
  const { a, owner, pipelineId, userA, userB, deal, dealFile, ownContact } = F;
  const extra = [...extrasFor(pipelineId, userA.id), ...dayOfB(pipelineId), ...extrasOfA()];
  const result = await sweepFor(a, CANARY, { extra, pipelineId });
  const notHidden = await notHiddenFor(a);

  // своя задача на чужой сделке: в «Моём дне» А есть, сделки у неё нет. Задачи без сделки (на контакте, компании)
  // видны, когда отмечены все воронки
  const allPipes = (await api(a, 'GET', '/api/pipelines')).json.map(p => p.id).join(',');
  const day = (await api(a, 'GET', `/api/reports/day?pipeline_ids=${allPipes}`)).json;
  const items = [...day.overdue.items, ...day.today.items];
  const mine = items.find(item => item.title === 'Задача А на чужой сделке');
  assert.ok(mine, 'своя задача на чужой сделке есть в «Моём дне» А');
  assert.equal(mine.deal_id, null, 'номера чужой сделки у задачи нет');
  assert.equal(mine.deal_name, null, 'названия чужой сделки у задачи нет');
  const gone = items.find(item => item.title === 'Задача А на удалённой чужой сделке');
  // задача на сделке из корзины никем не правится (404) и в списке задач скрыта — в «Моём дне» её нет совсем,
  // значит нет и номера с названием удалённой чужой сделки (раньше — была без номера и названия)
  assert.equal(gone, undefined, 'своей задачи на удалённой чужой сделке в «Моём дне» А нет');
  const onContact = items.find(item => item.title === 'Задача А на чужом контакте');
  assert.ok(onContact, 'своя задача на чужом контакте есть в «Моём дне» А');
  assert.equal(onContact.contact_id, null, 'номера чужого контакта у задачи нет');
  assert.equal(onContact.contact_name, null, 'имени чужого контакта у задачи нет');
  const onCompany = items.find(item => item.title === 'Задача А на чужой компании');
  assert.ok(onCompany, 'своя задача на чужой компании есть в «Моём дне» А');
  assert.equal(onCompany.company_id, null, 'номера чужой компании у задачи нет');
  assert.equal(onCompany.company_name, null, 'названия чужой компании у задачи нет');

  // контроль: владелец видит метки — фикстура настоящая, обход утечку заметил бы
  const control = await sweepFor(owner, CANARY, { extra, pipelineId });
  // сначала утечки и 404 (их список — главное в отчёте о падении), потом контроль
  assert.deepEqual(result.leaksOf(CANARY), [], 'ответы менеджеру А с метками чужой сделки');
  assert.deepEqual(result.idLeaks, [], 'ответы менеджеру А с номерами записей Б');
  assert.deepEqual(notHidden, [], 'записи Б отвечают не 404');
  assert.deepEqual(result.failed, [], 'ошибки сервера в обходе менеджера А');
  assert.deepEqual(control.failed, [], 'ошибки сервера в обходе владельца');
  assert.deepEqual(wrongStatuses(result, extra), [], 'дополнительные запросы менеджера А отвечают не 2xx');
  assert.ok(result.count >= 100, `обойдено запросов: ${result.count}`);
  assert.ok(result.token, 'отчёт с разбивкой отдал жетон для /api/report-rows');
  const seen = url => control.hits.get(url)?.includes(MARK);
  assert.ok(seen(`/api/search?q=${encodeURIComponent(MARK)}`), 'владелец находит метку поиском');
  assert.ok(seen(`/api/deals/${deal.id}`), 'владелец видит сделку Б по номеру');
  assert.ok(seen('/api/export/deals.csv'), 'метка есть в выгрузке сделок у владельца');
  assert.ok(seen(`/api/attachments/${dealFile.id}/download`), 'метка есть в файле у владельца');
  assert.ok(seen(`/api/tasks/${F.task.id}/checklist`), 'владелец видит пункт чек-листа задачи Б');
  // места, где нашлись и исправлены утечки: у владельца там по-прежнему всё видно
  assert.ok(seen('/api/deal-tags'), 'владелец видит тег Б');
  assert.ok(seen('/api/tag-colors'), 'владелец видит цвет тега Б');
  assert.ok(seen('/api/merges?kind=contact'), 'владелец видит объединение Б');
  assert.ok(seen(`/api/reports/day?pipeline_ids=${pipelineId}&owner_id=${userB.id}`), 'владелец видит день Б');
  assert.ok(seen(`/api/contacts/${ownContact.id}`), 'чужая сделка на контакте А настоящая');
  const seenDetails = url => control.hits.get(url)?.includes('000-77-33');
  assert.ok(seenDetails(`/api/contacts/${F.contact.id}/activity`), 'телефон есть в истории контакта Б у владельца');
  assert.ok(control.hits.get(`/api/contacts/${F.contact.id}`)?.includes(NICK), 'владелец видит Telegram контакта Б');
  assert.ok(
    control.hits.get(`/api/companies/${F.company.id}/activity`)?.includes('kanareyka@'),
    'почта есть в истории компании Б у владельца',
  );
  assert.ok(control.hits.size >= 20, `у владельца метки в ${control.hits.size} ответах`);
  // контроль истории: правки А записаны, на месте записей Б — «скрытая запись», своё — по имени
  const activityOf = async url => (await api(a, 'GET', url)).text;
  const contactHistory = await activityOf(`/api/contacts/${F.repointed.contact}/activity`);
  assert.ok(
    contactHistory.includes('Поле «Компания»: скрытая запись → ООО Ромашка А'),
    `история контакта А: ${contactHistory.slice(0, 300)}`,
  );
  const dealHistory = await activityOf(`/api/deals/${F.repointed.deal}/activity`);
  for (const line of ['Поле «Контакт»: скрытая запись → —', 'Поле «Компания»: скрытая запись → ООО Ромашка А'])
    assert.ok(dealHistory.includes(line), `история сделки А: ${line}`);
  assert.ok(
    (await activityOf(`/api/deals/${F.repointed.unlinked}/activity`)).includes(
      'Контакт удалён из сделки: скрытая запись',
    ),
    'история сделки А: контакт удалён',
  );
  // контроль номеров: у владельца номера записей Б находятся в полях — проверка номеров настоящая
  const seenId = (url, id) => control.idHits.get(url)?.includes(id);
  assert.ok(seenId(`/api/deals/${deal.id}`, deal.id), 'номер сделки Б в её карточке у владельца');
  assert.ok(seenId('/api/contacts', F.company.id), 'номер компании Б у контакта А в списке владельца');
  assert.ok(
    seenId(`/api/inbox?pipeline_id=${pipelineId}&state=accepted`, deal.id),
    'номер сделки Б у заявки А во «Входящих» владельца',
  );
  assert.ok(foreignIds.size >= 10, `номеров записей Б: ${foreignIds.size}`);
});

test('отдел: руководитель видит сделку коллеги по отделу и не видит ничего из другого отдела', async () => {
  const { pipelineId, userB, userK, team, teamSet } = F;
  const head = await person(
    { name: 'Канарейка: руководитель отдела', rights: MANAGER_RIGHTS, deal_scope: 'group', pipeline_scope: 'all' },
    { group_id: team.id },
  );
  const period = periodOf(pipelineId);
  const control = [
    ...controlsFor(pipelineId, teamSet, TEAM_MARK),
    `/api/reports/day?pipeline_ids=${pipelineId}&owner_id=${userK.id}`,
  ];
  const compareCellOfB = `/api/reports/compare?${period}&owner_ids=${userB.id}&drill=${encodeURIComponent(`deals.${userB.id}`)}`;
  // люди отчёта — пересечение запрошенного с отделом: Б не в отделе — отчёт по отделу, без Б
  const extra = [
    ...extrasFor(pipelineId, head.user.id),
    ...dayOfB(pipelineId),
    ...control,
    `/api/reports?${period}&owner_ids=${userB.id}`,
    `/api/reports/compare?${period}&owner_ids=${userB.id}`,
    compareCellOfB,
  ];
  const result = await sweepFor(head.cookie, [...CANARY, TEAM_MARK], { extra, pipelineId });
  assert.deepEqual(result.leaksOf(CANARY), [], 'ответы руководителю отдела с метками сделки другого отдела');
  assert.deepEqual(await notHiddenFor(head.cookie), [], 'записи Б отвечают руководителю не 404');
  assert.deepEqual(result.failed, [], 'ошибки сервера в обходе руководителя');
  assert.deepEqual(
    wrongStatuses(result, extra, { [compareCellOfB]: 404 }),
    [],
    'дополнительные запросы руководителя отвечают не так, как положено',
  );
  assert.ok(result.token, 'отчёт с разбивкой отдал жетон для /api/report-rows');
  // контроль: записи коллеги по отделу руководитель находит везде — видимость «отдел» работает, обход настоящий
  const missed = control.filter(url => !result.hits.get(url)?.includes(TEAM_MARK));
  assert.deepEqual(missed, [], 'руководитель не находит записи коллеги по отделу');
});

test('назначенные воронки: видна только назначенная воронка', async () => {
  const { pipelineId, p1, pipeSet, owner } = F;
  const viewer = await person({
    name: 'Канарейка: назначенные воронки',
    rights: MANAGER_RIGHTS,
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  await ok(owner, 'PATCH', `/api/users/${viewer.user.id}`, { pipeline_ids: [p1] });
  const control = controlsFor(p1, pipeSet, PIPE_MARK);
  // канареечная воронка в параметре — как несуществующая: 404 или 400, как у несуществующей
  const canaryPeriod = periodOf(pipelineId);
  const foreign = {
    [`/api/deals?pipeline_id=${pipelineId}`]: 404,
    [`/api/deals?pipeline_id=${pipelineId}&q=${encodeURIComponent(MARK)}`]: 404,
    [`/api/deals/board?pipeline_id=${pipelineId}`]: 404,
    [`/api/deals/facets?pipeline_id=${pipelineId}`]: 404,
    [`/api/inbox?pipeline_id=${pipelineId}&state=all`]: 400,
    [`/api/reports?${canaryPeriod}`]: 400,
    [`/api/reports/compare?${canaryPeriod}`]: 400,
    [`/api/reports/day?pipeline_ids=${pipelineId}`]: 400,
    [`/api/pipelines/${pipelineId}/automations`]: 404,
    [`/api/pipelines/${pipelineId}/card-layout`]: 404,
    [`/api/pipelines/${pipelineId}/forms`]: 404,
    [`/api/pipelines/${pipelineId}/triggers`]: 404,
  };
  const extra = [
    ...extrasFor(p1, viewer.user.id),
    ...dayOfB(p1),
    ...control,
    '/api/pipelines',
    '/api/stages',
    ...Object.keys(foreign),
  ];
  const result = await sweepFor(viewer.cookie, [...CANARY, PENDING_MARK, PIPE_MARK], { extra, pipelineId: p1 });
  assert.deepEqual(
    result.leaksOf([...CANARY, PENDING_MARK]),
    [],
    'ответы с метками записей и заявок неназначенной воронки',
  );
  assert.deepEqual(await notHiddenFor(viewer.cookie), [], 'записи Б из неназначенной воронки отвечают не 404');
  assert.deepEqual(result.failed, [], 'ошибки сервера в обходе роли с назначенными воронками');
  assert.deepEqual(wrongStatuses(result, extra, foreign), [], 'дополнительные запросы отвечают не так, как положено');
  assert.ok(result.token, 'отчёт с разбивкой отдал жетон для /api/report-rows');
  const missed = control.filter(url => !result.hits.get(url)?.includes(PIPE_MARK));
  assert.deepEqual(missed, [], 'записи Б в назначенной воронке не находятся');
  // справочник воронок — только назначенная
  const pipelines = (await api(viewer.cookie, 'GET', '/api/pipelines')).json;
  assert.deepEqual(
    pipelines.map(p => p.id),
    [p1],
    'в /api/pipelines только назначенная воронка',
  );
  // заявки по одному условию политики, без отбора по воронке: под входом «Входящие» всех воронок недоступны
  // (pipeline_id=any — только API v4), поэтому ветку, где ждущую заявку чужой воронки скрывает лишь leadScopeSql,
  // проверяем прямо — тем же расчётом доступа, что у внутреннего запроса сервера ({ user: { id } })
  const leadsSeenBy = userId => {
    const { sql, params } = leadScopeSql({ user: { id: userId } }, 'l');
    return db.prepare(`SELECT l.title FROM inbox_leads l WHERE ${sql} ORDER BY l.id`).pluck().all(params);
  };
  const seenLeads = leadsSeenBy(viewer.user.id);
  assert.deepEqual(
    seenLeads,
    db.prepare('SELECT title FROM inbox_leads WHERE pipeline_id=? ORDER BY id').pluck().all(p1),
    'роли с назначенными воронками видны ровно заявки P1',
  );
  assert.ok(seenLeads.includes(`Заявка ${PIPE_MARK}`), 'заявка Б в P1 видна (контроль)');
  assert.deepEqual(
    seenLeads.filter(title => title.includes(PENDING_MARK) || title.includes(MARK)),
    [],
    'ждущая заявка и заявки Б канареечной воронки не видны',
  );
  const ownerId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
  assert.ok(leadsSeenBy(ownerId).includes(`Заявка ${PENDING_MARK}`), 'владелец видит ждущую заявку (контроль)');
  // контроль ждущей заявки: тому, кому канареечная воронка видна, она находится во «Входящих» и в «Моём дне»
  for (const url of [`/api/inbox?pipeline_id=${pipelineId}&state=all`, `/api/reports/day?pipeline_ids=${pipelineId}`]) {
    const r = await api(owner, 'GET', url);
    assert.equal(r.status, 200, url);
    assert.ok(r.text.includes(PENDING_MARK), `владелец видит ждущую заявку: ${url}`);
  }
});

test('скрытые поля: без see.contact_details телефона и почты нет нигде', async () => {
  const { pipelineId, deal, contact, company, task, dealFile, contactFile } = F;
  const viewer = await person({
    name: 'Канарейка: без контактных данных',
    rights: [...MANAGER_RIGHTS.filter(code => code !== 'see.contact_details'), 'section.base'],
    deal_scope: 'all',
    pipeline_scope: 'all',
  });
  // метка с цифрами («7f3») из поиска такой роли выброшена (решение 15): ищем её буквенную часть
  const control = [
    `/api/search?q=${encodeURIComponent('КАНАРЕЙКА')}`,
    `/api/deals/${deal.id}`,
    `/api/deals/${deal.id}/activity`,
    `/api/contacts/${contact.id}`,
    `/api/contacts/${contact.id}/activity`,
    `/api/companies/${company.id}`,
    `/api/tasks/${task.id}/checklist`,
    '/api/export/contacts.csv',
    '/api/export/companies.csv',
    `/api/inbox?pipeline_id=${pipelineId}&state=all`,
    '/api/reports/journal?limit=500',
    '/api/merges?kind=contact',
  ];
  // ждущая заявка: видна (в ней своя метка), телефона в имени и в поле нет
  const pendingControl = [
    `/api/inbox?pipeline_id=${pipelineId}&state=all`,
    `/api/reports/day?pipeline_ids=${pipelineId}`,
  ];
  // поиск по началу почты во всех поисках: почты нет ни в одном ответе
  const byMail = [
    '/api/search?q=kanareyka',
    `/api/deals?pipeline_id=${pipelineId}&q=kanareyka`,
    '/api/contacts?q=kanareyka',
    '/api/tasks?q=kanareyka',
  ];
  const extra = [
    ...new Set([
      ...extrasFor(pipelineId, viewer.user.id),
      ...dayOfB(pipelineId),
      ...extrasOfA(),
      ...control,
      ...byMail,
      `/api/companies/${company.id}/activity`,
    ]),
  ];
  const hidden = [...DETAILS, 'kanareyka', '000-55-44', 'zhdet@'];
  // файл — содержимое как есть (его даёт see.files); телефон и почта внутри файла — не поля записи
  const fileBodies = [dealFile.id, contactFile.id].flatMap(id =>
    ['download', 'view', 'preview'].map(how => `/api/attachments/${id}/${how}`),
  );
  const fileBody = url => fileBodies.includes(url);
  const result = await sweepFor(viewer.cookie, [...new Set([...CANARY, ...hidden, PENDING_MARK])], {
    extra,
    pipelineId,
  });
  assert.deepEqual(result.leaksOf(hidden, fileBody), [], 'ответы роли без see.contact_details с телефоном или почтой');
  assert.deepEqual(result.failed, [], 'ошибки сервера в обходе роли без контактных данных');
  assert.deepEqual(wrongStatuses(result, extra), [], 'дополнительные запросы отвечают не 2xx');
  assert.ok(result.token, 'отчёт с разбивкой отдал жетон для /api/report-rows');
  // контроль: записи Б видны — метка находится, обход настоящий
  const missed = control.filter(url => !result.hits.get(url)?.includes(MARK));
  assert.deepEqual(missed, [], 'роль с «Базой» и видимостью «все» не находит записи Б');
  const missedPending = pendingControl.filter(url => !result.hits.get(url)?.includes(PENDING_MARK));
  assert.deepEqual(missedPending, [], 'роль не видит ждущую заявку канареечной воронки');
  assert.ok(
    result.hits.get(`/api/attachments/${dealFile.id}/download`)?.includes('000-77-33'),
    'файл отдаётся целиком — исключение для содержимого файлов настоящее',
  );
  // начало почты ищется только в строке данных указателя. Записи Б с «КАНАРЕЙКА» в названии находятся
  // по латинской основе названия (kanareika) у любой роли — почты в ответах нет (проверено выше, метка «kanareyka»)
  for (const url of byMail)
    assert.ok(!(result.hits.get(url) ?? []).some(hit => hit !== MARK), `${url}: ${result.hits.get(url)}`);
  assert.ok(result.hits.get('/api/search?q=kanareyka')?.includes(MARK), 'контроль: запись Б находится по названию');
  // решение 15: слова с цифрами из поиска выброшены — по телефону и по метке с цифрами ничего не находится
  assert.equal(result.hits.get(`/api/search?q=${encodeURIComponent(MARK)}`), undefined, 'метка с цифрами не ищется');
  assert.equal(result.hits.get('/api/search?q=000-77-33'), undefined, 'поиск по телефону ничего не находит');
  assert.equal(
    result.hits.get(`/api/deals?pipeline_id=${pipelineId}&q=000-77-33`),
    undefined,
    'список сделок по телефону ничего не находит',
  );
});

// права гостевой роли проходов гостя: все see.* и четыре отчёта (всё, что каталог разрешает гостю)
const GUEST_RIGHTS = [
  'see.contact_details',
  'see.files',
  'see.notes',
  'reports.ceo',
  'reports.rop',
  'reports.compare',
  'reports.control',
];
// запросы гостя, которые обязаны дойти до обработчика (2xx): его доска, список, отчёты, справочники, поиск
const guestReads = p1 => [
  `/api/deals?pipeline_id=${p1}`,
  `/api/deals/board?pipeline_id=${p1}`,
  `/api/deals/facets?pipeline_id=${p1}`,
  `/api/reports?${periodOf(p1)}`,
  `/api/reports/compare?${periodOf(p1)}`,
  '/api/pipelines',
  '/api/stages',
  '/api/users',
  '/api/deal-tags',
  `/api/search?q=${encodeURIComponent(MARK)}`,
];

test('гость: видна только назначенная воронка, ни следа чужих', async () => {
  const { p1, pipelineId, pipeSet, guestSet } = F;
  const guest = await guestBy(GUEST_RIGHTS, [p1]);
  // канареечная воронка P2 в параметре — как несуществующая
  const canaryPeriod = periodOf(pipelineId);
  const foreign = {
    [`/api/deals?pipeline_id=${pipelineId}`]: 404,
    [`/api/deals?pipeline_id=${pipelineId}&q=${encodeURIComponent(MARK)}`]: 404,
    [`/api/deals/board?pipeline_id=${pipelineId}`]: 404,
    [`/api/deals/facets?pipeline_id=${pipelineId}`]: 404,
    [`/api/reports?${canaryPeriod}`]: 400,
    [`/api/reports/compare?${canaryPeriod}`]: 400,
  };
  const control = [
    `/api/deals/board?pipeline_id=${p1}`,
    `/api/reports?${periodOf(p1)}`,
    `/api/deals?pipeline_id=${p1}`,
    `/api/deals/${guestSet.deal.id}`,
  ];
  const extra = [
    ...new Set([
      ...extrasFor(p1, guest.user.id),
      ...dayOfB(p1),
      ...guestReads(p1),
      ...control,
      ...Object.keys(foreign),
      `/api/deals/${guestSet.deal.id}/activity`,
      `/api/contacts/${guestSet.contact.id}`,
      `/api/deals/${pipeSet.deal.id}`,
    ]),
  ];
  // чужое гостю: метки и контактные данные Б, ждущая заявка P2, почты сотрудников, имя P2, отдел
  const foreignNeedles = [
    ...CANARY,
    PENDING_MARK,
    COLLEAGUE_EMAIL,
    'b@example.test',
    'admin@example.test',
    P2_NAME,
    SECRET_TEAM,
  ];
  const result = await sweepFor(guest.cookie, [...foreignNeedles, GUEST_MARK, PIPE_MARK], { extra, pipelineId: p1 });
  assert.deepEqual(result.leaksOf(foreignNeedles), [], 'ответы гостю с чужими метками, почтами, воронкой или отделом');
  assert.deepEqual(await notHiddenFor(guest.cookie, { writes: false }), [], 'записи Б отвечают гостю не 404');
  assert.deepEqual(result.failed, [], 'ошибки сервера в обходе гостя');
  assert.deepEqual(
    wrongStatuses(result, [...guestReads(p1), ...Object.keys(foreign)], foreign),
    [],
    'запросы гостя отвечают не так, как положено',
  );
  assert.ok(result.count >= 100, `обойдено запросов: ${result.count}`);
  assert.ok(result.token, 'отчёт с разбивкой отдал жетон для /api/report-rows');
  // контроль: сделка коллеги в P1 видна на доске, в списке, в отчёте и по номеру; сделка Б в P1 — тоже (видимость «все»)
  const missed = control.filter(url => !result.hits.get(url)?.includes(GUEST_MARK));
  assert.deepEqual(missed, [], 'гость не находит сделку своей воронки');
  assert.ok(result.hits.get(`/api/deals/board?pipeline_id=${p1}`)?.includes(PIPE_MARK), 'сделка Б в P1 на доске гостя');
  const pipelines = (await api(guest.cookie, 'GET', '/api/pipelines')).json;
  assert.deepEqual(
    pipelines.map(p => p.id),
    [p1],
    'в /api/pipelines только назначенная воронка',
  );
  // контроль почты: владелец видит почту коллеги в списке сотрудников — обход её заметил бы
  assert.ok((await api(F.owner, 'GET', '/api/users')).text.includes(COLLEAGUE_EMAIL), 'почта коллеги настоящая');
});

// гостя не назначить ответственным, но если он оказался им в базе (ручная правка,
// старая выгрузка) — чужая задача, контакт и компания вне его воронок всё равно не видны: гость видит задачи и записи
// только через сделки своих воронок, ветки «ответственный — я» у него нет
test('гость ответственный чужой задачи и контакта P2 (правка в базе): всё равно 404, меток нет', async () => {
  const { p1, task, contact, company } = F;
  const guest = await guestBy(GUEST_RIGHTS, [p1]);
  const ownerOf = (table, id) => db.prepare(`SELECT owner_id FROM ${table} WHERE id=?`).pluck().get(id);
  const contactTask = db
    .prepare('SELECT id,owner_id FROM tasks WHERE title=? AND contact_id=?')
    .get(`Задача контакта ${MARK}`, contact.id);
  assert.ok(contactTask, 'задача контакта Б есть');
  const saved = [
    ['tasks', task.id, ownerOf('tasks', task.id)],
    ['tasks', contactTask.id, contactTask.owner_id],
    ['contacts', contact.id, ownerOf('contacts', contact.id)],
    ['companies', company.id, ownerOf('companies', company.id)],
  ];
  for (const [table, id] of saved) db.prepare(`UPDATE ${table} SET owner_id=? WHERE id=?`).run(guest.user.id, id);
  try {
    const extra = [
      ...new Set([
        ...extrasFor(p1, guest.user.id),
        ...guestReads(p1),
        '/api/tasks',
        '/api/tasks?filter=all',
        `/api/tasks?owner_id=${guest.user.id}`,
        '/api/contacts',
        '/api/companies',
      ]),
    ];
    const result = await sweepFor(guest.cookie, CANARY, { extra, pipelineId: p1 });
    assert.deepEqual(result.leaksOf(CANARY), [], 'гость-ответственный видит чужую задачу, контакт или компанию');
    assert.deepEqual(await notHiddenFor(guest.cookie, { writes: false }), [], 'записи Б отвечают гостю не 404');
    assert.deepEqual(result.failed, [], 'ошибки сервера в обходе гостя-ответственного');
    // контроль: владелец видит, что ответственный этих записей — гость (правка в базе настоящая)
    const card = (await api(F.owner, 'GET', `/api/contacts/${contact.id}`)).json;
    assert.equal(card.owner_id, guest.user.id);
  } finally {
    for (const [table, id, owner] of saved) db.prepare(`UPDATE ${table} SET owner_id=? WHERE id=?`).run(owner, id);
  }
});

test('гость без контактных данных: телефона и почты нет нигде', async () => {
  const { p1, guestSet } = F;
  const guest = await guestBy(
    GUEST_RIGHTS.filter(code => code !== 'see.contact_details'),
    [p1],
  );
  const byName = [
    `/api/search?q=${encodeURIComponent('Приглашённая')}`,
    `/api/deals?pipeline_id=${p1}&q=${encodeURIComponent('Приглашённая')}`,
  ];
  const control = [`/api/deals/${guestSet.deal.id}`, `/api/contacts/${guestSet.contact.id}`, ...byName];
  const byDetails = [
    '/api/search?q=gostevoy',
    '/api/search?q=gostev',
    '/api/search?q=000-55-11',
    `/api/deals?pipeline_id=${p1}&q=gostevoy`,
    '/api/deals?q=gostevoy',
    '/api/contacts?q=gostevoy',
    '/api/tasks?q=gostevoy',
  ];
  const extra = [
    ...new Set([
      ...extrasFor(p1, guest.user.id),
      ...guestReads(p1),
      ...control,
      ...byDetails,
      `/api/deals/${guestSet.deal.id}/activity`,
      `/api/deals/${guestSet.deal.id}/related`,
      `/api/contacts/${guestSet.contact.id}/activity`,
    ]),
  ];
  // телефон — в записи и одними цифрами (так он лежит в поиске), почта — целиком и началом
  const hidden = ['000-55-11', '9990005511', 'gostevoy'];
  const result = await sweepFor(guest.cookie, [...hidden, ...CANARY, GUEST_CONTACT, GUEST_MARK], {
    extra,
    pipelineId: p1,
  });
  assert.deepEqual(result.leaksOf(hidden), [], 'ответы гостю без see.contact_details с телефоном или почтой');
  // поиск по почте и телефону не находит ни контакт, ни его сделку: иначе по выдаче подбирали бы адрес
  assert.deepEqual(
    byDetails.filter(url => result.hits.has(url)).map(url => `${url}: ${result.hits.get(url)}`),
    [],
    'поиск гостя по почте или телефону находит запись',
  );
  assert.deepEqual(result.leaksOf(CANARY), [], 'ответы гостю с метками Б');
  assert.deepEqual(result.failed, [], 'ошибки сервера в обходе гостя без контактных данных');
  const statusesOk = [...guestReads(p1), ...control, ...byDetails.filter(url => url !== '/api/deals?q=gostevoy')];
  assert.deepEqual(wrongStatuses(result, statusesOk), [], 'запросы гостя отвечают не 2xx');
  // контроль: имя контакта видно в сделке и карточке, поиск по имени его находит — обход настоящий
  const missed = control.filter(url => !result.hits.get(url)?.includes(GUEST_CONTACT));
  assert.deepEqual(missed, [], 'гость не видит имя контакта своей сделки');
  // контроль данных: владелец видит телефон и почту контакта; гость с see.contact_details находит контакт по началу
  // почты — без права пусто именно из-за права, а не из-за поиска
  const card = (await api(F.owner, 'GET', `/api/contacts/${guestSet.contact.id}`)).text;
  assert.ok(card.includes('000-55-11') && card.includes(GUEST_EMAIL), 'телефон и почта контакта настоящие');
  const seeing = await guestBy(GUEST_RIGHTS, [p1]);
  for (const url of ['/api/search?q=gostevoy', '/api/search?q=gostev']) {
    const found = (await api(seeing.cookie, 'GET', url)).text;
    assert.ok(found.includes(GUEST_CONTACT), `гость с see.contact_details находит контакт: ${url}`);
  }
  assert.ok(
    (await api(seeing.cookie, 'GET', `/api/deals/${guestSet.deal.id}`)).text.includes('000-55-11'),
    'гость с see.contact_details видит телефон в сделке',
  );
});

// --- проходы по ключу: обход тот же, вход — заголовком Bearer; плюс все GET /api/v4 и /api/v1 ---

// дополнительные запросы API v4 и v1 к данным воронки pipelineId: поиск, списки со связями, отбор по номерам Б,
// сводки, отчёты, история, «Неразобранное»
const v4ExtrasFor = pipelineId => [
  // типы задач — свободный текст (найдено обходом MCP: get_account их просит)
  '/api/v4/account?with=users_groups,task_types',
  `/api/v4/leads?query=${encodeURIComponent(MARK)}`,
  '/api/v4/leads?query=000-77-33',
  '/api/v4/leads?query=kanareyka',
  '/api/v4/leads?with=contacts,loss_reason&limit=250',
  `/api/v4/leads?filter[id][]=${F.deal.id}`,
  `/api/v4/leads?filter[responsible_user_id][]=${F.userB.id}`,
  `/api/v4/leads?filter[pipeline_id][]=${pipelineId}&limit=250`,
  `/api/v4/contacts?query=${encodeURIComponent(MARK)}`,
  '/api/v4/contacts?query=kanareyka',
  '/api/v4/contacts?query=000-77-33',
  '/api/v4/contacts?with=leads&limit=250',
  `/api/v4/contacts?filter[id][]=${F.contact.id}`,
  `/api/v4/companies?query=${encodeURIComponent(MARK)}`,
  '/api/v4/companies?with=leads,contacts&limit=250',
  `/api/v4/companies?filter[id][]=${F.company.id}`,
  '/api/v4/tasks?limit=250',
  '/api/v4/tasks?with=checklist&limit=250',
  `/api/v4/tasks?filter[entity_id][]=${F.deal.id}`,
  '/api/v4/events?limit=100',
  `/api/v4/events?filter[entity_id][]=${F.deal.id}`,
  `/api/v4/events?filter[entity_id][]=${F.repointed.deal}`,
  `/api/v4/today/history?filter[entity_type]=contacts&filter[entity_id][]=${F.repointed.contact}`,
  '/api/v4/today/history?limit=250',
  `/api/v4/today/history?filter[entity_type]=leads&filter[entity_id][]=${F.deal.id}`,
  '/api/v4/leads/notes?limit=250',
  '/api/v4/contacts/notes?limit=250',
  '/api/v4/companies/notes?limit=250',
  '/api/v4/leads/unsorted?filter[state]=all',
  '/api/v4/leads/unsorted?filter[state]=accepted',
  '/api/v4/today/aggregate?entity=leads&group_by[]=tag',
  '/api/v4/today/aggregate?entity=contacts&group_by[]=company_id',
  '/api/v4/today/aggregate?entity=tasks&group_by[]=lead_id',
  '/api/v4/today/aggregate?entity=unsorted&group_by[]=lead_id&filter[state]=all',
  `/api/v4/today/stage_times?pipeline_id=${pipelineId}`,
  `/api/v4/today/report?pipeline_id=${pipelineId}&with=deals`,
  `/api/v4/today/report/compare?pipeline_id=${pipelineId}`,
  `/api/v4/today/reaction?pipeline_id=${pipelineId}`,
  '/api/v1/deals?limit=100',
];
// прямые номера записей Б в API v4 и v1 — как несуществующие: тот же код и то же тело
async function notHiddenV4(who) {
  const direct = [
    ['/api/v4/leads/', F.deal.id, ''],
    ['/api/v4/leads/', F.deal.id, '/notes'],
    ['/api/v4/contacts/', F.contact.id, ''],
    ['/api/v4/contacts/', F.contact.id, '/notes'],
    ['/api/v4/companies/', F.company.id, ''],
    ['/api/v4/companies/', F.company.id, '/notes'],
    ['/api/v1/deals/', F.deal.id, ''],
  ];
  const notHidden = [];
  for (const [head, id, tail] of direct) {
    const r = await api(who, 'GET', head + id + tail);
    const ghost = await api(who, 'GET', head + MISSING_ID + tail);
    if (r.status !== 404 || ghost.status !== 404 || r.text !== ghost.text)
      notHidden.push(`${head}${id}${tail}: ${r.status} ${r.text.slice(0, 80)} / несуществующая: ${ghost.status}`);
  }
  return notHidden;
}
// ключ MCP менеджера А — один на файл: у сотрудника не больше 5 действующих ключей
let keyOfA;
const keyA = () => (keyOfA ??= keyOf(F.a, 'mcp'));
// ключ сотрудника — выпуск из браузера (сессией), как у человека
const keyOf = async (cookie, kind) => {
  const made = await ok(cookie, 'POST', '/api/me/keys', { kind, name: `Канарейка ${kind}` });
  assert.match(made.token, /^tcrm_/);
  return { bearer: made.token };
};

test('ключ MCP менеджера: ни следа чужого', async () => {
  const { a, pipelineId, stage, userA } = F;
  // контроль: своя сделка А с меткой — ключ её находит
  const own = await ok(a, 'POST', '/api/deals', { name: `Сделка ${OWN_KEY_MARK}`, stage_id: stage.id });
  const key = await keyA();
  const ownUrls = [
    `/api/v4/leads?query=${encodeURIComponent(OWN_KEY_MARK)}`,
    `/api/search?q=${encodeURIComponent(OWN_KEY_MARK)}`,
  ];
  const extra = [
    ...new Set([
      ...extrasFor(pipelineId, userA.id),
      ...dayOfB(pipelineId),
      ...extrasOfA(),
      ...v4ExtrasFor(pipelineId),
      ...ownUrls,
      `/api/v4/leads/${own.id}`,
    ]),
  ];
  const result = await sweepFor(key, [...CANARY, OWN_KEY_MARK], { extra, pipelineId });
  assert.deepEqual(result.leaksOf(CANARY), [], 'ответы ключу MCP менеджера А с метками чужой сделки');
  assert.deepEqual(result.idLeaks, [], 'ответы ключу MCP менеджера А с номерами записей Б');
  assert.deepEqual(await notHiddenFor(key), [], 'записи Б по ключу отвечают не 404');
  assert.deepEqual(await notHiddenV4(key), [], 'записи Б в API v4 и v1 по ключу отвечают не 404');
  assert.deepEqual(result.failed, [], 'ошибки сервера в обходе по ключу');
  assert.deepEqual(wrongStatuses(result, extra), [], 'дополнительные запросы по ключу отвечают не 2xx');
  assert.ok(result.token, 'отчёт с разбивкой по ключу отдал жетон для /api/report-rows');
  // обход прошёл и маршруты ключа: все GET /api/v4 и /api/v1
  const keyRoutes = declaredRoutes(app).filter(r => r.method === 'GET' && r.access.type === 'key');
  assert.ok(keyRoutes.length >= 40, `маршрутов API v4 и v1: ${keyRoutes.length}`);
  const notSwept = keyRoutes.map(r => fill(r.path)).filter(url => !(url in result.statuses));
  assert.deepEqual(notSwept, [], 'маршруты API v4 и v1 вне обхода');
  assert.ok(result.count >= 150, `обойдено запросов: ${result.count}`);
  // контроль: своя сделка А находится поиском v4 и общим поиском, открывается по номеру
  const missed = [...ownUrls, `/api/v4/leads/${own.id}`].filter(url => !result.hits.get(url)?.includes(OWN_KEY_MARK));
  assert.deepEqual(missed, [], 'ключ не находит свою сделку А');
});

test('ключ API без контактных данных: телефонов и почт нет нигде, включая /api/v4/contacts', async () => {
  const { pipelineId, deal, contact, company, dealFile, contactFile } = F;
  const viewer = await person({
    name: 'Канарейка: ключ без контактных данных',
    rights: [...MANAGER_RIGHTS.filter(code => code !== 'see.contact_details'), 'section.base', 'api.personal'],
    deal_scope: 'all',
    pipeline_scope: 'all',
  });
  const key = await keyOf(viewer.cookie, 'personal');
  // контроль: записи Б видны по ключу — имя и название с меткой на месте, нет только телефона и почты
  const control = [
    `/api/v4/contacts/${contact.id}`,
    `/api/v4/companies/${company.id}`,
    `/api/v4/leads/${deal.id}`,
    `/api/v4/contacts?filter[id][]=${contact.id}`,
    `/api/v4/companies?filter[id][]=${company.id}`,
    `/api/v1/deals/${deal.id}`,
    `/api/contacts/${contact.id}`,
    `/api/deals/${deal.id}`,
    '/api/v4/contacts?with=leads&limit=250',
  ];
  const byMail = [
    '/api/v4/contacts?query=kanareyka',
    '/api/v4/companies?query=kanareyka',
    '/api/v4/leads?query=kanareyka',
    '/api/search?q=kanareyka',
  ];
  const extra = [
    ...new Set([
      ...extrasFor(pipelineId, viewer.user.id),
      ...dayOfB(pipelineId),
      ...v4ExtrasFor(pipelineId),
      ...control,
      ...byMail,
      `/api/v4/contacts/${contact.id}/notes`,
      `/api/v4/companies/${company.id}/notes`,
    ]),
  ];
  const hidden = [...DETAILS, 'kanareyka', '000-55-44', 'zhdet@'];
  const fileBodies = [dealFile.id, contactFile.id].flatMap(id =>
    ['download', 'view', 'preview'].map(how => `/api/attachments/${id}/${how}`),
  );
  const result = await sweepFor(key, [...new Set([...CANARY, ...hidden, PENDING_MARK])], { extra, pipelineId });
  assert.deepEqual(
    result.leaksOf(hidden, url => fileBodies.includes(url)),
    [],
    'ответы ключу роли без see.contact_details с телефоном или почтой',
  );
  assert.deepEqual(result.failed, [], 'ошибки сервера в обходе ключа без контактных данных');
  assert.deepEqual(wrongStatuses(result, extra), [], 'дополнительные запросы по ключу отвечают не 2xx');
  const missed = control.filter(url => !result.hits.get(url)?.includes(MARK));
  assert.deepEqual(missed, [], 'ключ роли с «Базой» и видимостью «все» не находит записи Б');
  // поиск по началу почты не выдаёт почту: находится разве что по названию — метка, но не адрес
  for (const url of byMail)
    assert.ok(!(result.hits.get(url) ?? []).some(hit => hit !== MARK), `${url}: ${result.hits.get(url)}`);
  // контроль данных: тот же ключевой запрос у владельца отдаёт телефон — пусто именно из-за права
  const ownerCard = await api(F.owner, 'GET', `/api/contacts/${contact.id}`);
  assert.ok(ownerCard.text.includes('000-77-33'), 'телефон контакта Б настоящий');
});

// видимость через видимую сделку (entitySqlFor): контакт и компания Б, привязанные к сделке А, видны А — номера
// contact_id и company_id у его сделки и связи deal_contacts на месте, в браузере и по ключу. Поведение не меняется:
// скрытие номеров касается только записей, которых не видно
test('сделка А с контактом и компанией Б: номера связей на месте, запись видна через сделку', async () => {
  const { a, stage, userA, userB } = F;
  const company = Number(
    db.prepare('INSERT INTO companies (name,owner_id) VALUES (?,?)').run('ООО Связь через сделку', userB.id)
      .lastInsertRowid,
  );
  const contact = Number(
    db.prepare('INSERT INTO contacts (name,owner_id) VALUES (?,?)').run('Связь через сделку', userB.id).lastInsertRowid,
  );
  // компания второго контакта — своя у Б, ни к одной сделке А не привязана: её номера у контакта нет
  const hiddenCompany = Number(
    db.prepare('INSERT INTO companies (name,owner_id) VALUES (?,?)').run('ООО Невидимая', userB.id).lastInsertRowid,
  );
  const second = Number(
    db
      .prepare('INSERT INTO contacts (name,owner_id,company_id) VALUES (?,?,?)')
      .run('Второй через сделку', userB.id, hiddenCompany).lastInsertRowid,
  );
  const dealId = Number(
    db
      .prepare('INSERT INTO deals (name,stage_id,contact_id,company_id,owner_id) VALUES (?,?,?,?,?)')
      .run('Сделка А со связями Б', stage.id, contact, company, userA.id).lastInsertRowid,
  );
  // основной контакт сделки — тоже в deal_contacts (так их связывает API сделок)
  for (const id of [contact, second])
    db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dealId, id);
  const key = await keyA();
  for (const who of [a, key]) {
    const label = typeof who === 'string' ? 'браузер' : 'ключ';
    const card = await api(who, 'GET', `/api/deals/${dealId}`);
    assert.equal(card.status, 200, `${label}: ${card.text.slice(0, 120)}`);
    assert.equal(card.json.contact_id, contact, `${label}: contact_id сделки`);
    assert.equal(card.json.company_id, company, `${label}: company_id сделки`);
    assert.ok(card.text.includes('Второй через сделку'), `${label}: контакт из deal_contacts в карточке`);
    const list = await api(
      who,
      'GET',
      `/api/deals?pipeline_id=${stage.pipeline_id}&q=${encodeURIComponent('связями')}`,
    );
    const row = (Array.isArray(list.json) ? list.json : list.json.items).find(d => d.id === dealId);
    assert.ok(row, `${label}: сделка в списке`);
    assert.deepEqual([row.contact_id, row.company_id], [contact, company], `${label}: номера связей в списке`);
    for (const url of [`/api/contacts/${contact}`, `/api/contacts/${second}`, `/api/companies/${company}`])
      assert.equal((await api(who, 'GET', url)).status, 200, `${label}: ${url} видна через сделку`);
    // компания второго контакта не видна: ни номера, ни названия — в карточке сделки и в карточке контакта
    const row2 = card.json.contacts.find(c => c.id === second);
    assert.deepEqual([row2.company_id, row2.company_name], [null, null], `${label}: компания контакта в сделке`);
    const card2 = (await api(who, 'GET', `/api/contacts/${second}`)).json;
    assert.deepEqual([card2.company_id, card2.company_name], [null, null], `${label}: компания в карточке контакта`);
    assert.ok(!card.text.includes(String(hiddenCompany)), `${label}: номера невидимой компании нет в карточке сделки`);
  }
  const v4 = await api(key, 'GET', `/api/v4/leads/${dealId}?with=contacts`);
  assert.equal(v4.status, 200, v4.text.slice(0, 120));
  const linked = v4.json._embedded.contacts.map(c => c.id).sort((x, y) => x - y);
  assert.deepEqual(
    linked,
    [contact, second].sort((x, y) => x - y),
    'v4: контакты сделки',
  );
  assert.deepEqual(
    v4.json._embedded.companies.map(c => c.id),
    [company],
    'v4: компания сделки',
  );
});

// контакт А при компании Б: GET отдаёт company_id: null; правка контакта (окно редактирования шлёт форму целиком, с
// пустой компанией) связь не отвязывает — как скрытые поля. Номер невидимой компании в теле — 400, как несуществующий
test('контакт при невидимой компании: правка с пустой компанией связь сохраняет, номер компании — как несуществующий', async () => {
  const { a, company } = F;
  const id = F.onForeignCompany[1];
  const companyOf = () => db.prepare('SELECT company_id FROM contacts WHERE id=?').pluck().get(id);
  const key = await keyA();
  for (const who of [a, key]) {
    const card = await api(who, 'GET', `/api/contacts/${id}`);
    assert.deepEqual([card.json.company_id, card.json.company_name], [null, null], 'компании Б в карточке нет');
    for (const body of [{ position: 'Директор' }, { position: 'Директор', company_id: null }, { company_id: '' }]) {
      const r = await api(who, 'PATCH', `/api/contacts/${id}`, body);
      assert.equal(r.status, 200, `${JSON.stringify(body)}: ${r.text}`);
      assert.equal(companyOf(), company.id, `${JSON.stringify(body)}: связь с компанией Б на месте`);
    }
    const hidden = await api(who, 'PATCH', `/api/contacts/${id}`, { company_id: company.id });
    const missing = await api(who, 'PATCH', `/api/contacts/${id}`, { company_id: MISSING_ID });
    assert.deepEqual(
      [hidden.status, hidden.text],
      [missing.status, missing.text],
      'номер компании Б — как несуществующий',
    );
    assert.equal(hidden.status, 400);
  }
  // своя видимая компания вместо скрытой — ставится
  const r = await api(a, 'PATCH', `/api/contacts/${id}`, { company_id: F.ownCompany.id });
  assert.equal(r.status, 200, r.text);
  assert.equal(companyOf(), F.ownCompany.id);

  // объединение двух контактов А при компании Б: в карточках дублей компании нет, окно объединения шлёт её пустой —
  // главный контакт сохраняет связь
  const twins = [1, 2].map(() =>
    Number(
      db
        .prepare('INSERT INTO contacts (name,owner_id,company_id) VALUES (?,?,?)')
        .run('Дубль А при чужой компании', F.userA.id, company.id).lastInsertRowid,
    ),
  );
  const groups = (await api(a, 'GET', '/api/duplicates?kind=contact')).json;
  const group = groups.find(g => g.items.some(item => item.id === twins[0]));
  assert.ok(group, 'дубли контактов А при компании Б найдены');
  assert.deepEqual(
    group.items.map(item => [item.company_id, item.company_name]),
    [
      [null, null],
      [null, null],
    ],
    'компании Б в карточках дублей нет',
  );
  const values = {
    name: 'Дубль А при чужой компании',
    owner_id: F.userA.id,
    company_id: null,
    ...Object.fromEntries(['phone', 'work_phone', 'email', 'position', 'notes', 'tags'].map(field => [field, ''])),
  };
  const merged = await api(a, 'POST', '/api/merge', {
    kind: 'contact',
    target_id: twins[0],
    source_ids: [twins[1]],
    values,
  });
  assert.equal(merged.status, 200, merged.text);
  assert.equal(
    db.prepare('SELECT company_id FROM contacts WHERE id=?').pluck().get(twins[0]),
    company.id,
    'после объединения связь с компанией Б на месте',
  );
  const foreignPick = await api(a, 'POST', '/api/merge', {
    kind: 'contact',
    target_id: twins[0],
    source_ids: [F.onForeignCompany[0]],
    values: { ...values, company_id: company.id },
  });
  assert.deepEqual([foreignPick.status, foreignPick.json], [400, { error: 'Компания не найдена' }]);
});

// ключ роли с назначенными воронками (находка контролёра): обход по ключу — ни записей, ни имени, ни
// этапов неназначенной воронки ни в одном ответе, включая /api/v1/pipelines и /api/v4/leads/pipelines. Метка этапа —
// имя одного этапа канареечной воронки на время теста
const STAGE_MARK = 'ЭТАП-ТАЙНА-9d1';
test('ключ роли с назначенными воронками: чужой воронки, её этапов и записей нет нигде', async () => {
  const { pipelineId, p1, pipeSet, owner, stage } = F;
  const viewer = await person({
    name: 'Канарейка: ключ, назначенные воронки',
    rights: [...MANAGER_RIGHTS, 'api.personal'],
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  await ok(owner, 'PATCH', `/api/users/${viewer.user.id}`, { pipeline_ids: [p1] });
  const key = await keyOf(viewer.cookie, 'personal');
  const stageName = db.prepare('SELECT name FROM stages WHERE id=?').pluck().get(stage.id);
  db.prepare('UPDATE stages SET name=? WHERE id=?').run(STAGE_MARK, stage.id);
  try {
    const p1Name = db.prepare('SELECT name FROM pipelines WHERE id=?').pluck().get(p1);
    // справочники воронок по ключу — только назначенная
    const v1 = await api(key, 'GET', '/api/v1/pipelines');
    assert.equal(v1.status, 200, v1.text);
    assert.deepEqual(
      v1.json.items.map(p => p.id),
      [p1],
      '/api/v1/pipelines — только назначенная воронка',
    );
    assert.deepEqual(
      [...new Set(v1.json.items.flatMap(p => p.stages.map(s => s.pipeline_id)))],
      [p1],
      '/api/v1/pipelines — этапы только назначенной воронки',
    );
    const v4 = await api(key, 'GET', '/api/v4/leads/pipelines');
    assert.deepEqual(
      v4.json._embedded.pipelines.map(p => p.id),
      [p1],
      '/api/v4/leads/pipelines — только назначенная воронка',
    );
    // канареечная воронка в параметре — как несуществующая
    const foreign = {
      [`/api/v4/leads/pipelines/${pipelineId}`]: 404,
      [`/api/v4/leads/pipelines/${pipelineId}/statuses`]: 204,
      [`/api/deals?pipeline_id=${pipelineId}`]: 404,
      [`/api/deals/board?pipeline_id=${pipelineId}`]: 404,
      [`/api/inbox?pipeline_id=${pipelineId}&state=all`]: 400,
      [`/api/reports/day?pipeline_ids=${pipelineId}`]: 400,
      [`/api/v4/today/report?pipeline_id=${pipelineId}&with=deals`]: 404,
    };
    const control = [
      `/api/v4/leads?query=${encodeURIComponent(PIPE_MARK)}`,
      `/api/v4/leads/${pipeSet.deal.id}`,
      `/api/search?q=${encodeURIComponent(PIPE_MARK)}`,
      `/api/deals/board?pipeline_id=${p1}`,
    ];
    const extra = [
      ...new Set([
        ...extrasFor(p1, viewer.user.id),
        ...dayOfB(p1),
        ...v4ExtrasFor(p1),
        ...control,
        '/api/v1/pipelines',
        '/api/v4/leads/pipelines',
        '/api/pipelines',
        '/api/stages',
        ...Object.keys(foreign),
      ]),
    ];
    const foreignNeedles = [...CANARY, PENDING_MARK, P2_NAME, STAGE_MARK];
    const result = await sweepFor(key, [...foreignNeedles, PIPE_MARK, p1Name], { extra, pipelineId: p1 });
    assert.deepEqual(result.leaksOf(foreignNeedles), [], 'ответы ключу с записями, именем или этапами чужой воронки');
    assert.deepEqual(await notHiddenFor(key), [], 'записи Б из неназначенной воронки по ключу отвечают не 404');
    assert.deepEqual(await notHiddenV4(key), [], 'записи Б в API v4 и v1 по ключу отвечают не 404');
    assert.deepEqual(result.failed, [], 'ошибки сервера в обходе ключа с назначенными воронками');
    assert.deepEqual(wrongStatuses(result, extra, foreign), [], 'дополнительные запросы отвечают не так, как положено');
    const missed = control.filter(url => !result.hits.get(url)?.includes(PIPE_MARK));
    assert.deepEqual(missed, [], 'ключ не находит записи назначенной воронки');
    assert.ok(result.hits.get('/api/v1/pipelines')?.includes(p1Name), 'имя назначенной воронки в /api/v1/pipelines');
    // контроль: ключ владельца (видны все воронки) находит имя и метку этапа канареечной воронки в тех же справочниках
    const ownerKey = await keyOf(owner, 'personal');
    for (const url of ['/api/v1/pipelines', '/api/v4/leads/pipelines']) {
      const text = (await api(ownerKey, 'GET', url)).text;
      assert.ok(text.includes(P2_NAME) && text.includes(STAGE_MARK), `ключ владельца видит воронку и этап: ${url}`);
    }
  } finally {
    db.prepare('UPDATE stages SET name=? WHERE id=?').run(stageName, stage.id);
  }
});

// --- проходы через /api/mcp: каждый инструмент MCP, нацеленный на записи Б ---
// Инструмент делает внутренний запрос в маршрут тем же ключом, поэтому утечка здесь — это утечка маршрута или
// обёртки инструмента (all_pages, search, aggregate собирают ответы сами). Обход идёт по списку TOOLS: новый инструмент
// без строки в MCP_ARGS роняет тест.

const mcpUrl = () => base + '/api/mcp';
const mcp = (who, name, args) => mcpTool(mcpUrl(), authOf(who), name, args);
const mcpToolNames = async who => (await mcpRequest(mcpUrl(), authOf(who), 'tools/list', {})).tools.map(t => t.name);
// права каждого инструмента — из объявлений его маршрутов, как у сервера
const TOOL_RIGHTS = bindToolRights(app, TOOLS);
// инструменты, которые tools/list показывает роли с правами rights: все права маршрутов инструмента есть у роли
const toolsFor = rights =>
  TOOLS.filter(t => TOOL_RIGHTS.get(t.name).rights.every(code => rights.includes(code))).map(t => t.name);
const isWrite = name => TOOLS.find(t => t.name === name).write;

const FROM = '2020-01-01';
const COMMS_FROM = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
const ENTITY_OF = { leads: 'deal', contacts: 'contact', companies: 'company' };
const ENTITIES = Object.keys(ENTITY_OF);
// аргументы каждого инструмента; x — номера, на которые целится проход: { deal, contact, company, task, pipeline,
// status, user }. Наборов у инструмента несколько: поиск метками, прямые номера, отбор по связям, все страницы
const MCP_ARGS = {
  get_account: () => [{}],
  list_users: () => [{ all_pages: true }],
  list_pipelines: () => [{}],
  get_pipeline: x => [{ pipeline_id: x.pipeline }],
  list_leads: x => [
    { query: MARK, all_pages: true, with: ['contacts', 'loss_reason'] },
    { query: '000-77-33', all_pages: true },
    { query: 'kanareyka', all_pages: true },
    { ids: [x.deal], all_pages: true, with: ['contacts', 'stage_times', 'loss_reason'] },
    { contact_id: x.contact, all_pages: true },
    { company_id: x.company, all_pages: true },
    { responsible_user_id: x.user, all_pages: true, with: ['contacts'] },
    { pipeline_id: x.pipeline, all_pages: true, with: ['contacts', 'stage_times', 'loss_reason'] },
    { pipeline_id: [x.pipeline], all_pages: true },
    { statuses: [{ pipeline_id: x.pipeline, status_id: x.status }], all_pages: true },
    { statuses: [{ pipeline_id: x.pipeline }], all_pages: true, with: ['contacts'] },
    { created_by: x.user, all_pages: true },
    { updated_by: x.user, all_pages: true },
    { tags: [MARK], all_pages: true },
    { only_deleted: true, all_pages: true },
    // порядок по имени контакта и компании (финальная проверка: раньше 500) — порядок не выдаёт чужих
    { order_by: 'contact', order: 'asc', limit: 250, with: ['contacts'] },
    { order_by: 'company', order: 'desc', limit: 250 },
  ],
  get_lead: x => [{ lead_id: x.deal, with: ['contacts', 'stage_times', 'loss_reason'] }],
  list_events: x => [
    { entity_id: x.deal, all_pages: true },
    { pipeline_id: x.pipeline, all_pages: true },
    { to_status_id: x.status, all_pages: true },
    { from_status_id: x.status, all_pages: true },
  ],
  list_notes: x =>
    ENTITIES.flatMap(entity => [
      { entity, entity_id: x[ENTITY_OF[entity]], all_pages: true },
      { entity, all_pages: true },
    ]),
  list_loss_reasons: () => [{}],
  list_tags: () => ENTITIES.flatMap(entity => [{ entity }, { entity, query: MARK }]),
  list_tasks: x => [
    { query: MARK, state: 'all', all_pages: true, with_checklist: true },
    { ids: [x.task], state: 'all', all_pages: true, with_checklist: true },
    ...ENTITIES.map(entity_type => ({
      entity_type,
      entity_id: x[ENTITY_OF[entity_type]],
      state: 'all',
      all_pages: true,
    })),
    { responsible_user_id: x.user, state: 'all', all_pages: true },
    { pipeline_id: x.pipeline, state: 'all', all_pages: true, with_checklist: true },
    { pipeline_id: x.pipeline, status_id: x.status, state: 'all', all_pages: true },
    { created_by: x.user, state: 'all', all_pages: true },
    { only_deleted: true, all_pages: true },
  ],
  list_contacts: x => entityLists(x.contact, x.user),
  get_contact: x => [{ contact_id: x.contact }],
  list_companies: x => entityLists(x.company, x.user),
  get_company: x => [{ company_id: x.company }],
  list_custom_fields: () => ENTITIES.map(entity => ({ entity })),
  list_unsorted: x => [
    { state: 'all', all_pages: true },
    { query: MARK, state: 'all', all_pages: true },
    { pipeline_id: x.pipeline, state: 'accepted', all_pages: true },
    { pipeline_id: [x.pipeline], state: 'all', all_pages: true },
  ],
  list_history: x => [
    ...ENTITIES.map(entity_type => ({ entity_type, entity_id: x[ENTITY_OF[entity_type]], all_pages: true })),
    { query: MARK, all_pages: true },
    { pipeline_id: x.pipeline, all_pages: true },
    { created_by: x.user, all_pages: true },
  ],
  aggregate: x => [
    { entity: 'leads', group_by: ['tag', 'contact_id', 'company_id'], filter: { query: MARK } },
    { entity: 'leads', group_by: ['loss_reason', 'source'], filter: { pipeline_id: x.pipeline } },
    {
      entity: 'leads',
      group_by: ['status_id', 'created_by', 'updated_by'],
      filter: { statuses: [{ pipeline_id: x.pipeline, status_id: x.status }] },
    },
    { entity: 'leads', group_by: ['pipeline_id', 'contact_id'], filter: { created_by: x.user, updated_by: x.user } },
    { entity: 'tasks', group_by: ['status_id', 'created_by'], filter: { status_id: x.status, state: 'all' } },
    { entity: 'tasks', group_by: ['lead_id', 'task_type'], filter: { state: 'all' } },
    { entity: 'contacts', group_by: ['company_id', 'tag'], filter: { query: MARK } },
    { entity: 'companies', group_by: ['tag'] },
    { entity: 'unsorted', group_by: ['lead_id'], filter: { state: 'all' } },
  ],
  search: () => [{ query: MARK }, { query: '000-77-33' }, { query: 'kanareyka' }],
  stage_times: x => [
    { pipeline_id: x.pipeline, from: FROM },
    { pipeline_id: x.pipeline, from: FROM, responsible_user_id: x.user },
  ],
  // отчёты: по воронке, по воронке списком и без воронки (все неархивные)
  report: x => [
    { pipeline_id: x.pipeline, from: FROM, scope: 'all', with_deals: true },
    { pipeline_id: x.pipeline, from: FROM, scope: 'all', with_deals: true, responsible_user_id: x.user },
    { pipeline_id: [x.pipeline], from: FROM, with_deals: true },
    { from: FROM, scope: 'all', with_deals: true },
    { from: FROM, with_deals: true, responsible_user_id: x.user },
  ],
  compare_managers: x => [
    { pipeline_id: x.pipeline, from: FROM },
    { pipeline_id: x.pipeline, from: FROM, responsible_user_id: x.user },
    { pipeline_id: [x.pipeline], from: FROM },
    { from: FROM },
  ],
  reaction: x => [
    { pipeline_id: x.pipeline, from: FROM },
    { pipeline_id: x.pipeline, from: FROM, responsible_user_id: x.user },
    { pipeline_id: [x.pipeline], from: FROM },
    { from: FROM },
  ],
  move_lead_stage: x => [{ lead_id: x.deal, status_id: x.status }],
  add_task: x =>
    [{ lead_id: x.deal }, { contact_id: x.contact }, { company_id: x.company }].map(link => ({
      text: 'Задача по MCP на чужой записи',
      complete_till: '2030-01-01',
      ...link,
    })),
  complete_task: x => [{ task_id: x.task, result: 'Закрыта по MCP' }],
  add_note: x => [{ lead_id: x.deal, text: 'Примечание по MCP на чужой сделке' }],
  // звонки и переписка: по сделке и контакту Б — «Не найдено или нет доступа», за период (не длиннее
  // 31 дня — неделя до сейчас) — без строк Б
  list_communications: x => [
    { lead_id: x.deal },
    { contact_id: x.contact },
    { contact_id: F.ownContact.id },
    { date_from: COMMS_FROM },
    { date_from: COMMS_FROM, kind: 'email' },
  ],
};
// списки контактов и компаний: метки, начало почты, телефон, прямой номер, ответственный, тег, корзина
const entityLists = (id, user) => [
  { query: MARK, all_pages: true, with_leads: true },
  { query: 'kanareyka', all_pages: true },
  { query: '000-77-33', all_pages: true },
  { ids: [id], all_pages: true, with_leads: true },
  { responsible_user_id: user, all_pages: true },
  { tags: [MARK], all_pages: true },
  { only_deleted: true, all_pages: true, with_leads: true },
  { all_pages: true, with_leads: true },
];

// номера записей Б: сделка, контакт, компания, задача, канареечная воронка и другой её этап, сам Б
const targetsOfB = () => ({
  deal: F.deal.id,
  contact: F.contact.id,
  company: F.company.id,
  task: F.task.id,
  pipeline: F.pipelineId,
  status: db
    .prepare("SELECT id FROM stages WHERE pipeline_id=? AND kind='active' AND id<>? ORDER BY sort_order,id LIMIT 1")
    .pluck()
    .get(F.pipelineId, F.stage.id),
  user: F.userB.id,
});
// ответ инструмента для поиска меток и сравнения: JSON без _links.self и _links.first (эхо строки запроса API v4 и
// адрес самой записи), остальные ссылки остаются и проверяются; не JSON — текст
const withoutEcho = (key, value) => {
  if (key !== '_links' || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { self: _self, first: _first, ...rest } = value;
  return Object.keys(rest).length ? rest : undefined;
};
const plain = r => (r.json === undefined ? r.text : JSON.stringify(r.json, withoutEcho));

// обход MCP: каждый инструмент из TOOLS с каждым набором MCP_ARGS по targets. Набор, где есть номера из swap, ещё раз —
// с этими номерами несуществующими (MISSING_ID): ответ обязан совпасть, иначе по ответу видно, что запись есть.
// leaks — ответы с метками needles, idLeaks — с номерами из among в полях id/*_id/*_ids, notLikeMissing — расхождения
async function mcpSweep(who, needles, { targets, swap, among = foreignIds, writes = true, hiddenPipes = null }) {
  const ghostTargets = { ...targets, ...Object.fromEntries(swap.map(name => [name, MISSING_ID])) };
  const results = [],
    leaks = [],
    idLeaks = [],
    pipeLeaks = [],
    notLikeMissing = [];
  for (const tool of TOOLS) {
    // инструменты загрузки и копирования (SERVER_ONLY) проверяют свои тесты: tests/import-routes.test.js,
    // tests/mcp-import-tools.test.js, tests/mcp-copy-tools.test.js
    if (!CANARY_TOOLS.includes(tool)) continue;
    if (tool.write && !writes) continue;
    const sets = MCP_ARGS[tool.name](targets);
    const ghosts = MCP_ARGS[tool.name](ghostTargets);
    for (const [i, args] of sets.entries()) {
      const label = `${tool.name} ${JSON.stringify(args)}`;
      const r = await mcp(who, tool.name, args);
      results.push({ name: tool.name, label, ...r });
      const text = plain(r);
      const hit = foundIn(text, needles);
      if (hit.length) leaks.push(`${label}: ${hit.join(', ')}`);
      const ids = r.json === undefined ? new Set() : foreignIdsIn(r.json, new Set(), among);
      if (ids.size) idLeaks.push(`${label}: ${[...ids].join(', ')}`);
      const pipes = hiddenPipes && r.json !== undefined ? foreignPipesIn(r.json, hiddenPipes) : new Set();
      if (pipes.size) pipeLeaks.push(`${label}: ${[...pipes].join(', ')}`);
      if (JSON.stringify(ghosts[i]) === JSON.stringify(args)) continue;
      const ghost = await mcp(who, tool.name, ghosts[i]);
      if (ghost.isError !== r.isError || plain(ghost) !== text)
        notLikeMissing.push(`${label}: ${text.slice(0, 160)} / несуществующие: ${plain(ghost).slice(0, 160)}`);
    }
  }
  return { results, leaks, idLeaks, pipeLeaks, notLikeMissing, called: [...new Set(results.map(r => r.name))] };
}
// таблица аргументов покрывает ровно TOOLS: инструмент без строки не обходится молча
const tableGaps = () => [
  ...TOOLS.map(t => t.name)
    .filter(name => CANARY_TOOLS.some(t => t.name === name) && !Object.hasOwn(MCP_ARGS, name))
    .map(name => `нет в MCP_ARGS: ${name}`),
  ...Object.keys(MCP_ARGS)
    .filter(name => !TOOLS.some(t => t.name === name))
    .map(name => `нет в TOOLS: ${name}`),
];
// записи Б, которые трогают инструменты записи, и строки всех таблиц: отказ ничего не меняет
const writeState = () => ({
  deal: db.prepare('SELECT * FROM deals WHERE id=?').get(F.deal.id),
  task: db.prepare('SELECT * FROM tasks WHERE id=?').get(F.task.id),
  rows: countRows(db),
});
// отказ инструмента записи на записи Б — тот же, что на несуществующей: правка, задача и примечание по номеру — 404
// маршрута; новая задача со ссылкой на невидимую запись — 400 маршрута, как со ссылкой на несуществующую (ссылки в
// теле — как у контакта с невидимой компанией)
const WRITE_REFUSAL = {
  move_lead_stage: 'Ошибка: Не найдено или нет доступа',
  complete_task: 'Ошибка: Не найдено или нет доступа',
  add_note: 'Ошибка: Не найдено или нет доступа',
  add_task: 'Ошибка: today CRM ответила 400: Проверьте задачу',
};
// ответы инструментов на записи Б: gets — инструменты, которым по номеру Б положен 404 маршрута; запись — отказ
// WRITE_REFUSAL; refused(r) — другие вызовы, которым можно ответить отказом 400 или 404 маршрута или пустым списком
// (например, с чужой воронкой в аргументах); других ошибок нет (ошибка в аргументах превратила бы проверку утечки в проверку пустоты). Что отказ
// совпадает с отказом на несуществующую запись, проверяет notLikeMissing обхода
// list_communications по номеру чужой записи отвечает, как по несуществующей: «Не найдено или нет доступа»
const LOOKUPS = { list_communications: 'Ошибка: Не найдено или нет доступа' };
const refusalsOf = (result, gets, refused = () => false) => {
  const bad = [];
  for (const r of result.results) {
    if (Object.hasOwn(LOOKUPS, r.name) && r.isError) {
      if (r.text !== LOOKUPS[r.name]) bad.push(`${r.label}: ${r.text.slice(0, 120)}`);
    } else if (gets.includes(r.name)) {
      if (!r.isError || !/^Ошибка: today CRM ответила 404: /.test(r.text))
        bad.push(`${r.label}: ${r.text.slice(0, 120)}`);
    } else if (refused(r)) {
      if (r.isError && !/^Ошибка: today CRM ответила 40[04]: /.test(r.text))
        bad.push(`${r.label}: ${r.text.slice(0, 120)}`);
    } else if (isWrite(r.name)) {
      if (!r.isError || r.text !== WRITE_REFUSAL[r.name]) bad.push(`${r.label}: ${r.text.slice(0, 120)}`);
    } else if (r.isError) bad.push(`${r.label}: ${r.text.slice(0, 160)}`);
  }
  return bad;
};
// контроль отказов записи: те же инструменты на своих записях A проходят — отказ выше из-за видимости, а не из-за
// аргументов или прав. Возвращает инструменты, которые не прошли
async function ownWritesFail(key) {
  const { a, stage } = F;
  const deal = await ok(a, 'POST', '/api/deals', { name: 'Своя сделка для записи MCP', stage_id: stage.id });
  const task = await ok(a, 'POST', '/api/tasks', {
    title: 'Своя задача для записи MCP',
    deal_id: deal.id,
    due_at: new Date().toISOString(),
  });
  const own = MCP_ARGS_OWN({
    ...targetsOfB(),
    deal: deal.id,
    contact: F.ownContact.id,
    company: F.ownCompany.id,
    task: task.id,
  });
  const failed = [];
  for (const [name, sets] of Object.entries(own))
    for (const args of sets) {
      const r = await mcp(key, name, args);
      if (r.isError) failed.push(`${name} ${JSON.stringify(args)}: ${r.text.slice(0, 120)}`);
    }
  return failed;
}
// инструменты записи с аргументами MCP_ARGS: те же наборы, нацеленные на свои записи
const MCP_ARGS_OWN = x => Object.fromEntries(CANARY_TOOLS.filter(t => t.write).map(t => [t.name, MCP_ARGS[t.name](x)]));

test('MCP по адресу: ни один инструмент не отдаёт чужого менеджеру «только свои»', async () => {
  const { a, owner, stage } = F;
  assert.deepEqual(tableGaps(), [], 'таблица MCP_ARGS расходится со списком инструментов');
  // контроль: своя сделка А с меткой — инструмент её находит
  const own = await ok(a, 'POST', '/api/deals', { name: `Сделка ${OWN_KEY_MARK} MCP`, stage_id: stage.id });
  const key = await keyA();
  // у роли все права на данные и отчёты: tools/list — все инструменты, и только те, права которых у роли есть
  const listed = await mcpToolNames(key);
  assert.deepEqual(listed, toolsFor([...MANAGER_RIGHTS, 'api.mcp']), 'tools/list менеджера А');
  // копия воронки — только администратору (права «Воронки, этапы и поля» у менеджера нет): остальные видны все
  assert.equal(listed.length, TOOLS.length - 1, 'менеджеру А видны все инструменты, кроме copy_pipeline');
  assert.ok(!listed.includes('copy_pipeline'));

  const before = writeState();
  const result = await mcpSweep(key, CANARY, {
    targets: targetsOfB(),
    swap: ['deal', 'contact', 'company', 'task'],
  });
  assert.deepEqual(result.leaks, [], 'инструменты MCP отдают менеджеру А метки чужой сделки');
  assert.deepEqual(result.idLeaks, [], 'инструменты MCP отдают менеджеру А номера записей Б');
  assert.deepEqual(result.notLikeMissing, [], 'записи Б отвечают не так, как несуществующие');
  assert.deepEqual(
    refusalsOf(result, ['get_lead', 'get_contact', 'get_company']),
    [],
    'ответы инструментов на записи Б',
  );
  assert.deepEqual(writeState(), before, 'запись по записям Б изменила базу');
  assert.deepEqual(await ownWritesFail(key), [], 'инструменты записи на своих записях А не проходят');
  assert.deepEqual(
    result.called,
    CANARY_TOOLS.map(t => t.name),
    'обойдены все инструменты',
  );
  assert.ok(result.results.length >= 80, `вызовов инструментов: ${result.results.length}`);

  // контроль: своя сделка А находится
  const mine = await mcp(key, 'list_leads', { query: OWN_KEY_MARK, all_pages: true });
  assert.ok(
    mine.json?._embedded.leads.some(lead => lead.id === own.id),
    `list_leads не находит свою сделку А: ${mine.text.slice(0, 200)}`,
  );
  // контроль: тот же обход ключом MCP владельца находит метки и номера Б — обход заметил бы утечку
  const control = await mcpSweep(await keyOf(owner, 'mcp'), CANARY, { targets: targetsOfB(), swap: [], writes: false });
  const seen = name => control.leaks.some(line => line.startsWith(name + ' ') && line.includes(MARK));
  for (const name of ['get_lead', 'get_contact', 'get_company', 'list_leads', 'search', 'list_notes', 'list_tasks'])
    assert.ok(seen(name), `владелец не видит метку через ${name}`);
  assert.ok(control.leaks.length >= 30, `у владельца метки в ${control.leaks.length} ответах`);
  assert.ok(control.idLeaks.length >= 20, `у владельца номера Б в ${control.idLeaks.length} ответах`);
});

test('MCP по адресу: роль с назначенными воронками — ни записей, ни имени, ни этапов чужой воронки', async () => {
  const { owner, p1, pipeSet, stage } = F;
  const rights = [...MANAGER_RIGHTS, 'api.mcp'];
  const viewer = await person({
    name: 'Канарейка: MCP, назначенные воронки',
    rights,
    deal_scope: 'all',
    pipeline_scope: 'assigned',
  });
  await ok(owner, 'PATCH', `/api/users/${viewer.user.id}`, { pipeline_ids: [p1] });
  const key = await keyOf(viewer.cookie, 'mcp');
  assert.deepEqual(await mcpToolNames(key), toolsFor(rights), 'tools/list роли с назначенными воронками');
  // записи Б в назначенной воронке P1 видны по праву: чужие — остальные записи Б
  const among = new Set(
    [...foreignIds].filter(id => ![pipeSet.deal.id, pipeSet.contact.id, pipeSet.company.id].includes(id)),
  );
  const stageName = db.prepare('SELECT name FROM stages WHERE id=?').pluck().get(stage.id);
  db.prepare('UPDATE stages SET name=? WHERE id=?').run(STAGE_MARK, stage.id);
  try {
    const before = writeState();
    // номера воронок и этапов, кроме назначенной P1
    const hiddenPipes = {
      pipes: new Set(db.prepare('SELECT id FROM pipelines WHERE id<>?').pluck().all(p1)),
      stages: new Set(db.prepare('SELECT id FROM stages WHERE pipeline_id<>?').pluck().all(p1)),
    };
    const result = await mcpSweep(key, [...CANARY, PENDING_MARK, P2_NAME, STAGE_MARK], {
      targets: targetsOfB(),
      swap: ['deal', 'contact', 'company', 'task', 'pipeline', 'status'],
      among,
      hiddenPipes,
    });
    assert.deepEqual(result.leaks, [], 'инструменты MCP отдают записи, имя или этапы неназначенной воронки');
    assert.deepEqual(result.idLeaks, [], 'инструменты MCP отдают номера записей Б неназначенной воронки');
    assert.deepEqual(result.pipeLeaks, [], 'инструменты MCP отдают номера неназначенных воронок и их этапов');
    assert.deepEqual(result.notLikeMissing, [], 'записи и воронка Б отвечают не так, как несуществующие');
    assert.deepEqual(
      refusalsOf(
        result,
        ['get_lead', 'get_contact', 'get_company', 'get_pipeline'],
        r =>
          !isWrite(r.name) &&
          [`"pipeline_id":${F.pipelineId}`, `"pipeline_id":[${F.pipelineId}]`].some(part => r.label.includes(part)),
      ),
      [],
      'ответы инструментов на записи и воронку Б',
    );
    assert.deepEqual(writeState(), before, 'запись по записям Б изменила базу');
    assert.deepEqual(
      result.called,
      CANARY_TOOLS.map(t => t.name),
      'обойдены все инструменты',
    );
    // контроль: записи Б в назначенной воронке находятся, справочник воронок — только назначенная
    const found = await mcp(key, 'list_leads', { query: PIPE_MARK, all_pages: true });
    assert.ok(
      found.json?._embedded.leads.some(lead => lead.id === pipeSet.deal.id),
      `list_leads не находит сделку Б в P1: ${found.text.slice(0, 200)}`,
    );
    const pipelines = await mcp(key, 'list_pipelines', {});
    assert.deepEqual(
      pipelines.json._embedded.pipelines.map(p => p.id),
      [p1],
      'list_pipelines — только назначенная воронка',
    );
  } finally {
    db.prepare('UPDATE stages SET name=? WHERE id=?').run(stageName, stage.id);
  }
});
