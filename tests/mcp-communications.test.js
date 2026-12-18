// Звонки и переписка для агента: инструмент list_communications и
// get_lead с with=communications. Только чтение: видимость — как у сделки и заявки «Входящих» (policy.js), без
// see.notes переписки нет, без see.contact_details собеседник и телефоны в тексте — «скрыто». Адрес записи звонка,
// ссылки сервиса и ключ разговора агенту не уходят ни при каких правах.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './access-helpers.mjs';

const t = await startServer('mcp-comms');
const { db, base, call, login, newRole, newUser, newPipeline, newDeal } = t;
const { mcpRequest, mcpTool } = await import('./access-helpers.mjs');
const { TOOLS } = await import('../server/mcp/tools.js');

const NOT_FOUND = 'Ошибка: Не найдено или нет доступа';
const PHONE = '+7 999 111-22-33';
const RECORDING = 'https://rec.example.test/secret-token-4f1.mp3';
const FILE_URL = 'https://files.example.test/token-9a2';
const FILES = JSON.stringify([{ url: FILE_URL, name: `Договор ${PHONE}.pdf`, mime: 'application/pdf', size: 1234 }]);

const pipe = await newPipeline('Воронка звонков MCP');
const adminId = db.prepare("SELECT id FROM users WHERE email='admin@example.test'").pluck().get();
const FULL = ['api.mcp', 'see.notes', 'see.contact_details', 'see.files', 'section.inbox'];
const fullRole = await newRole({ name: 'Менеджер звонков', deal_scope: 'own', rights: FULL });
const maskedRole = await newRole({ name: 'Без контактов', deal_scope: 'own', rights: ['api.mcp', 'see.notes'] });
const noNotesRole = await newRole({ name: 'Без примечаний', deal_scope: 'own', rights: ['api.mcp'] });

