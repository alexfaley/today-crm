// Переезд из ОМА: перенос воронки на JS даёт те же строки, что tools/import/amo_load.py (Python остаётся эталоном).
// Выгрузка без дублей — воронка 2 фикстур. Исключения из сравнения:
//   - contacts.notes и email2/email3: Python пишет лишние телефоны в примечание контакта и не склеивает почты, JS кладёт
//     лишние номера в «Рабочий» (у воронки 2 лишних нет, но колонки сравнивать незачем);
//   - id и служебные времена; options_json сравнивается разобранным (Python пишет «["a", "b"]», JS — «["a","b"]»);
//   - attachments: имена и размеры (имя на диске случайное).
// Нет python3 — тест пропускается.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from '../server/db.js';
import { registerImportFunctions } from '../server/import/db-functions.js';
import { createMigrationTables } from '../server/migration/jobs.js';
import { loadKeyIndex } from '../server/migration/match.js';
import { loadPipeline } from '../server/migration/load.js';
import { createAmoClient } from '../server/migration/amo-client.js';
import { exportPipeline as exportPipelineOn } from '../server/migration/amo-export.js';
import { FAKE_BASE, FAKE_TOKEN, fakeAmoFetch, fakeLookup, roomyStatfs } from './fixtures/amo/fake-amo.mjs';

// место на диске — подделка: тест не зависит от свободного места на машине
const exportPipeline = (client, id, dir, opts = {}) =>
  exportPipelineOn(client, id, dir, { statfs: roomyStatfs, ...opts });

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'tests', 'fixtures', 'amo');
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), `today-crm-${prefix}-`));
const python = spawnSync('python3', ['--version']);
const havePython = !python.error && python.status === 0;

const USERS = [
  { src_id: 1, name: 'Анна Смирнова', email: 'anna@example.test' },
  { src_id: 2, name: 'Борис Орлов', email: 'boris@example.test' },
  { src_id: 3, name: 'Вера Ким', email: 'vera@example.test' },
];

function baseWithUsers(dir) {
  const db = createDb(path.join(dir, 'crm.db'));
  db.prepare(
    "INSERT INTO users (name,email,password_hash,role_id) VALUES ('Владелец','owner@example.test','x:y',1)",
  ).run();
  const ids = {};
  for (const u of USERS)
    ids[u.src_id] = Number(
      db.prepare('INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,1)').run(u.name, u.email, 'x:y')
        .lastInsertRowid,
    );
  return { db, ids };
}

// столбцы сравнения без id и служебного времени; внешние ключи заменены стабильными значениями
const SQL = {
  pipelines: 'SELECT name,sort_order,archived_at IS NULL live FROM pipelines ORDER BY sort_order,name',
  stages:
    'SELECT p.name pipeline,s.name,s.color,s.sort_order,s.kind FROM stages s JOIN pipelines p ON p.id=s.pipeline_id ORDER BY s.sort_order,s.name',
  deals: `SELECT d.name,s.name stage,c.name company,ct.name contact,d.owner_id,d.price,d.tags,d.created_at,d.updated_at
          FROM deals d JOIN stages s ON s.id=d.stage_id LEFT JOIN companies c ON c.id=d.company_id LEFT JOIN contacts ct ON ct.id=d.contact_id ORDER BY d.name`,
  deal_contacts: `SELECT d.name deal,c.name contact,dc.created_at FROM deal_contacts dc JOIN deals d ON d.id=dc.deal_id JOIN contacts c ON c.id=dc.contact_id ORDER BY d.name,c.name`,
  deal_stage_history: `SELECT d.name deal,h.from_stage_name,h.to_stage_name,h.user_id,h.created_at FROM deal_stage_history h JOIN deals d ON d.id=h.deal_id ORDER BY d.name,h.id`,
  notes:
    'SELECT d.name deal,n.user_id,n.body,n.created_at FROM notes n JOIN deals d ON d.id=n.deal_id ORDER BY n.created_at,n.body',
  entity_notes: 'SELECT entity_type,user_id,body,created_at FROM entity_notes ORDER BY created_at,body',
  deal_communications:
    'SELECT d.name deal,m.user_id,m.kind,m.direction,m.body,m.created_at,m.seen_at FROM deal_communications m JOIN deals d ON d.id=m.deal_id ORDER BY m.created_at',
  tasks: `SELECT title,task_type,due_at,completed_at,completion_result,owner_id,created_at,duration_minutes,all_day,created_by,
                 (SELECT name FROM deals WHERE id=deal_id) deal,(SELECT name FROM contacts WHERE id=contact_id) contact,
                 (SELECT name FROM companies WHERE id=company_id) company FROM tasks ORDER BY title`,
  custom_fields:
    'SELECT entity_type,name,field_type,options_json,sort_order FROM custom_fields ORDER BY entity_type,name',
  custom_field_values: `SELECT f.entity_type,f.name,v.value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id ORDER BY f.entity_type,f.name,v.value`,
  attachments: 'SELECT filename,byte_size,mime_type,entity_type FROM attachments ORDER BY filename',
  contacts: `SELECT name,phone,work_phone,email,position,tags,created_at,owner_id,
              (SELECT name FROM companies WHERE id=company_id) company FROM contacts ORDER BY name`,
  companies: 'SELECT name,phone,email,website,address,tags,created_at,owner_id FROM companies ORDER BY name',
};
function snapshot(db) {
  const out = {};
  for (const [name, sql] of Object.entries(SQL)) {
    out[name] = db.prepare(sql).all();
    if (name === 'custom_fields') for (const r of out[name]) r.options_json = JSON.parse(r.options_json);
  }
  return out;
}

