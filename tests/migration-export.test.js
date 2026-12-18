// Выгрузка из ОМА для «Переезда из ОМА»: порт tools/import/amo_export.py на поддельном аккаунте (tests/fixtures/amo).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AmoAuthError, AmoError, createAmoClient } from '../server/migration/amo-client.js';
import {
  FILES_VERSION,
  countLeads,
  exportLoose as exportLooseOn,
  exportPipeline as exportPipelineOn,
  fetchOverview,
  isDiskError,
} from '../server/migration/amo-export.js';
import { FAKE_BASE, FAKE_TOKEN, fakeAmoFetch, fakeLookup, roomyStatfs } from './fixtures/amo/fake-amo.mjs';

// место на диске — подделка: тест не зависит от свободного места на машине
const exportPipeline = (client, id, dir, opts = {}) =>
  exportPipelineOn(client, id, dir, { statfs: roomyStatfs, ...opts });
const exportLoose = (client, dir, opts = {}) => exportLooseOn(client, dir, { statfs: roomyStatfs, ...opts });

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'amo');

function setup(opts = {}) {
  const counter = {};
  const client = createAmoClient({
    baseUrl: FAKE_BASE,
    token: FAKE_TOKEN,
    fetchImpl: fakeAmoFetch(FIX, { counter, ...opts }),
    lookup: fakeLookup,
    sleep: async () => {},
  });
  return { client, counter };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'amo-export-'));
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const mode = p => fs.statSync(p).mode & 0o777;

test('обзор аккаунта: название, сотрудники, воронки', async () => {
  const { client } = setup();
  const o = await fetchOverview(client);
  assert.deepEqual(o.account, { name: 'Тестовое агентство', subdomain: 'agency' });
  assert.deepEqual(
    o.users.map(u => u.id),
    [1, 2, 3],
  );
  assert.deepEqual(Object.keys(o.users[0]).sort(), ['email', 'id', 'name']);
  assert.deepEqual(o.pipelines, [
    { id: 1, name: 'Продажи', archived: false },
    { id: 2, name: 'Партнёры', archived: false },
  ]);
});

test('countLeads считает сделки воронки без with', async () => {
  const { client, counter } = setup();
  assert.equal(await countLeads(client, 1), 4);
  assert.equal(await countLeads(client, 2), 2);
  assert.ok(counter.requests.every(r => !r.includes('with=')));
  assert.ok(counter.requests.every(r => r.includes('limit=250')));
});

test('выгрузка воронки 1: файлы и числа как у amo_export.py', async () => {
  const { client } = setup();
  const dir = path.join(tmp(), 'job');
  const summary = await exportPipeline(client, 1, dir, { files: 'all' });
  for (const f of [
    'account',
    'users',
    'pipeline',
    'custom_fields',
    'leads',
    'contacts',
    'companies',
    'notes',
    'tasks',
    'events',
    'files_failed',
    'files_retry',
    'summary',
  ]) {
    assert.ok(fs.existsSync(path.join(dir, `${f}.json`)), f);
  }
  // files_version и files_soft — свои поля выгрузки, у amo_export.py их нет
  const { exported_at: at, files_version: version, files_soft: soft, ...numbers } = read(dir, 'summary.json');
  assert.match(at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
  assert.equal(version, FILES_VERSION);
  assert.equal(soft, 0);
  assert.deepEqual(numbers, read(FIX, 'expected-summary-1.json'));
  assert.deepEqual(
    { ...summary, exported_at: undefined, files_version: undefined, files_soft: undefined },
    { ...numbers, exported_at: undefined, files_version: undefined, files_soft: undefined },
  );
  assert.deepEqual(read(dir, 'account.json').drive_url, 'https://drive-b.amocrm.ru');
  assert.equal(read(dir, 'account.json').task_types.length, 2);
  assert.equal(read(dir, 'pipeline.json').id, 1);
  assert.deepEqual(read(dir, 'files_failed.json'), []);
  assert.equal(fs.readFileSync(path.join(dir, 'files', '5'), 'utf8'), 'FILE:f-103');
  assert.equal(fs.readFileSync(path.join(dir, 'files', '7'), 'utf8'), 'FILE:f-104');
  assert.equal(Object.keys(read(dir, 'notes.json')).join(), 'leads,contacts,companies');
});

test('воронка 2: контакт из двух воронок выгружается, дублей нет', async () => {
  const { client } = setup();
  const dir = path.join(tmp(), 'job');
  const s = await exportPipeline(client, 2, dir, { files: 'none' });
  assert.equal(s.leads, 2);
  assert.deepEqual(
    read(dir, 'contacts.json').map(c => c.id),
    [13, 14, 15],
  );
  assert.deepEqual(
    read(dir, 'companies.json').map(c => c.id),
    [21],
  ); // компания пришла через контакт
  assert.equal(s.files, 0);
});

test("files: 'open' не качает вложения закрытых сделок и не пишет их в files_failed", async () => {
  const { client, counter } = setup();
  const dir = path.join(tmp(), 'job');
  const s = await exportPipeline(client, 1, dir, { files: 'open' });
  assert.equal(s.files, 0);
  assert.equal(s.files_failed, 0);
  assert.equal(counter.downloads, 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'files')), []);
  assert.deepEqual(read(dir, 'files_failed.json'), []);
});

