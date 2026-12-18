// Карточка сделки на большой базе (скорость): ни один запрос карточки не перебирает всю таблицу сделок.
// «Другие сделки» (той же компании или с общим контактом) — по индексам компании и связей контактов; список тот же,
// что у прежнего запроса (oldRelated ниже), у администратора и у менеджера «только свои».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// прежний запрос «других сделок» (прежний запрос)
const oldRelated = (db, user, deal) =>
  db
    .prepare(
      `SELECT d.id FROM deals d WHERE d.deleted_at IS NULL AND d.id<>@id AND ((@company IS NOT NULL AND d.company_id=@company) OR EXISTS(SELECT 1 FROM deal_contacts candidate JOIN deal_contacts linked ON linked.contact_id=candidate.contact_id WHERE candidate.deal_id=d.id AND linked.deal_id=@id)) AND (@own=0 OR d.owner_id=@me) ORDER BY d.updated_at DESC,d.id DESC`,
    )
    .pluck()
    .all({
      id: deal.id,
      company: deal.company_id,
      own: user.deal_scope === 'own' ? 1 : 0,
      me: user.id,
    });

test('карточка сделки: без перебора сделок, «Другие сделки» те же', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-deal-card-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '900', '--pipelines', '2', '--users', '12', '--companies', '60'],
    { env: { ...process.env, NODE_ENV: 'test' }, stdio: 'pipe' },
  );
  process.env.DATABASE_PATH = path;
  process.env.UPLOAD_DIR = join(dir, 'uploads');
  process.env.NODE_ENV = 'test';
  const { app, db } = await import('../server/index.js');
  // общие контакты у части сделок — иначе ветка «общий контакт» пустая
  const deals = db.prepare('SELECT id,contact_id FROM deals WHERE deleted_at IS NULL ORDER BY id').all();
  const link = db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)');
  for (let i = 0; i + 7 < deals.length; i += 7) link.run(deals[i].id, deals[i + 7].contact_id);
  db.prepare(
    "UPDATE deals SET deleted_at=datetime('now') WHERE id IN (SELECT id FROM deals ORDER BY id LIMIT 20)",
  ).run();
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  // запросы, которые выполнила карточка: текст и параметры — для плана
  const ran = [];
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    const statement = prepare(sql);
    for (const method of ['all', 'get', 'iterate']) {
      const call = statement[method].bind(statement);
      statement[method] = (...args) => {
        ran.push([sql, args]);
        return call(...args);
      };
    }
    return statement;
  };
  try {
    let checked = 0;
    for (const email of ['load01@load.test', 'load10@load.test']) {
      const r = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'load-test-only' }),
      });
      const cookie = r.headers.get('set-cookie').split(';')[0];
      // охват сделок — по роли (прежних столбцов прав больше нет)
      const user = prepare(
        'SELECT u.id, r.kind, r.deal_scope FROM users u JOIN roles r ON r.id=u.role_id WHERE u.email=?',
      ).get(email);
      const own = prepare(
        'SELECT id,company_id FROM deals WHERE deleted_at IS NULL AND (@all=1 OR owner_id=@me) ORDER BY id LIMIT 60',
      ).all({ all: user.kind === 'owner' ? 1 : 0, me: user.id });
      for (const deal of own) {
        ran.length = 0;
        const card = await (await fetch(`${base}/deals/${deal.id}`, { headers: { Cookie: cookie } })).json();
        const want = oldRelated({ prepare }, user, deal);
        assert.deepEqual(
          card.related_deals.map(d => d.id),
          want.slice(0, 100),
          `${email} сделка ${deal.id}`,
        );
        assert.equal(card.related_total, want.length);
        checked += want.length;
        for (const [sql, args] of ran) {
          if (!/\bdeals\b/.test(sql)) continue;
          const plan = prepare('EXPLAIN QUERY PLAN ' + sql)
            .all(...args)
            .map(row => row.detail)
            .join(' | ');
          assert.doesNotMatch(plan, /SCAN d\b/, `${email}: карточка перебирает сделки: ${sql}\n${plan}`);
        }
      }
    }
    assert.ok(checked > 100, 'у сделок должны быть другие сделки, иначе проверка пустая');
  } finally {
    db.prepare = prepare;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
