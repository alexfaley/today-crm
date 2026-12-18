// Скорость и память переноса воронки (переезд из ОМА): поддельная выгрузка на 10 000 сделок, 15 000 контактов,
// 3 000 компаний, 30 000 примечаний, 5 000 задач и 20 000 событий этапов ложится одной транзакцией в потоке записи.
// Пороги: транзакция ≤ 60 с, куча потока ≤ 200 МБ (поток запускается с пределом 200 МБ: не уложился — упал бы).
// Цифры замера — docs/dev/performance.md, «Переезд из ОМА». Идёт в выпуск через npm run test:speed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDb } from '../server/db.js';
import { createJob, createMigrationTables, getJob, setStatus, updateJob } from '../server/migration/jobs.js';
import { exportDir, startMigrationRunner } from '../server/migration/runner.js';

process.env.NODE_ENV = 'test';
const N = { deals: 10_000, contacts: 15_000, companies: 3_000, notes: 30_000, tasks: 5_000 };
const LIMIT_MS = 60_000;
const LIMIT_MB = Number(process.env.MIGRATION_SPEED_MEMORY_MB) || 200;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'today-crm-mig-speed-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const T0 = 1_700_000_000;
const text = i =>
  `Созвонились, обсудили условия по договору №${i}. Клиент просит прислать коммерческое предложение до пятницы, ` +
  `перезвонить после обеда. Контакт бухгалтерии уточнить.`;
const write = (dir, name, data) => fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data));

function fakeExport(dir) {
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  const users = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    name: `Сотрудник ${i + 1}`,
    email: `u${i + 1}@amo.test`,
  }));
  const statuses = [
    { id: 2001, name: 'Новая', sort: 10, type: 0 },
    { id: 2002, name: 'Квалификация', sort: 20, type: 0 },
    { id: 2003, name: 'Предложение', sort: 30, type: 0 },
    { id: 142, name: 'Успешно', sort: 10000, type: 0 },
    { id: 143, name: 'Закрыто', sort: 11000, type: 0 },
  ];
  write(dir, 'account', { task_types: [{ id: 1, name: 'Связаться' }], drive_url: 'https://drive-b.amocrm.ru' });
  write(dir, 'users', users);
  write(dir, 'pipeline', { id: 7, name: 'Большая воронка', _embedded: { statuses } });
  write(dir, 'custom_fields', {
    leads: [
      { id: 801, name: 'Источник', type: 'text' },
      { id: 802, name: 'Бюджет', type: 'numeric' },
    ],
    contacts: [
      { id: 811, name: 'Телефон', type: 'multitext', code: 'PHONE' },
      { id: 812, name: 'Email', type: 'multitext', code: 'EMAIL' },
      { id: 813, name: 'Должность', type: 'text' },
    ],
    companies: [{ id: 821, name: 'ИНН', type: 'text' }],
  });
  const companies = Array.from({ length: N.companies }, (_, i) => ({
    id: 300_000 + i,
    name: `ООО Компания ${i}`,
    responsible_user_id: (i % 10) + 1,
    created_at: T0 + i,
    custom_fields_values: [{ field_id: 821, field_name: 'ИНН', values: [{ value: String(7_700_000_000 + i) }] }],
  }));
  const contacts = Array.from({ length: N.contacts }, (_, i) => ({
    id: 100_000 + i,
    name: `Контакт ${i} Фамилия`,
    responsible_user_id: (i % 10) + 1,
    created_at: T0 + i,
    custom_fields_values: [
      // у трети нет телефона: номер ищется в примечаниях
      ...(i % 3
        ? [
            {
              field_id: 811,
              field_code: 'PHONE',
              field_name: 'Телефон',
              values: [
                {
                  value: `+7 (9${String(i).padStart(2, '0').slice(-2)}) ${String(1_000_000 + i).slice(-7)}`,
                  enum_code: 'MOB',
                },
              ],
            },
          ]
        : []),
      {
        field_id: 812,
        field_code: 'EMAIL',
        field_name: 'Email',
        values: [{ value: `c${i}@mail.test`, enum_code: 'WORK' }],
      },
      { field_id: 813, field_name: 'Должность', values: [{ value: 'Директор' }] },
    ],
    _embedded: { companies: i % 5 === 0 ? [{ id: 300_000 + (i % N.companies) }] : [] },
  }));
  const leads = Array.from({ length: N.deals }, (_, i) => ({
    id: 500_000 + i,
    name: `Сделка ${i}`,
    price: 10_000 + i,
    pipeline_id: 7,
    status_id: statuses[i % statuses.length].id,
    responsible_user_id: (i % 10) + 1,
    created_at: T0 + i * 60,
    updated_at: T0 + i * 60 + 3600,
    closed_at: null,
    custom_fields_values: [
      { field_id: 801, field_name: 'Источник', values: [{ value: 'Сайт' }] },
      { field_id: 802, field_name: 'Бюджет', values: [{ value: 50_000 + i }] },
    ],
    _embedded: {
      contacts: [
        { id: 100_000 + ((i * 3) % N.contacts), is_main: true },
        ...(i % 2 ? [{ id: 100_000 + ((i * 3 + 1) % N.contacts), is_main: false }] : []),
      ],
      companies: i % 4 === 0 ? [{ id: 300_000 + (i % N.companies) }] : [],
    },
  }));
  const notes = { leads: [], contacts: [], companies: [] };
  for (let i = 0; i < N.notes; i++) {
    const onLead = i < 20_000;
    const call = onLead && i % 10 === 0;
    const note = {
      id: 900_000 + i,
      entity_id: onLead ? 500_000 + (i % N.deals) : 100_000 + (i % N.contacts),
      entity_type: onLead ? 'leads' : 'contacts',
      note_type: call ? 'call_in' : 'common',
      created_by: (i % 10) + 1,
      created_at: T0 + i * 30,
      params: call ? { duration: 60 + (i % 300), phone: '+79001234567' } : { text: text(i) },
    };
    (onLead ? notes.leads : notes.contacts).push(note);
  }
  const tasks = Array.from({ length: N.tasks }, (_, i) => ({
    id: 700_000 + i,
    entity_id: 500_000 + ((i * 2) % N.deals),
    entity_type: 'leads',
    text: `Перезвонить по сделке ${i}`,
    responsible_user_id: (i % 10) + 1,
    task_type_id: 1,
    complete_till: T0 + 86_400 * 30 + i,
    is_completed: i % 3 === 0,
    created_at: T0 + i,
  }));
  const events = [];
  for (const l of leads) {
    events.push({
      id: `a${l.id}`,
      type: 'lead_added',
      entity_id: l.id,
      entity_type: 'lead',
      created_at: l.created_at,
      created_by: l.responsible_user_id,
      value_after: [{ lead_status: { id: 2001, pipeline_id: 7 } }],
    });
    if (l.status_id !== 2001)
      events.push({
        id: `s${l.id}`,
        type: 'lead_status_changed',
        entity_id: l.id,
        entity_type: 'lead',
        created_at: l.created_at + 600,
        created_by: l.responsible_user_id,
        value_before: [{ lead_status: { id: 2001, pipeline_id: 7 } }],
        value_after: [{ lead_status: { id: l.status_id, pipeline_id: 7 } }],
      });
  }
  write(dir, 'companies', companies);
  write(dir, 'contacts', contacts);
  write(dir, 'leads', leads);
  write(dir, 'notes', notes);
  write(dir, 'tasks', tasks);
  write(dir, 'events', events);
  write(dir, 'files_failed', []);
  return { events: events.length };
}