test("files: 'none' не ходит за файлами", async () => {
  const { client, counter } = setup();
  const dir = path.join(tmp(), 'job');
  await exportPipeline(client, 1, dir, { files: 'none' });
  assert.equal(counter.byPath['/v1.0/files/f-103'], undefined);
  assert.equal(counter.downloads, 0);
});

test('файл, который не нашёлся, попадает в files_failed, выгрузка идёт дальше', async () => {
  const { client } = setup({ failFiles: new Set(['f-103']) });
  const dir = path.join(tmp(), 'job');
  const s = await exportPipeline(client, 1, dir, { files: 'all' });
  assert.equal(s.files, 1);
  assert.equal(s.files_failed, 1);
  const failed = read(dir, 'files_failed.json');
  assert.equal(failed[0].note_id, 5);
  assert.equal(failed[0].name, 'contract.pdf');
  assert.ok(failed[0].error.length > 0 && failed[0].error.length <= 120);
});

test('AmoAuthError на шаге примечаний уходит наружу; повтор не просит готовое', async () => {
  const first = setup({ authFail: p => p === '/api/v4/leads/notes' });
  const dir = path.join(tmp(), 'job');
  await assert.rejects(exportPipeline(first.client, 1, dir, { files: 'all' }), AmoAuthError);
  assert.ok(fs.existsSync(path.join(dir, 'leads.json')));
  assert.ok(fs.existsSync(path.join(dir, 'contacts.json')));
  assert.ok(!fs.existsSync(path.join(dir, 'notes.json')));

  const second = setup();
  const s = await exportPipeline(second.client, 1, dir, { files: 'all' });
  assert.equal(s.leads, 4);
  assert.equal(second.counter.byPath['/api/v4/leads'], undefined);
  assert.equal(second.counter.byPath['/api/v4/contacts'], undefined);
  assert.equal(second.counter.byPath['/api/v4/companies'], undefined);
  assert.equal(second.counter.byPath['/api/v4/leads/pipelines/1'], undefined);
  assert.ok(second.counter.byPath['/api/v4/leads/notes'] > 0);
  assert.equal(second.counter.downloads, 2);

  // третий вызов: файлы уже лежат, ничего не качается
  const third = setup();
  const s3 = await exportPipeline(third.client, 1, dir, { files: 'all' });
  assert.equal(third.counter.total, 0);
  assert.equal(third.counter.downloads, 0);
  assert.equal(s3.files, 2);
});

test('exportLoose: только контакт и компания без сделок', async () => {
  const { client } = setup();
  const dir = path.join(tmp(), 'loose');
  const s = await exportLoose(client, dir, {
    skipContacts: new Set([11, 12, 13, 14, 15]),
    skipCompanies: new Set([21]),
    files: 'all',
  });
  assert.deepEqual(
    read(dir, 'contacts.json').map(c => c.id),
    [16],
  );
  assert.deepEqual(
    read(dir, 'companies.json').map(c => c.id),
    [22],
  );
  const notes = read(dir, 'notes.json');
  assert.deepEqual(notes.leads, []);
  assert.deepEqual(
    notes.contacts.map(n => n.id),
    [11],
  );
  assert.deepEqual(
    notes.companies.map(n => n.id),
    [13],
  );
  assert.deepEqual(
    read(dir, 'tasks.json')
      .map(t => t.id)
      .sort(),
    [5, 6],
  );
  for (const f of ['pipeline.json', 'leads.json', 'events.json']) assert.ok(!fs.existsSync(path.join(dir, f)), f);
  for (const f of ['account', 'users', 'custom_fields', 'files_failed', 'summary'])
    assert.ok(fs.existsSync(path.join(dir, `${f}.json`)), f);
  assert.equal(s.contacts, 1);
  assert.equal(s.companies, 1);
  assert.deepEqual(s.notes, { leads: 0, contacts: 1, companies: 1 });
  assert.equal(s.tasks, 2);
});