test('воронка без дублей: JS даёт те же строки, что amo_load.py', { skip: !havePython && 'нет python3' }, async () => {
  const client = createAmoClient({
    baseUrl: FAKE_BASE,
    token: FAKE_TOKEN,
    fetchImpl: fakeAmoFetch(FIX),
    lookup: fakeLookup,
    sleep: async () => {},
  });
  const exportDir = path.join(tmp('amo-parity'), 'job');
  await exportPipeline(client, 2, exportDir, { files: 'all' });
  // в воронке 2 нет вложений и звонков: добавляем их в выгрузку, чтобы сравнить и эти таблицы
  const notesFile = path.join(exportDir, 'notes.json');
  const notes = JSON.parse(fs.readFileSync(notesFile, 'utf8'));
  notes.leads.push(
    {
      id: 99,
      entity_id: 201,
      entity_type: 'leads',
      note_type: 'attachment',
      created_by: 2,
      created_at: 1760300099,
      params: { original_name: 'extra.pdf' },
    },
    {
      id: 98,
      entity_id: 202,
      entity_type: 'leads',
      note_type: 'call_in',
      created_by: 1,
      created_at: 1760300098,
      params: { duration: 12 },
    },
  );
  fs.writeFileSync(notesFile, JSON.stringify(notes));
  fs.writeFileSync(path.join(exportDir, 'files', '99'), 'hello pdf');

  // A: Python
  const dirA = tmp('parity-a');
  const A = baseWithUsers(dirA);
  A.db.close();
  const usersFile = path.join(dirA, 'users.json');
  fs.writeFileSync(usersFile, JSON.stringify(USERS.map(u => ({ ...u, role: 'x', password: 'x' }))));
  const uploadsA = path.join(dirA, 'uploads');
  const py = spawnSync(
    'python3',
    [
      '-I',
      path.join(ROOT, 'tools', 'import', 'amo_load.py'),
      exportDir,
      path.join(dirA, 'crm.db'),
      uploadsA,
      '--users',
      usersFile,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(py.status, 0, py.stderr + py.stdout);
  fs.rmSync(path.join(exportDir, 'map.json'), { force: true });

  // B: JS
  const dirB = tmp('parity-b');
  const B = baseWithUsers(dirB);
  const owner = B.db.prepare("SELECT id FROM users WHERE email='owner@example.test'").pluck().get();
  registerImportFunctions(B.db, { actor: null, quiet: true });
  createMigrationTables(B.db);
  const settings = { users: Object.fromEntries(USERS.map(u => [u.src_id, { mode: 'user', userId: B.ids[u.src_id] }])) };
  const uploadDir = path.join(dirB, 'uploads');
  B.db.transaction(() =>
    loadPipeline(B.db, {
      jobId: 1,
      ownerId: owner,
      exportDir,
      settings,
      index: loadKeyIndex(B.db),
      uploadDir,
      pipeline: { id: 2, archive: false },
    }),
  )();

  const A2 = createDb(path.join(dirA, 'crm.db'));
  const a = snapshot(A2);
  const b = snapshot(B.db);
  // исключения: примечание контакта и дополнительные почты — в SQL выше их нет; см. комментарий в начале файла
  for (const name of Object.keys(SQL)) assert.deepEqual(b[name], a[name], `таблица ${name}`);
  assert.ok(
    a.deals.length === 2 && a.tasks.length === 1 && a.attachments.length === 1 && a.deal_communications.length === 1,
    'выгрузка не пустая',
  );
  assert.equal(fs.readdirSync(uploadDir).length, fs.readdirSync(uploadsA).length);
  A2.close();
});