test('перенос воронки 10 000 сделок одной транзакцией: ≤ 60 с, куча потока ≤ 200 МБ', async () => {
  const dataDir = fs.mkdtempSync(path.join(root, 'data-'));
  const db = createDb(path.join(dataDir, 'crm.db'));
  createMigrationTables(db);
  const ownerId = Number(
    db
      .prepare("INSERT INTO users (name,email,password_hash,role_id) VALUES ('Владелец','owner@example.test','x:y',1)")
      .run().lastInsertRowid,
  );
  const id = createJob(db, { ownerId, accountUrl: 'https://agency.amocrm.ru', token: 'speed-token' });
  updateJob(db, id, {
    settings_json: {
      pipelines: [{ id: 7, name: 'Большая воронка', archive: false }],
      loose: false,
      files: 'none',
      users: {},
    },
  });
  const made = fakeExport(exportDir(dataDir, id, 7));
  const bytes = fs
    .readdirSync(exportDir(dataDir, id, 7))
    .filter(f => f.endsWith('.json'))
    .reduce((sum, f) => sum + fs.statSync(path.join(exportDir(dataDir, id, 7), f)).size, 0);
  setStatus(db, id, ['connected'], 'planned');

  let outcome = null;
  const runner = startMigrationRunner({
    db,
    dataDir,
    uploadDir: path.join(dataDir, 'uploads'),
    memoryMb: LIMIT_MB,
    pipelineLimitMs: LIMIT_MS * 2,
    pauseMs: 0,
    purgeEveryMs: 0,
    hooks: { afterWorker: (_key, o) => void (outcome = o) },
  });
  const started = performance.now();
  await runner.startLoad(id);
  const wall = Math.round(performance.now() - started);
  runner.stop();

  const job = getJob(db, id);
  assert.ok(outcome?.result, `поток не уложился: ${JSON.stringify(outcome)}`);
  assert.equal(job.status, 'done', job.error);
  const report = JSON.parse(job.report_json);
  const p = report.pipelines[0];
  console.log(
    `перенос воронки: выгрузка ${Math.round(bytes / 1048576)} МБ JSON, событий ${made.events}; ` +
      `транзакция ${outcome.stats.ms} мс (перенос ${outcome.result.loadMs} мс), всего ${wall} мс; ` +
      `куча потока к концу ${outcome.stats.heapMb} МБ, пик занятой по точкам ${outcome.stats.peakUsedMb} МБ, предел ${LIMIT_MB} МБ; ` +
      `counts ${JSON.stringify(p.counts)}`,
  );
  assert.equal(p.counts.deals, N.deals);
  assert.equal(p.counts.notes + p.counts.calls, N.notes);
  assert.equal(p.counts.tasks, N.tasks);
  assert.deepEqual(
    p.verify.rows.filter(row => !row.ok),
    [],
  );
  assert.ok(outcome.stats.ms <= LIMIT_MS, `транзакция ${outcome.stats.ms} мс > ${LIMIT_MS}`);
  assert.ok(outcome.stats.heapMb <= LIMIT_MB, `куча ${outcome.stats.heapMb} МБ > ${LIMIT_MB}`);
  db.close();
});