test('exportLoose без пропусков берёт все контакты и компании', async () => {
  const { client } = setup();
  const dir = path.join(tmp(), 'loose');
  const s = await exportLoose(client, dir, { files: 'none' });
  assert.equal(s.contacts, 6);
  assert.equal(s.companies, 2);
});

test('onProgress получает шаги', async () => {
  const { client } = setup();
  const events = [];
  await exportPipeline(client, 1, path.join(tmp(), 'job'), { files: 'all', onProgress: e => events.push(e) });
  const steps = events.map(e => e.step);
  for (const s of ['leads', 'contacts', 'companies', 'notes', 'tasks', 'events', 'files'])
    assert.ok(steps.includes(s), s);
});

test('права: папка 700, файлы 600', async () => {
  const { client } = setup();
  const dir = path.join(tmp(), 'job');
  const old = process.umask(0o000);
  try {
    await exportPipeline(client, 1, dir, { files: 'all' });
  } finally {
    process.umask(old);
  }
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(dir, 'files')), 0o700);
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) assert.equal(mode(path.join(dir, f)), 0o600, f);
  for (const f of fs.readdirSync(path.join(dir, 'files'))) assert.equal(mode(path.join(dir, 'files', f)), 0o600, f);
});

test('exportLoose на 2000 контактов: пишет страницы по ходу, не копит весь список', async () => {
  const dir = path.join(tmp(), 'loose');
  const counter = {};
  const inner = fakeAmoFetch(FIX, { counter, extraContacts: 2000 });
  const seen = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/v4/contacts' && Number(u.searchParams.get('page')) === 4) {
      // к четвёртой странице первые три уже должны лежать на диске
      const part = fs.readdirSync(dir).filter(f => f.startsWith('contacts.json'));
      seen.push(part.length ? fs.readFileSync(path.join(dir, part[0]), 'utf8').length : 0);
    }
    return inner(url, init);
  };
  const client = createAmoClient({
    baseUrl: FAKE_BASE,
    token: FAKE_TOKEN,
    fetchImpl,
    lookup: fakeLookup,
    sleep: async () => {},
  });
  const skip = new Set([11, 12, 13, 14, 15]);
  for (let i = 0; i < 2000; i += 2) skip.add(10000 + i);
  const s = await exportLoose(client, dir, { skipContacts: skip, skipCompanies: new Set([21]), files: 'none' });
  assert.ok(seen.length === 1 && seen[0] > 100, `на странице 4 на диске ${seen[0]} знаков`);
  const out = read(dir, 'contacts.json');
  assert.equal(out.length, 1001);
  assert.deepEqual(
    out.map(c => c.id),
    [16, ...Array.from({ length: 1000 }, (_, i) => 10001 + i * 2)],
  );
  assert.equal(s.contacts, 1001);
  assert.deepEqual(
    read(dir, 'companies.json').map(c => c.id),
    [22],
  );
  assert.equal(mode(path.join(dir, 'contacts.json')), 0o600);
  assert.equal(
    fs.readdirSync(dir).some(f => f.endsWith('.tmp')),
    false,
  );
});

