// Сценарий «таргет-лист» через MCP: вымышленная таблица по образцу загрузки 03.12 — два листа
// (воронки «Партнёры» и «Мероприятие»), зелёные строки → этап «нашла тг», тег, контакт дописан. 500 + 500 строк, повтор
// ничего не меняет. Настоящих данных нет.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpTool, startServer } from './access-helpers.mjs';

process.env.IMPORT_WAIT_COMPUTE_MS = '60000';
process.env.IMPORT_WAIT_APPLY_MS = '60000';
const t = await startServer('import-scenario');
const { db, base, call, login, newRole, newUser } = t;
const url = base + '/mcp';
const N = 1000;

const manager = await newUser(
  (
    await newRole({
      rights: [
        'api.mcp',
        'deals.import',
        'deals.edit',
        'contacts.edit',
        'contacts.create',
        'contacts.import',
        'see.contact_details',
        'settings.pipelines',
      ],
      deal_scope: 'all',
    })
  ).id,
);
const made = await call(await login(manager.email), 'POST', '/me/keys', { kind: 'mcp', name: 'Агент' });
const h = { Authorization: `Bearer ${made.body.token}` };
const tool = (name, args) => mcpTool(url, h, name, args);

const field = (e, n) =>
  Number(
    db
      .prepare("INSERT INTO custom_fields (entity_type,name,field_type,options_json) VALUES (?,?,'text','[]')")
      .run(e, n).lastInsertRowid,
  );
const tgField = field('contact', 'tg');
const pipe = name => {
  const pid = Number(db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,9)').run(name).lastInsertRowid);
  [
    ['найти тг', 'active'],
    ['Пишем', 'active'],
    ['Успешно реализовано', 'won'],
    ['Закрыто и не реализовано', 'lost'],
  ].forEach(([n, k], i) =>
    db
      .prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)')
      .run(pid, n, '#abcdef', i, k),
  );
  return pid;
};
const P1 = pipe('Партнёры'),
  P2 = pipe('Мероприятие');
const stage = pid => db.prepare("SELECT id FROM stages WHERE pipeline_id=? AND name='найти тг'").pluck().get(pid);
const ids = [];
db.transaction(() => {
  for (let i = 0; i < N; i++) {
    const c = Number(
      db.prepare('INSERT INTO contacts (name,owner_id) VALUES (?,?)').run(`Человек Фамилия${i}`, manager.id)
        .lastInsertRowid,
    );
    const row = { name: `Человек Фамилия${i}`, d1: 0, d2: 0 };
    for (const [k, pid] of [
      ['d1', P1],
      ['d2', P2],
    ]) {
      row[k] = Number(
        db
          .prepare('INSERT INTO deals (name,stage_id,contact_id,owner_id) VALUES (?,?,?,?)')
          .run(`Компания${i} — Человек Фамилия${i} (${k})`, stage(pid), c, manager.id).lastInsertRowid,
      );
    }
    ids.push(row);
  }
})();
const table = ids.map((r, i) => [
  r.name,
  String(r.d1),
  String(r.d2),
  i % 2 ? `@person_${i}` : '',
  i % 3 ? `8916${String(1000000 + i)}` : '',
]);
const COLUMNS = ['Имя', 'Сделка в воронке 1', 'Сделка в воронке 2', 'Telegram', 'WhatsApp'];
const SETTINGS = {
  find: { deal_id: ['Сделка в воронке 1', 'Сделка в воронке 2'], pipelines: ['Партнёры', 'Мероприятие'] },
  check_name: 'Имя',
  stage: 'нашла тг',
  create_stage_after: 'найти тг',
  add_tags: ['up_3дек'],
  contact: { fill: { phone: 'WhatsApp', 'field:tg': 'Telegram' } },
};
const counts = () =>
  Object.fromEntries(
    ['deals', 'activity', 'entity_activity', 'deal_stage_history', 'custom_field_values', 'stages', 'contacts'].map(
      n => [n, db.prepare(`SELECT COUNT(*) FROM ${n}`).pluck().get()],
    ),
  );

async function upload() {
  const a = await tool('import_preview', {
    kind: 'update_deals',
    settings: SETTINGS,
    columns: COLUMNS,
    rows: table.slice(0, 500),
  });
  assert.equal(a.isError, false, a.text);
  const id = a.json.plan_id;
  const b = await tool('import_preview', { plan_id: id, columns: COLUMNS, rows: table.slice(500) });
  assert.equal(b.isError, false, b.text.slice(0, 300));
  assert.equal(b.json.rows, N);
  const plan = await tool('import_preview', { plan_id: id, done: true });
  assert.equal(plan.isError, false, plan.text);
  return { id, plan: plan.json };
}

test('таргет-лист через MCP: 500 + 500 строк, две воронки, повтор ничего не меняет', async () => {
  const before = counts();
  const { id, plan } = await upload();
  assert.equal(plan.status, 'ready', JSON.stringify(plan.problems));
  assert.equal(plan.summary.переведено, 2 * N);
  assert.equal(plan.summary['тег поставлен'], 2 * N);
  assert.deepEqual(counts(), before, 'план ничего не пишет');
  assert.ok(plan.samples.строки.length <= 20);
  const applied = await tool('import_apply', { plan_id: id });
  assert.equal(applied.isError, false, applied.text);
  assert.equal(applied.json.status, 'applied');
  assert.deepEqual(applied.json.result.summary['этапы созданы'].length, 2);
  assert.equal(
    db
      .prepare(
        "SELECT COUNT(*) FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.name='нашла тг' AND d.tags='up_3дек'",
      )
      .pluck()
      .get(),
    2 * N,
  );
  assert.equal(db.prepare('SELECT COUNT(*) FROM custom_field_values WHERE field_id=?').pluck().get(tgField), N / 2);
  const phones = db.prepare("SELECT COUNT(*) FROM contacts WHERE phone<>''").pluck().get();
  assert.equal(phones, N - Math.ceil(N / 3));
  const feed = db.prepare("SELECT via,user_id FROM activity WHERE event='Этап изменён: нашла тг' LIMIT 1").get();
  assert.deepEqual(feed, { via: 'mcp', user_id: manager.id });

  // повтор: тот же файл новым планом — ничего не изменилось
  const mid = counts();
  const again = await upload();
  assert.equal(again.plan.summary.переведено, 0);
  assert.equal(again.plan.summary['уже на этапе'], 2 * N);
  assert.equal(again.plan.summary['тег поставлен'], 0);
  assert.equal(again.plan.summary['полей контакта дописано'], 0);
  const second = await tool('import_apply', { plan_id: again.id });
  assert.equal(second.json.status, 'applied');
  assert.deepEqual(counts(), mid);
});
