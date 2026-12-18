// Те же пределы, что у migration-speed.speed.js. Данные идут через преобразование Битрикс24,
// план и настоящий поток записи. Время сети и лимит в два запроса в секунду здесь не измеряем.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Битрикс24, 10 000 сделок — пакеты до 50 команд, запись со сверкой до 60 с и 200 МБ', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'today-crm-b24-speed-'));
  process.env.DATABASE_PATH = path.join(dataDir, 'db.sqlite');
  process.env.UPLOAD_DIR = path.join(dataDir, 'uploads');
  const { createDb } = await import('../server/db.js');
  const { createMigrationTables, createJob, updateJob, getJob } = await import('../server/migration/jobs.js');
  const { startMigrationRunner } = await import('../server/migration/runner.js');
  const db = createDb(process.env.DATABASE_PATH);
  t.after(() => {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  createMigrationTables(db);
  const base = 'https://speed-fixture.bitrix24.ru';
  const ownerId = db
    .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Владелец','owner@example.test','x:y',1)")
    .run().lastInsertRowid;
  const id = createJob(db, { ownerId, accountUrl: base, token: base + '/rest/1/test-only/' });
  const pipelines = [{ id: 2, name: 'Продажи' }];
  updateJob(db, id, {
    settings_json: { pipelines, files: 'none', users: {} },
    progress_json: { overview: { pipelines, users: [] } },
  });
  let batches = 0;
  const n = 10000;
  const client = {
    base,
    async call() {
      return { result: {} };
    },
    async *walk(method, { filter }) {
      if (method === 'crm.status.list' && filter.ENTITY_ID === 'DEAL_STAGE') yield { STATUS_ID: 'NEW', NAME: 'Новая' };
      if (method === 'crm.deal.list')
        for (let ID = 1; ID <= n; ID++)
          yield {
            ID,
            TITLE: 'Договор ' + ID,
            OPPORTUNITY: '150.75',
            CURRENCY_ID: 'EUR',
            STAGE_ID: 'NEW',
            CONTACT_ID: ID,
          };
      if (method === 'crm.contact.list')
        for (const ID of filter['@ID'])
          yield { ID, NAME: 'Контакт ' + ID, EMAIL: [{ VALUE: 'person' + ID + '@example.test' }] };
    },
    async batch(commands) {
      batches++;
      assert.ok(commands.length <= 50);
      return commands.map(([method, p]) => {
        if (method === 'tasks.task.list') return { result: { tasks: [] } };
        if (method === 'crm.timeline.comment.list')
          return { result: [{ ID: p.filter.ENTITY_ID, COMMENT: 'Комментарий' }] };
        return { result: [] };
      });
    },
  };
  let outcome;
  const runner = startMigrationRunner({
    db,
    dataDir,
    clientFactory: () => client,
    memoryMb: 200,
    testMode: true,
    hooks: {
      afterWorker: (_key, o) => {
        outcome = o;
      },
    },
  });
  t.after(() => runner.stop());
  await runner.startExport(id);
  const planned = getJob(db, id);
  assert.equal(planned.status, 'planned', planned.error);
  assert.equal(batches, (5 * n) / 50);
  await runner.startLoad(id);
  const job = getJob(db, id);
  const report = JSON.parse(job.report_json);
  assert.equal(job.status, 'done', job.error);
  assert.equal(report.ok, true, report.pipelines[0].error);
  assert.equal(report.totals.deals, n);
  assert.equal(report.totals.contacts, n);
  assert.equal(report.pipelines[0].counts.notes, 2 * n);
  console.log('Битрикс24, пакетов', batches, 'время и память потока', outcome.stats);
  assert.ok(outcome.stats.ms <= 60000);
  assert.ok(outcome.stats.heapMb <= 200);
});