test('временный сбой файлов (503 после всех попыток) → files_retry, не files_failed; повтор докачивает каждый файл один раз', async () => {
  const first = setup({ filesDown: () => true });
  const dir = path.join(tmp(), 'job');
  const s = await exportPipeline(first.client, 1, dir, { files: 'all' });
  assert.equal(s.files, 0);
  assert.equal(s.files_failed, 0);
  assert.equal(s.files_retry, 2);
  assert.deepEqual(read(dir, 'files_failed.json'), []);
  assert.deepEqual(
    read(dir, 'files_retry.json')
      .map(f => f.note_id)
      .sort(),
    [5, 7],
  );
  assert.ok(first.counter.filesDown >= 12, 'каждый файл повторялся');
  assert.equal(first.counter.downloads, 0);

  const second = setup();
  const s2 = await exportPipeline(second.client, 1, dir, { files: 'all' });
  assert.equal(s2.files, 2);
  assert.equal(s2.files_retry, 0);
  assert.equal(s2.files_failed, 0);
  assert.equal(second.counter.downloads, 2);
  assert.deepEqual(read(dir, 'files_retry.json'), []);
  assert.deepEqual(read(dir, 'files_failed.json'), []);

  const third = setup();
  await exportPipeline(third.client, 1, dir, { files: 'all' });
  assert.equal(third.counter.total, 0, 'всё скачано, повтор ничего не просит');
});

test('файл со ссылкой на чужой хост — в files_failed насовсем: повтор его не запрашивает', async () => {
  const first = setup({ badHost: new Set(['f-103']) });
  const dir = path.join(tmp(), 'job');
  const s = await exportPipeline(first.client, 1, dir, { files: 'all' });
  assert.equal(s.files, 1);
  assert.equal(s.files_failed, 1);
  assert.equal(s.files_retry, 0);
  const failed = read(dir, 'files_failed.json');
  assert.equal(failed[0].note_id, 5);
  assert.match(failed[0].error, /не из хранилища/);
  assert.equal(first.counter.byPath['/v1.0/files/f-103'], 1);

  const second = setup({ badHost: new Set(['f-103']) });
  const s2 = await exportPipeline(second.client, 1, dir, { files: 'all' });
  assert.equal(second.counter.total, 0, 'чужой хост второй раз не спрашивается');
  assert.equal(s2.files_failed, 1);
  assert.equal(read(dir, 'files_failed.json')[0].note_id, 5);
});

test('20 временных сбоев файлов подряд — сбой ОМА: выгрузка встаёт без summary, повтор докачивает', async () => {
  const first = setup({ extraFiles: 25, filesDown: () => true });
  const dir = path.join(tmp(), 'job');
  const err = await exportPipeline(first.client, 1, dir, { files: 'all' }).catch(e => e);
  assert.ok(err instanceof AmoError && err.transient === true, String(err));
  assert.match(err.message, /20 файлов подряд/);
  assert.equal(fs.existsSync(path.join(dir, 'summary.json')), false, 'воронка не выгружена');
  assert.equal(read(dir, 'files_retry.json').length, 20);
  assert.equal(first.counter.filesDown, 20 * 6, 'после 20-го файла хранилище больше не спрашивается');

  const second = setup({ extraFiles: 25 });
  const s = await exportPipeline(second.client, 1, dir, { files: 'all' });
  assert.equal(s.files, 27);
  assert.equal(s.files_retry, 0);
  assert.equal(second.counter.downloads, 27);
});

test('I-1: 403 на сведениях одного файла при живом токене → files_failed «нет доступа к файлу», выгрузка идёт дальше', async () => {
  const first = setup({ denyFiles: new Set(['f-103']) });
  const dir = path.join(tmp(), 'job');
  const s = await exportPipeline(first.client, 1, dir, { files: 'all' });
  assert.equal(s.files, 1);
  assert.equal(s.files_failed, 1);
  assert.equal(s.files_retry, 0);
  const failed = read(dir, 'files_failed.json');
  assert.equal(failed[0].note_id, 5);
  assert.match(failed[0].error, /нет доступа к файлу/);
  assert.equal(first.counter.byPath['/api/v4/account'], 2, 'токен проверен одним запросом аккаунта');

  const second = setup({ denyFiles: new Set(['f-103']) });
  await exportPipeline(second.client, 1, dir, { files: 'all' });
  assert.equal(second.counter.total, 0, 'файл без доступа второй раз не спрашивается');
});

