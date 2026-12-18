// Выгрузка сделок CSV на большой базе (скорость): строка файла берёт только свои 11 полей, без
// счётчиков задач, своих полей и переписки полной карточки (dealSelect) — 284 с на 200 000 сделок. Файл тот же, что
// у прежнего запроса (oldCsv ниже): у администратора и у менеджера «только свои» с «только своими» контактами.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FIELDS = [
  'id',
  'name',
  'stage_name',
  'loss_reason',
  'price',
  'company_name',
  'contact_name',
  'owner_name',
  'source',
  'tags',
  'description',
];

test('выгрузка сделок CSV: тот же файл, что у прежнего запроса', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-csv-speed-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '1300', '--pipelines', '2', '--users', '10'],
    { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
  );
  process.env.DATABASE_PATH = path;
  process.env.UPLOAD_DIR = join(dir, 'uploads');
  process.env.NODE_ENV = 'test';
  const { app, db, dealSelect, dealSelectParams } = await import('../server/core.js').then(async core => ({
    ...core,
    app: (await import('../server/index.js')).app,
  }));
  const { quoteCsvCell } = await import('../server/csv.js');
  // в описании — кавычки, запятые и перевод строки; часть сделок в корзине; у части нет контакта и компании
  db.prepare('UPDATE deals SET description=\'Сказал: "перезвонить", потом\nещё\' WHERE id % 7 = 0').run();
  db.prepare("UPDATE deals SET deleted_at=datetime('now') WHERE id % 11 = 0").run();
  db.prepare('UPDATE deals SET contact_id=NULL, company_id=NULL WHERE id % 13 = 0').run();
  db.prepare("UPDATE contacts SET deleted_at=datetime('now') WHERE id % 17 = 0").run();
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    let compared = 0;
    for (const email of ['load01@load.test', 'load08@load.test']) {
      const r = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'load-test-only' }),
      });
      const cookie = r.headers.get('set-cookie').split(';')[0];
      const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      // «только свои» — по роли (прежних столбцов прав больше нет)
      const own = db.prepare('SELECT deal_scope FROM roles WHERE id=?').pluck().get(user.role_id) === 'own' ? 1 : 0;
      const rows = db
        .prepare(`${dealSelect({ user })} WHERE d.deleted_at IS NULL AND (@own=0 OR d.owner_id=@me) ORDER BY d.id`)
        .all({ own, me: user.id, ...dealSelectParams({ user }) });
      const bom = '\uFEFF';
      const want =
        bom + [FIELDS.join(','), ...rows.map(row => FIELDS.map(f => quoteCsvCell(row[f])).join(','))].join('\r\n');
      // байты как есть: text() съел бы метку BOM в начале файла
      const got = Buffer.from(
        await (await fetch(base + '/export/deals.csv', { headers: { Cookie: cookie } })).arrayBuffer(),
      ).toString('utf8');
      assert.equal(got, want, email);
      compared += rows.length;
    }
    assert.ok(compared > 1000, 'выгрузка должна содержать сделки');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