async function keyed(roleId) {
  const user = await newUser(roleId);
  const cookie = await login(user.email);
  const made = await call(cookie, 'POST', '/me/keys', { kind: 'mcp', name: 'Агент' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { user, auth: { Authorization: `Bearer ${made.body.token}` } };
}
const tool = (who, name, args) => mcpTool(`${base}/mcp`, who.auth, name, args);
const names = async who => (await mcpRequest(`${base}/mcp`, who.auth, 'tools/list', {})).tools.map(x => x.name);

// данные — позавчера с 09:00 по Москве: период запроса не длиннее 31 дня и считается до «сейчас»
const DAY = 86400000;
const mskDay = ms => new Date(ms + 3 * 3600000).toISOString().slice(0, 10);
const BASE = Date.parse(`${mskDay(Date.now() - 2 * DAY)}T06:00:00Z`);
const unixOf = ms => Math.floor(ms / 1000);
const RECENT = mskDay(BASE - 3 * DAY);
let clock = 0;
// строка переписки; время — по порядку вставки (у каждой строки своя секунда), текстом UTC, как пишет мостик
function addComm(row) {
  clock++;
  const at = new Date(BASE + clock * 1000);
  const created = at.toISOString().slice(0, 19).replace('T', ' ');
  const values = {
    deal_id: null,
    inbox_lead_id: null,
    contact_id: null,
    kind: 'call',
    direction: 'incoming',
    body: '',
    peer: PHONE,
    status: 'answered',
    duration_sec: 42,
    channel: null,
    recording_url: null,
    external_files_json: '[]',
    created_at: created,
    ...row,
  };
  const id = Number(
    db
      .prepare(
        `INSERT INTO deal_communications (deal_id,inbox_lead_id,contact_id,kind,direction,body,peer,status,duration_sec,
          channel,recording_url,external_files_json,created_at,source)
         VALUES (@deal_id,@inbox_lead_id,@contact_id,@kind,@direction,@body,@peer,@status,@duration_sec,@channel,
          @recording_url,@external_files_json,@created_at,'integration')`,
      )
      .run(values).lastInsertRowid,
  );
  return { id, unix: Math.floor(at.getTime() / 1000) };
}
const contact = (name, ownerId) =>
  Number(db.prepare('INSERT INTO contacts (name,owner_id) VALUES (?,?)').run(name, ownerId).lastInsertRowid);
const inboxLead = (status, resolvedBy) =>
  Number(
    db
      .prepare('INSERT INTO inbox_leads (pipeline_id,title,status,resolved_by) VALUES (?,?,?,?)')
      .run(pipe.id, 'Звонок с незнакомого', status, resolvedBy).lastInsertRowid,
  );
const ids = data => data._embedded.communications.map(c => c.id);

test('list_communications по сделке, контакту и периоду, страницами', async () => {
  const me = await keyed(fullRole.id);
  const mine = newDeal('Своя со звонками', pipe.active, me.user.id);
  const foreign = newDeal('Чужая со звонками', pipe.active, adminId);
  const person = contact('Клиент менеджера', me.user.id);
  const calls = [];
  for (let i = 0; i < 5; i++)
    calls.push(
      addComm({
        deal_id: mine,
        contact_id: person,
        kind: i % 2 ? 'message' : 'call',
        channel: i % 2 ? 'telegram' : null,
        body: `Разговор ${i}`,
        recording_url: i === 0 ? RECORDING : null,
        external_files_json: i === 1 ? FILES : '[]',
      }),
    );
  // тот же собеседник в чужой сделке: контакт виден, сделка — нет
  const hidden = addComm({ deal_id: foreign, contact_id: person, body: 'Чужой разговор' });
  // звонок с незнакомого номера ждёт разбора во «Входящих» (видно с разделом «Входящие»), отклонённая чужая — нет
  const pending = inboxLead('pending', null);
  const lost = inboxLead('rejected', adminId);
  const fresh = addComm({ inbox_lead_id: pending, body: 'Новый звонок' });
  addComm({ inbox_lead_id: lost, body: 'Отклонённый чужой' });

  // по сделке: новые сверху, страницами по before_id
  const first = await tool(me, 'list_communications', { lead_id: mine, limit: 2 });
  assert.equal(first.isError, false, first.text);
  assert.deepEqual(ids(first.json), [calls[4].id, calls[3].id]);
  assert.equal(first.json._page.next_before_id, calls[3].id);
  assert.match(first.json._links.next.href, /[?&]cursor=[\w.-]+/);
  const second = await tool(me, 'list_communications', { lead_id: mine, limit: 2, before_id: calls[3].id });
  assert.deepEqual(ids(second.json), [calls[2].id, calls[1].id]);
  const byCursor = await tool(me, 'list_communications', {
    lead_id: mine,
    limit: 2,
    cursor: first.json._page.next_cursor,
  });
  assert.deepEqual(byCursor.json._embedded, second.json._embedded);
  assert.equal(byCursor.json._page.next_before_id, second.json._page.next_before_id);
  const last = await tool(me, 'list_communications', { lead_id: mine, limit: 2, before_id: calls[1].id });
  assert.deepEqual(ids(last.json), [calls[0].id]);
  assert.equal(last.json._page.next_before_id, null);
  assert.equal(last.json._links.next, undefined);

  // строка в виде API v4: время — unix-секунды, адресов сервиса нет
  const all = await tool(me, 'list_communications', { lead_id: mine });
  const byId = new Map(all.json._embedded.communications.map(c => [c.id, c]));
  assert.deepEqual(byId.get(calls[0].id), {
    id: calls[0].id,
    kind: 'call',
    direction: 'incoming',
    channel: null,
    status: 'answered',
    created_at: calls[0].unix,
    duration_sec: 42,
    subject: null,
    text: 'Разговор 0',
    peer: PHONE,
    error: null,
    has_recording: true,
    files: [],
    is_important: false,
    created_by: 0,
    reply_to_id: null,
    seen_at: null,
    integration_name: null,
    lead_id: mine,
    unsorted_id: null,
    contact_id: person,
  });
  assert.deepEqual(byId.get(calls[1].id).files, [
    { name: `Договор ${PHONE}.pdf`, mime: 'application/pdf', size: 1234 },
  ]);
  assert.equal(byId.get(calls[1].id).has_recording, false);
  assert.ok(!all.text.includes('https://'), all.text);
  for (const key of ['recording_url', 'external_files', 'external_files_json', 'thread', 'conv_key', 'url'])
    assert.ok(!all.text.includes(`"${key}"`), key);

  // тот же ответ, что у маршрута тем же ключом
  const direct = await call('', 'GET', `/v4/today/communications?filter[lead_id]=${mine}`, null, me.auth);
  assert.equal(direct.status, 200);
  assert.deepEqual(all.json, direct.body);

  // по контакту: только видимые сделки и заявки; страницами
  const byContact = await tool(me, 'list_communications', { contact_id: person, limit: 3 });
  assert.deepEqual(ids(byContact.json), [calls[4].id, calls[3].id, calls[2].id]);
  const contactNext = await tool(me, 'list_communications', {
    contact_id: person,
    limit: 3,
    before_id: byContact.json._page.next_before_id,
  });
  assert.deepEqual(ids(contactNext.json), [calls[1].id, calls[0].id]);
  assert.equal(contactNext.json._page.next_before_id, null);

  // за период: свои сделки и ждущая заявка, чужого нет; kind и date_to сужают
  const from = calls[0].unix;
  const period = await tool(me, 'list_communications', { date_from: from });
  assert.deepEqual(ids(period.json), [fresh.id, ...calls.map(c => c.id).reverse()]);
  assert.ok(!ids(period.json).includes(hidden.id));
  assert.equal(period.json._embedded.communications[0].unsorted_id, pending);
  assert.equal(period.json._embedded.communications[0].lead_id, null);
  const paged = await tool(me, 'list_communications', { date_from: from, limit: 4 });
  const rest = await tool(me, 'list_communications', {
    date_from: from,
    limit: 4,
    cursor: paged.json._page.next_cursor,
  });
  assert.deepEqual([...ids(paged.json), ...ids(rest.json)], ids(period.json));
  // за период номера строки-курсора в ответе нет: только непрозрачный cursor
  assert.equal(paged.json._page.next_before_id, null);
  assert.ok(!Object.hasOwn(paged.json._page, 'next_before_at'));
  assert.match(paged.json._links.next.href, /[?&]cursor=/);
  assert.doesNotMatch(paged.json._links.next.href, /before_(id|at)=/);
  // по контакту тот же cursor тоже работает
  const contactCursor = await tool(me, 'list_communications', {
    contact_id: person,
    limit: 3,
    cursor: byContact.json._page.next_cursor,
  });
  assert.deepEqual(ids(contactCursor.json), [calls[1].id, calls[0].id]);
  const onlyCalls = await tool(me, 'list_communications', { date_from: from, kind: 'call' });
  assert.ok(onlyCalls.json._embedded.communications.every(c => c.kind === 'call'));
  assert.deepEqual(ids(onlyCalls.json), [fresh.id, calls[4].id, calls[2].id, calls[0].id]);
  const upTo = await tool(me, 'list_communications', { date_from: from, date_to: calls[1].unix });
  assert.deepEqual(ids(upTo.json), [calls[1].id, calls[0].id]);
  // дата по Москве строкой: date_to — начало дня, сам день не входит
  const byDay = await tool(me, 'list_communications', { date_from: mskDay(BASE), date_to: mskDay(BASE + DAY) });
  assert.deepEqual(ids(byDay.json), ids(period.json));
  const sameDay = await tool(me, 'list_communications', { date_from: mskDay(BASE), date_to: mskDay(BASE) });
  assert.equal(sameDay.json.empty, true);
  const before = await tool(me, 'list_communications', {
    date_from: mskDay(BASE - 20 * DAY),
    date_to: mskDay(BASE - 10 * DAY),
  });
  assert.equal(before.json.empty, true);

  // по заявке «Входящих»
  const unsorted = await tool(me, 'list_communications', { unsorted_id: pending });
  assert.deepEqual(ids(unsorted.json), [fresh.id]);
});

test('чужая и несуществующая запись — «Не найдено или нет доступа»; без раздела «Входящие» заявок нет', async () => {
  const me = await keyed(fullRole.id);
  const foreign = newDeal('Чужая для агента', pipe.active, adminId);
  addComm({ deal_id: foreign, body: 'Секрет' });
  const stranger = contact('Чужой клиент', adminId);
  addComm({ deal_id: foreign, contact_id: stranger, body: 'Секрет контакта' });
  const lost = inboxLead('rejected', adminId);
  addComm({ inbox_lead_id: lost, body: 'Секрет заявки' });
  for (const args of [
    { lead_id: foreign },
    { lead_id: 999999 },
    { contact_id: stranger },
    { contact_id: 999999 },
    { unsorted_id: lost },
    { unsorted_id: 999999 },
  ]) {
    const r = await tool(me, 'list_communications', args);
    assert.deepEqual([r.isError, r.text], [true, NOT_FOUND], JSON.stringify(args));
  }
  const masked = await keyed(maskedRole.id);
  const pending = inboxLead('pending', null);
  addComm({ inbox_lead_id: pending, body: 'Ждёт разбора' });
  const refused = await tool(masked, 'list_communications', { unsorted_id: pending });
  assert.deepEqual([refused.isError, refused.text], [true, NOT_FOUND]);
  const period = await tool(masked, 'list_communications', { date_from: RECENT });
  assert.ok(!period.text.includes('Ждёт разбора') && !period.text.includes('Секрет'), period.text);
  // before_id чужой записи не сдвигает страницу по её времени
  const foreignRow = addComm({ deal_id: foreign, body: 'Курсор' });
  const cursor = await tool(me, 'list_communications', { date_from: RECENT, before_id: foreignRow.id });
  assert.equal(cursor.isError, true);
  assert.match(cursor.text, /before_id/);
  // cursor подделать нельзя: чужая подпись, правка, мусор и курсор другого отбора — 400
  const own = newDeal('Своя для курсора', pipe.active, me.user.id);
  for (let i = 0; i < 3; i++) addComm({ deal_id: own, body: `Курсорная ${i}` });
  const page = await tool(me, 'list_communications', { date_from: RECENT, limit: 1 });
  const real = page.json._page.next_cursor;
  assert.equal(typeof real, 'string');
  const flip = s => s.slice(0, 5) + (s[5] === 'A' ? 'B' : 'A') + s.slice(6);
  const forged = [
    flip(real),
    real.slice(0, -2) + (real.endsWith('AA') ? 'BB' : 'AA'),
    Buffer.from(JSON.stringify({ id: foreignRow.id, at: '2099-01-01 00:00:00' })).toString('base64url'),
    'мусор',
  ];
  for (const bad of forged) {
    const r = await tool(me, 'list_communications', { date_from: RECENT, cursor: bad });
    assert.deepEqual([r.isError, /cursor/.test(r.text)], [true, true], `${bad}: ${r.text}`);
    const direct = await call(
      '',
      'GET',
      `/v4/today/communications?filter[created_at][from]=${unixOf(BASE - 3 * DAY)}&cursor=${encodeURIComponent(bad)}`,
      null,
      me.auth,
    );
    assert.equal(direct.status, 400, bad);
  }
  const otherMode = await tool(me, 'list_communications', { lead_id: own, cursor: real });
  assert.equal(otherMode.isError, true);
  assert.match(otherMode.text, /cursor/);
  const both = await tool(me, 'list_communications', { date_from: RECENT, cursor: real, before_id: foreignRow.id });
  assert.equal(both.isError, true);

  // ошибки в аргументах — понятным текстом, без запроса наугад
  const two = await tool(me, 'list_communications', { lead_id: foreign, contact_id: stranger });
  assert.match(two.text, /^Ошибка: .*lead_id, contact_id или unsorted_id/);
  const none = await tool(me, 'list_communications', {});
  assert.match(none.text, /^Ошибка: .*date_from/);
});

test('за период — не длиннее 31 дня; по одной записи — без предела', async () => {
  const me = await keyed(fullRole.id);
  const mine = newDeal('Старая переписка', pipe.active, me.user.id);
  const old = addComm({ deal_id: mine, body: 'Давний звонок', created_at: '2020-01-05 10:00:00' });
  const long = await tool(me, 'list_communications', { date_from: mskDay(Date.now() - 40 * DAY) });
  assert.equal(long.isError, true);
  assert.match(long.text, /не длиннее 31 дня/);
  const wide = await tool(me, 'list_communications', { date_from: '2020-01-01', date_to: '2020-02-02' });
  assert.match(wide.text, /не длиннее 31 дня/);
  const month = await tool(me, 'list_communications', { date_from: '2020-01-01', date_to: '2020-02-01' });
  assert.equal(month.isError, false, month.text);
  assert.deepEqual(ids(month.json), [old.id]);
  const reversed = await tool(me, 'list_communications', { date_from: '2020-02-01', date_to: '2020-01-01' });
  assert.equal(reversed.isError, true);
  const byLead = await tool(me, 'list_communications', { lead_id: mine, date_from: '2019-01-01' });
  assert.deepEqual(ids(byLead.json), [old.id]);
});

// перебор за период ограничен: у «только свои» чужие строки периода читаются, но не больше COMMS_SCAN
// за запрос. Не набралась страница — ответ с найденным (бывает и пусто) и курсором последней прочитанной строки
test('за период: не больше 5000 прочитанных строк за запрос, дальше — курсор; свои строки за чужими находятся', async () => {
  const { COMMS_SCAN, scanStats } = await import('../server/comms/list.js');
  assert.equal(COMMS_SCAN, 5000);
  const me = await keyed(fullRole.id);
  const mine = newDeal('Своя среди чужих', pipe.active, me.user.id);
  const foreign = newDeal('Чужая шумная', pipe.active, adminId);
  const t0 = BASE - DAY / 2;
  const at = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const own = [1, 2, 3].map(i =>
    addComm({ deal_id: mine, kind: 'email', body: `Своё ${i}`, created_at: at(t0 + i * 1000) }),
  );
  const insert = db.prepare(
    "INSERT INTO deal_communications (deal_id,kind,direction,body,created_at) VALUES (?,'email','incoming','шум',?)",
  );
  db.transaction(() => {
    for (let i = 0; i < 12000; i++) insert.run(foreign, at(t0 + 10000 + i * 1000));
  })();
  const range = { date_from: unixOf(t0), date_to: unixOf(t0 + 13000 * 1000), kind: 'email' };
  const found = [],
    scanned = [];
  let cursor = {},
    pages = 0;
  for (;;) {
    const r = await tool(me, 'list_communications', { ...range, limit: 100, ...cursor });
    assert.equal(r.isError, false, r.text);
    pages++;
    scanned.push(scanStats.last);
    if (r.json.empty) break;
    found.push(...ids(r.json));
    if (pages === 1) assert.deepEqual(ids(r.json), [], 'первая страница — одни чужие строки');
    if (pages === 1) {
      // курсор, на котором чтение упёрлось в предел, стоит на чужой строке: её номера и времени в нём не видно
      const stop = db
        .prepare(
          'SELECT id,created_at FROM deal_communications WHERE deal_id=? ORDER BY created_at DESC,id DESC LIMIT 1 OFFSET ?',
        )
        .get(foreign, COMMS_SCAN - 1);
      const next = r.json._page.next_cursor;
      assert.equal(r.json._page.next_before_id, null);
      const plain = [next, ...next.split('.').map(part => Buffer.from(part, 'base64url').toString('latin1'))];
      const stopUnix = String(unixOf(Date.parse(stop.created_at.replace(' ', 'T') + 'Z')));
      for (const text of plain)
        for (const secret of [String(stop.id), stop.created_at, stopUnix])
          assert.ok(!text.includes(secret), `в курсоре видно ${secret}`);
      assert.ok(!r.text.includes(`"${stop.id}"`) && !r.text.includes(`:${stop.id},`), 'номер чужой строки в ответе');
    }
    if (r.json._page.next_cursor == null) break;
    cursor = { cursor: r.json._page.next_cursor };
    assert.ok(pages < 10, 'курсор не двигается');
  }
  assert.deepEqual(found, own.map(c => c.id).reverse());
  assert.ok(pages >= 3, `страниц: ${pages}`);
  assert.ok(Math.max(...scanned) <= COMMS_SCAN, `прочитано строк: ${scanned.join(', ')}`);
  // страница набралась раньше предела — чтение останавливается на ней
  const admin = await call(t.owner, 'POST', '/me/keys', { kind: 'mcp', name: 'Владелец' });
  const owner = { auth: { Authorization: `Bearer ${admin.body.token}` } };
  const page = await tool(owner, 'list_communications', { ...range, limit: 10 });
  assert.equal(page.json._embedded.communications.length, 10);
  assert.ok(scanStats.last <= 11, `прочитано строк: ${scanStats.last}`);
  const after = await tool(owner, 'list_communications', { ...range, limit: 10, cursor: page.json._page.next_cursor });
  const both = await tool(owner, 'list_communications', { ...range, limit: 20 });
  assert.deepEqual([...ids(page.json), ...ids(after.json)], ids(both.json));
});

test('без see.contact_details peer скрыт, recording_url нет; без see.files файлов нет', async () => {
  const masked = await keyed(maskedRole.id);
  const mine = newDeal('Своя без контактов', pipe.active, masked.user.id);
  const row = addComm({
    deal_id: mine,
    body: `Перезвоните на ${PHONE}`,
    recording_url: RECORDING,
    external_files_json: FILES,
  });
  const r = await tool(masked, 'list_communications', { lead_id: mine });
  assert.equal(r.isError, false, r.text);
  const [item] = r.json._embedded.communications;
  assert.equal(item.id, row.id);
  assert.equal(item.peer, 'скрыто');
  assert.equal(item.text, 'Перезвоните на скрыто');
  assert.equal(item.has_recording, true);
  assert.deepEqual(item.files, []);
  assert.ok(!r.text.includes('999') && !r.text.includes('https://') && !r.text.includes('recording_url'), r.text);
  const lead = await tool(masked, 'get_lead', { lead_id: mine, with: ['communications'] });
  assert.equal(lead.json._embedded.communications[0].peer, 'скрыто');
  assert.ok(!lead.text.includes('999') && !lead.text.includes('https://'), lead.text);
});

test('get_lead with=communications: последние 30, как лента карточки, и курсор дальше', async () => {
  const me = await keyed(fullRole.id);
  const mine = newDeal('Длинная переписка', pipe.active, me.user.id);
  const made = [];
  for (let i = 0; i < 33; i++)
    made.push(addComm({ deal_id: mine, kind: 'message', channel: 'whatsapp', direction: 'outgoing', body: `№${i}` }));
  const lead = await tool(me, 'get_lead', { lead_id: mine, with: ['communications', 'contacts'] });
  assert.equal(lead.isError, false, lead.text);
  const shown = lead.json._embedded.communications;
  assert.equal(shown.length, 30);
  assert.deepEqual(
    shown.map(c => c.id),
    made
      .map(c => c.id)
      .reverse()
      .slice(0, 30),
  );
  assert.equal(lead.json.communications_next_before_id, made[3].id);
  // строки — те же, что у list_communications
  const page = await tool(me, 'list_communications', { lead_id: mine, limit: 30 });
  assert.deepEqual(shown, page.json._embedded.communications);
  const rest = await tool(me, 'list_communications', {
    lead_id: mine,
    before_id: lead.json.communications_next_before_id,
  });
  assert.deepEqual(ids(rest.json), [made[2].id, made[1].id, made[0].id]);
  // без with — переписки нет, и в списке сделок она не собирается
  const plain = await tool(me, 'get_lead', { lead_id: mine });
  assert.equal(plain.json._embedded.communications, undefined);
  assert.ok(!Object.hasOwn(plain.json, 'communications_next_before_id'));
  const list = await tool(me, 'list_leads', { ids: [mine], with: ['communications'] });
  assert.equal(list.json._embedded.leads[0]._embedded.communications, undefined);

  // без see.notes: list_communications не предлагается и отказывает правом маршрута, в сделке переписка пуста
  const blind = await keyed(noNotesRole.id);
  const own = newDeal('Своя без примечаний', pipe.active, blind.user.id);
  addComm({ deal_id: own, body: 'Не для этой роли' });
  assert.ok(!(await names(blind)).includes('list_communications'));
  assert.ok((await names(me)).includes('list_communications'));
  const refused = await tool(blind, 'list_communications', { lead_id: own });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^Ошибка: today CRM ответила 403: /);
  const card = await tool(blind, 'get_lead', { lead_id: own, with: ['communications'] });
  assert.deepEqual(card.json._embedded.communications, []);
  assert.equal(card.json.communications_next_before_id, null);
  assert.ok(!card.text.includes('Не для этой роли'));
});

test('list_communications — только чтение: инструмент помечен readOnly, звонить и писать агент не может', () => {
  const found = TOOLS.find(x => x.name === 'list_communications');
  assert.ok(found);
  assert.equal(found.write, false);
  assert.deepEqual(found.routes, ['GET /api/v4/today/communications']);
  assert.ok(!TOOLS.some(x => x.routes.some(r => /communications/.test(r) && !r.startsWith('GET '))));
});