test('I-1: 401 на файле и на аккаунте — это токен: AmoAuthError наружу, файл не записан в files_failed', async () => {
  const counter = {};
  const client = createAmoClient({
    baseUrl: FAKE_BASE,
    token: FAKE_TOKEN,
    fetchImpl: fakeAmoFetch(FIX, {
      counter,
      // токен «истёк», когда началось скачивание файлов
      authFail: p =>
        p.startsWith('/v1.0/files/') || (p === '/api/v4/account' && counter.byPath['/v1.0/files/f-103'] > 0),
    }),
    lookup: fakeLookup,
    sleep: async () => {},
  });
  const dir = path.join(tmp(), 'job');
  await assert.rejects(exportPipeline(client, 1, dir, { files: 'all' }), AmoAuthError);
  assert.equal(counter.byPath['/api/v4/account'], 2);
  assert.equal(fs.existsSync(path.join(dir, 'files_failed.json')), false);
});

test('ошибка диска CRM при записи файла останавливает выгрузку сразу, со своим текстом, без счёта сбоев ОМА', async () => {
  const { client, counter } = setup();
  const dir = path.join(tmp(), 'job');
  const filesDir = path.join(dir, 'files');
  // папка файлов закрывается на запись после подготовки, перед шагом событий
  const onProgress = info => {
    if (info.step === 'events') fs.chmodSync(filesDir, 0o500);
  };
  const err = await exportPipeline(client, 1, dir, { files: 'all', onProgress }).catch(e => e);
  fs.chmodSync(filesDir, 0o700);
  assert.ok(isDiskError(err), String(err));
  assert.match(err.message, /диск/);
  assert.equal(err.message.includes(dir), false, 'путь на сервере в текст не попадает');
  assert.equal(counter.downloads, 1, 'остановка на первом же файле');
  assert.equal(fs.existsSync(path.join(dir, 'summary.json')), false);
});

// --- final-review I1, I2, M4: файл потоком на диск, предел размера, место на диске, номер примечания ---

const filesIn = dir => fs.readdirSync(path.join(dir, 'files')).sort();

test('I1: большой файл качается потоком: на диске растёт files/<id>.tmp, после — files/<id>, .tmp нет', async () => {
  const dir = path.join(tmp(), 'job');
  const part = path.join(dir, 'files', '5.tmp');
  const seen = [];
  const bytes = 6 * 1024 * 1024;
  const { client } = setup({
    bigFiles: new Map([['f-103', { bytes, onChunk: i => i === 60 && seen.push(fs.statSync(part).size) }]]),
  });
  const s = await exportPipeline(client, 1, dir, { files: 'all' });
  assert.equal(s.files, 2);
  assert.equal(fs.statSync(path.join(dir, 'files', '5')).size, bytes);
  assert.equal(mode(path.join(dir, 'files', '5')), 0o600);
  assert.ok(seen[0] >= 58 * 65536, `к 60-му куску во временном файле ${seen[0]} байт`);
  assert.deepEqual(filesIn(dir), ['5', '7']);
});

test('I1: файл больше предела по ходу скачивания — окончательный сбой, .tmp удалён; повтор его не качает', async () => {
  const dir = path.join(tmp(), 'job');
  const big = new Map([['f-103', { bytes: 3 * 1024 * 1024 }]]);
  const first = setup({ bigFiles: big });
  const s = await exportPipeline(first.client, 1, dir, { files: 'all', maxFileBytes: 1024 * 1024 });
  assert.equal(s.files, 1);
  assert.equal(s.files_failed, 1);
  assert.equal(s.files_retry, 0);
  const failed = read(dir, 'files_failed.json');
  assert.equal(failed[0].note_id, 5);
  assert.match(failed[0].error, /^файл больше \d+ МБ$/);
  assert.deepEqual(filesIn(dir), ['7'], 'недокачанного файла нет');
  assert.equal(first.counter.downloads, 2);

  const second = setup({ bigFiles: big });
  const s2 = await exportPipeline(second.client, 1, dir, { files: 'all', maxFileBytes: 1024 * 1024 });
  assert.equal(second.counter.total, 0, 'повтор не спрашивает файл больше предела');
  assert.equal(s2.files_failed, 1);
});

test('I1: размер из сведений хранилища больше предела — файл не качается вовсе, окончательный сбой', async () => {
  const dir = path.join(tmp(), 'job');
  const { client, counter } = setup({ fileSizes: new Map([['f-103', 5 * 1024 * 1024]]) });
  const s = await exportPipeline(client, 1, dir, { files: 'all', maxFileBytes: 1024 * 1024 });
  assert.equal(s.files_failed, 1);
  assert.match(read(dir, 'files_failed.json')[0].error, /^файл больше \d+ МБ$/);
  assert.equal(counter.downloads, 1, 'скачан только второй файл');
});

