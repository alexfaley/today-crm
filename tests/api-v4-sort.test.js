// Сортировка списка сделок API v4 (order[…]) как на экране «Сделки»: order[contact]
// и order[company] отвечали 500 «no such column: contact_name» — выражения порядка экрана ссылаются на столбцы, которых
// не было в выборке API. Имя контакта и компании в порядке — как его видит роль: удалённой записи нет, имя-телефон
// без see.contact_details — «скрыто» (searchNameSql), поэтому порядок не выдаёт скрытое
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, mcpTool } from './access-helpers.mjs';

const t = await startServer('v4-sort');
const { db, base, call, login, newRole, newUser, newPipeline, newDeal } = t;

const ALL = ['api.mcp', 'api.personal', 'see.contact_details', 'see.files', 'see.notes'];
const fullRole = await newRole({ name: 'Сортировка: всё', deal_scope: 'all', rights: ALL });
const maskedRole = await newRole({
  name: 'Сортировка: без контактных данных',
  deal_scope: 'all',
  rights: ALL.filter(code => code !== 'see.contact_details'),
});
const ownRole = await newRole({ name: 'Сортировка: только свои', deal_scope: 'own', rights: ALL });

async function keys(roleId) {
  const user = await newUser(roleId);
  const cookie = await login(user.email);
  const issue = async kind => {
    const made = await call(cookie, 'POST', '/me/keys', { kind, name: `Сортировка ${kind}` });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.token;
  };
  return { user, api: await issue('personal'), mcp: await issue('mcp') };
}
const full = await keys(fullRole.id);
const masked = await keys(maskedRole.id);
const own = await keys(ownRole.id);

const pipe = await newPipeline('Воронка сортировки');
const contact = name => Number(db.prepare('INSERT INTO contacts (name) VALUES (?)').run(name).lastInsertRowid);
const company = name => Number(db.prepare('INSERT INTO companies (name) VALUES (?)').run(name).lastInsertRowid);
function deal(name, { contactId = null, companyId = null, ownerId = full.user.id } = {}) {
  const id = newDeal(name, pipe.active, ownerId);
  db.prepare('UPDATE deals SET contact_id=?, company_id=? WHERE id=?').run(contactId, companyId, id);
  return id;
}
// имена — телефоны: без see.contact_details оба «скрыто», порядок между ними не должен зависеть от цифр
const dYana = deal('Сделка Я', { contactId: contact('Яна'), companyId: company('Альфа') });
const dBoris = deal('Сделка Б', { contactId: contact('Борис'), companyId: company('Вега') });
const dEmpty = deal('Сделка без контакта');
const goneContact = contact('Аарон удалён');
const goneCompany = company('Аaa удалена');
db.prepare("UPDATE contacts SET deleted_at='2026-12-01 00:00:00' WHERE id=?").run(goneContact);
db.prepare("UPDATE companies SET deleted_at='2026-12-01 00:00:00' WHERE id=?").run(goneCompany);
const dGone = deal('Сделка с удалёнными', { contactId: goneContact, companyId: goneCompany });
const dPhone1 = deal('Сделка тел 1', {
  contactId: contact('+7 900 000-00-01'),
  companyId: company('+7 900 000-00-01'),
});
const dPhone9 = deal('Сделка тел 9', {
  contactId: contact('+7 100 000-00-09'),
  companyId: company('+7 100 000-00-09'),
});
const dOther = deal('Чужая', { contactId: contact('Абрам'), companyId: company('Аист'), ownerId: full.user.id });
const mine = deal('Своя', { contactId: contact('Ян'), companyId: company('Бета'), ownerId: own.user.id });
const ours = [dYana, dBoris, dEmpty, dGone, dPhone1, dPhone9, dOther, mine];
// одинаковое время изменения: хвост порядка (d.updated_at DESC, d.id DESC) — по номеру
db.prepare("UPDATE deals SET updated_at='2026-12-02 10:00:00' WHERE id IN (SELECT value FROM json_each(?))").run(
  JSON.stringify(ours),
);