test('I2: мало места на диске — выгрузка встаёт до скачивания, ошибка диска «мало места», скачанное цело', async () => {
  // запас по умолчанию (1 ГБ): MIGRATION_DISK_RESERVE_MB из окружения на время теста снят
  const reserveEnv = process.env.MIGRATION_DISK_RESERVE_MB;
  delete process.env.MIGRATION_DISK_RESERVE_MB;
  try {
    const dir = path.join(tmp(), 'job');
    const GB = 1024 ** 3;
    let free = 1.3 * GB;
    // запас 1 ГБ; первый файл 100 МБ по сведениям хранилища (1,1 ГБ с запасом — помещается), после него
    // свободно 1,1 ГБ, второму (размера в сведениях нет — считается предел 200 МБ) с запасом уже не хватает
    const statfs = () => ({ bavail: free / 4096, bsize: 4096, blocks: (10 * GB) / 4096 });
    const sizes = new Map([
      ['f-103', 100 * 1024 * 1024],
      ['f-104', null],
    ]);
    const first = setup({ fileSizes: sizes });
    const onProgress = info => {
      if (info.step === 'files' && info.done === 1) free = 1.1 * GB;
    };
    const err = await exportPipeline(first.client, 1, dir, { files: 'all', statfs, onProgress }).catch(e => e);
    assert.ok(isDiskError(err), String(err));
    assert.match(err.message, /мало места/);
    assert.match(err.message, /свободно 1,1 ГБ/);
    assert.match(err.message, /нужно 1,2 ГБ/);
    assert.match(err.message, /продолжится с того же места/);
    assert.equal(err.message.includes(dir), false, 'путь на сервере в текст не попадает');
    assert.equal(first.counter.downloads, 1, 'второй файл не качался');
    assert.deepEqual(filesIn(dir), ['5'], 'первый файл на диске');
    assert.equal(fs.existsSync(path.join(dir, 'summary.json')), false);

    free = 5 * GB;
    const second = setup({ fileSizes: sizes });
    const s = await exportPipeline(second.client, 1, dir, { files: 'all', statfs });
    assert.equal(s.files, 2);
    assert.equal(second.counter.downloads, 1, 'после освобождения места докачан только второй');
  } finally {
    if (reserveEnv !== undefined) process.env.MIGRATION_DISK_RESERVE_MB = reserveEnv;
  }
});

test('I2: запас места — 1 ГБ; MIGRATION_DISK_RESERVE_MB меняет его, неверное значение не считается', async () => {
  const { diskReserve } = await import('../server/migration/amo-export.js');
  const before = process.env.MIGRATION_DISK_RESERVE_MB;
  try {
    delete process.env.MIGRATION_DISK_RESERVE_MB;
    assert.equal(diskReserve(), 1024 ** 3);
    process.env.MIGRATION_DISK_RESERVE_MB = '0';
    assert.equal(diskReserve(), 0);
    process.env.MIGRATION_DISK_RESERVE_MB = '512';
    assert.equal(diskReserve(), 512 * 1024 * 1024);
    for (const bad of ['-5', 'много', '']) {
      process.env.MIGRATION_DISK_RESERVE_MB = bad;
      assert.equal(diskReserve(), 1024 ** 3, bad);
    }
  } finally {
    if (before === undefined) delete process.env.MIGRATION_DISK_RESERVE_MB;
    else process.env.MIGRATION_DISK_RESERVE_MB = before;
  }
});

test('M4: примечание-вложение с неверным номером не качается: files_failed, имени файла из номера нет', async () => {
  const dir = path.join(tmp(), 'job');
  const bad = {
    id: '../../evil',
    entity_id: 101,
    entity_type: 'leads',
    note_type: 'attachment',
    created_by: 1,
    created_at: 1760300100,
    params: { file_uuid: 'f-evil', original_name: 'evil.txt' },
  };
  const { client, counter } = setup({ extraNotes: [bad] });
  const s = await exportPipeline(client, 1, dir, { files: 'all' });
  assert.equal(s.files, 2);
  assert.equal(s.files_failed, 1);
  assert.equal(read(dir, 'files_failed.json')[0].error, 'неверный номер примечания');
  assert.equal(counter.byPath['/v1.0/files/f-evil'], undefined, 'за файлом с неверным номером в ОМА не ходили');
  assert.deepEqual(filesIn(dir), ['5', '7']);
});

// Старые вложения ОМА: у примечания нет file_uuid, есть file_name — файл отдаёт сам аккаунт по /download/<имя>.
const legacyNote = (id, params) => ({
  id,
  entity_id: 101,
  entity_type: 'leads',
  note_type: 'attachment',
  created_by: 1,
  created_at: 1760300100,
  params: { file_uuid: null, version_uuid: null, ...params },
});

test('старое вложение без file_uuid качается со своего аккаунта, в корзину без токена; files/null не запрашивается', async () => {
  const dir = path.join(tmp(), 'job');
  const note = legacyNote(91001, { file_name: '1yPs_Snimok ekrana.png', original_name: 'Снимок экрана.png' });
  const { client, counter } = setup({ extraNotes: [note] });
  const s = await exportPipeline(client, 1, dir, { files: 'all' });
  assert.equal(s.files, 3);
  assert.equal(s.files_failed, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'files', '91001'), 'utf8'), 'LEGACY:1yPs_Snimok ekrana.png');
  assert.equal(counter.byPath['/download/1yPs_Snimok%20ekrana.png'], 1);
  assert.equal(counter.legacyBodies, 1);
  assert.equal(counter.legacyAuth, 0, 'в корзину токен не ушёл');
  assert.equal(counter.byPath['/v1.0/files/null'], undefined);
  assert.equal(counter.byPath['/v1.0/files/undefined'], undefined);
});

test('старое вложение, удалённое в ОМА, — files_failed «удалён в ОМА»; без file_name — «у примечания нет файла», без запроса', async () => {
  const dir = path.join(tmp(), 'job');
  const gone = legacyNote(91002, { file_name: 'old.pdf', original_name: 'Акт.pdf' });
  const empty = legacyNote(91003, { original_name: 'Пусто.txt' });
  const { client, counter } = setup({ extraNotes: [gone, empty], legacyGone: new Set(['old.pdf']) });
  const s = await exportPipeline(client, 1, dir, { files: 'all' });
  assert.equal(s.files, 2);
  assert.equal(s.files_failed, 2);
  const failed = Object.fromEntries(read(dir, 'files_failed.json').map(f => [f.note_id, f.error]));
  assert.equal(failed[91002], 'удалён в ОМА');
  assert.equal(failed[91003], 'у примечания нет файла');
  assert.equal(counter.legacyBodies, 0);
});

test('403 корзины (истекла подпись ссылки) — сразу повтор с новой ссылкой; дважды 403 — soft, следующий проход спросит снова', async () => {
  const name = 'scan.pdf';
  const note = legacyNote(91006, { file_name: name, original_name: 'Скан.pdf' });
  const once = setup({ extraNotes: [note], bucketExpired: new Map([[name, 1]]) });
  const d1 = path.join(tmp(), 'job');
  const s1 = await exportPipeline(once.client, 1, d1, { files: 'all' });
  assert.equal(s1.files_failed, 0);
  assert.equal(fs.readFileSync(path.join(d1, 'files', '91006'), 'utf8'), `LEGACY:${name}`);
  assert.equal(once.counter.byPath[`/download/${name}`], 2, 'новая ссылка у ОМА');

  const twice = setup({ extraNotes: [note], bucketExpired: new Map([[name, 2]]) });
  const d2 = path.join(tmp(), 'job');
  const s2 = await exportPipeline(twice.client, 1, d2, { files: 'all' });
  assert.equal(s2.files_failed, 1);
  const [failed] = read(d2, 'files_failed.json');
  assert.equal(failed.soft, true);
  assert.equal(failed.error, 'ссылка ОМА на файл не открылась (403)');
  assert.equal(twice.counter.legacyBodies, 2, 'не больше одного повтора');

  const again = setup({ extraNotes: [note] });
  await exportPipeline(again.client, 1, d2, { files: 'all' });
  assert.equal(fs.readFileSync(path.join(d2, 'files', '91006'), 'utf8'), `LEGACY:${name}`);
});