async function leads(token, query) {
  const response = await fetch(`${base}/v4/leads?filter[pipeline_id][]=${pipe.id}&limit=50&${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await response.text();
  assert.equal(response.status, 200, `${query}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
const idsOf = body => body._embedded.leads.map(l => l.id);
const byIdDesc = list => [...list].sort((a, b) => b - a);

test('order[contact] и order[company]: 200, порядок по имени, пустые и удалённые — в конце', async () => {
  // «+7 1…» и «+7 9…» — цифры раньше букв (ru_sort_key)
  assert.deepEqual(idsOf(await leads(full.api, 'order[contact]=asc')), [
    dPhone9,
    dPhone1,
    dOther,
    dBoris,
    mine,
    dYana,
    ...byIdDesc([dEmpty, dGone]),
  ]);
  assert.deepEqual(idsOf(await leads(full.api, 'order[contact]=desc')), [
    dYana,
    mine,
    dBoris,
    dOther,
    dPhone1,
    dPhone9,
    ...byIdDesc([dEmpty, dGone]),
  ]);
  assert.deepEqual(idsOf(await leads(full.api, 'order[company]=asc')), [
    dPhone9,
    dPhone1,
    dOther,
    dYana,
    mine,
    dBoris,
    ...byIdDesc([dEmpty, dGone]),
  ]);
});

test('без see.contact_details имена-телефоны сортируются как «скрыто»: порядок между ними не выдаёт цифры', async () => {
  const asc = idsOf(await leads(masked.api, 'order[contact]=asc'));
  const desc = idsOf(await leads(masked.api, 'order[contact]=desc'));
  // оба «скрыто»: между собой — по хвосту (номер по убыванию) в обоих направлениях
  const phones = list => list.filter(id => id === dPhone1 || id === dPhone9);
  assert.deepEqual(phones(asc), byIdDesc([dPhone1, dPhone9]));
  assert.deepEqual(phones(desc), byIdDesc([dPhone1, dPhone9]));
  assert.deepEqual(phones(idsOf(await leads(masked.api, 'order[company]=asc'))), byIdDesc([dPhone1, dPhone9]));
});

test('«только свои»: в порядке только свои сделки', async () => {
  for (const key of ['contact', 'company'])
    assert.deepEqual(idsOf(await leads(own.api, `order[${key}]=asc`)), [mine], key);
});

test('остальные сортировки экрана отвечают 200; ответ сделки тот же при любой сортировке', async () => {
  const plain = new Map((await leads(full.api, 'order[id]=asc'))._embedded.leads.map(l => [l.id, l]));
  for (const key of [
    'id',
    'created_at',
    'updated_at',
    'price',
    'name',
    'status_id',
    'pipeline_id',
    'responsible_user_id',
    'source',
    'loss_reason',
    'tags',
    'contact',
    'company',
    // не сортировка: ключи прототипа объекта — порядок по номеру
    'constructor',
    'toString',
    'nope',
  ])
    for (const dir of ['asc', 'desc']) {
      const body = await leads(full.api, `order[${key}]=${dir}`);
      assert.equal(body._embedded.leads.length, ours.length, `${key} ${dir}`);
      for (const lead of body._embedded.leads) assert.deepEqual(lead, plain.get(lead.id), `${key} ${dir} ${lead.id}`);
    }
});

test('MCP list_leads order_by contact и company — тот же порядок, что /api/v4/leads', async () => {
  for (const key of ['contact', 'company'])
    for (const order of ['asc', 'desc']) {
      const viaMcp = await mcpTool(`${base}/mcp`, { Authorization: `Bearer ${full.mcp}` }, 'list_leads', {
        pipeline_id: pipe.id,
        limit: 50,
        order_by: key,
        order,
      });
      assert.equal(viaMcp.isError, false, viaMcp.text);
      assert.deepEqual(
        viaMcp.json._embedded.leads.map(l => l.id),
        idsOf(await leads(full.api, `order[${key}]=${order}`)),
        `${key} ${order}`,
      );
    }
});