test('причины в files_failed короткие и без адресов ОМА', async () => {
  const gone = setup({ failFiles: new Set(['f-103']) });
  const d1 = path.join(tmp(), 'job');
  await exportPipeline(gone.client, 1, d1, { files: 'all' });
  assert.equal(read(d1, 'files_failed.json')[0].error, 'удалён в ОМА');

  let down = true;
  const busy = setup({ filesDown: () => down });
  const d2 = path.join(tmp(), 'job');
  await exportPipeline(busy.client, 1, d2, { files: 'all' });
  down = false;
  for (const f of read(d2, 'files_retry.json')) assert.equal(f.error, 'ОМА не ответила (503)');

  const big = setup({ fileSizes: new Map([['f-103', 3 * 1024 ** 2]]) });
  const d3 = path.join(tmp(), 'job');
  await exportPipeline(big.client, 1, d3, { files: 'all', maxFileBytes: 2 * 1024 ** 2 });
  assert.equal(read(d3, 'files_failed.json')[0].error, 'файл больше 2 МБ');

  for (const d of [d1, d2, d3]) {
    for (const name of ['files_failed.json', 'files_retry.json']) {
      for (const f of read(d, name)) assert.doesNotMatch(f.error, /amocrm|https?:|\{/, f.error);
    }
  }
});

test('сбой прежних правил скачивания (без v) и soft-сбой спрашиваются снова; окончательный нынешний — нет', async () => {
  const dir = path.join(tmp(), 'job');
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dir, 'files_failed.json'),
    JSON.stringify([
      { note_id: 5, name: 'contract.pdf', error: 'ОМА 400 на drive-b.amocrm.ru/v1.0/files/null: {…}' },
      { note_id: 7, name: 'brief.docx', error: 'истекла подпись', v: FILES_VERSION, soft: true },
    ]),
  );
  const { client, counter } = setup();
  const s = await exportPipeline(client, 1, dir, { files: 'all' });
  assert.equal(s.files, 2);
  assert.equal(s.files_failed, 0);
  assert.equal(counter.byPath['/v1.0/files/f-103'], 1);
  assert.equal(counter.byPath['/v1.0/files/f-104'], 1);

  const dir2 = path.join(tmp(), 'job');
  fs.mkdirSync(path.join(dir2, 'files'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dir2, 'files_failed.json'),
    JSON.stringify([{ note_id: 5, name: 'contract.pdf', error: 'удалён в ОМА', v: FILES_VERSION }]),
  );
  const second = setup();
  const s2 = await exportPipeline(second.client, 1, dir2, { files: 'all' });
  assert.equal(s2.files_failed, 1);
  assert.equal(second.counter.byPath['/v1.0/files/f-103'], undefined);
});

test('401 на файле проверяет токен каждый раз: живой токен — «нет доступа к файлу (401)» у обоих файлов', async () => {
  const { client, counter } = setup({ authFail: p => p.startsWith('/v1.0/files/') });
  const dir = path.join(tmp(), 'job');
  const s = await exportPipeline(client, 1, dir, { files: 'all' });
  assert.equal(s.files_failed, 2);
  for (const f of read(dir, 'files_failed.json')) assert.equal(f.error, 'нет доступа к файлу (401)');
  assert.equal(counter.byPath['/api/v4/account'], 3, 'аккаунт: шаг выгрузки и проверка на каждый 401');
});

test('старое вложение с именем «..» или битым Юникодом — «неверное имя файла», в ОМА за ним не ходим', async () => {
  const dir = path.join(tmp(), 'job');
  const dots = legacyNote(91004, { file_name: '..', original_name: 'a.png' });
  const bad = legacyNote(91005, { file_name: 'x\ud800.png', original_name: 'b.png' });
  const { client, counter } = setup({ extraNotes: [dots, bad] });
  const s = await exportPipeline(client, 1, dir, { files: 'all' });
  assert.equal(s.files_failed, 2);
  for (const f of read(dir, 'files_failed.json')) assert.equal(f.error, 'неверное имя файла');
  assert.equal(counter.legacyBodies, 0);
  assert.equal(
    counter.requests.some(r => r.includes('/download/') && !r.startsWith('drive-b')),
    false,
  );
});
