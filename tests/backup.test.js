// Резервные копии (scripts/backup.mjs): сборка из открытой базы, опись с размером и SHA-256, проверка копии на порчу
// и подмену, восстановление на пустое место, откат поверх текущих данных, чистка старых копий.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';
import { createBackup, pruneBackups, replaceFromBackup, restoreBackup, verifyBackup } from '../scripts/backup.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'today-crm-backup-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let serial = 0;
const freshDir = async () => {
  const dir = join(scratch, `case-${++serial}`);
  await mkdir(dir, { recursive: true });
  return dir;
};
const sha = async file =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
const readValue = (file, sql) => {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare(sql).pluck().get();
  } finally {
    db.close();
  }
};

// данные CRM: база (по умолчанию со старым именем файла) и вложение в подпапке
async function makeData(dir, { dbName = 'opencrm.db', note = 'исходная запись' } = {}) {
  const data = { database: join(dir, 'data', dbName), uploads: join(dir, 'data', 'uploads') };
  await mkdir(join(data.uploads, 'deal-1'), { recursive: true });
  await writeFile(join(data.uploads, 'deal-1', 'смета.txt'), 'вложение: ' + note);
  const db = new Database(data.database);
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  db.prepare('INSERT INTO notes (body) VALUES (?)').run(note);
  db.close();
  return data;
}
const manifestOf = async copy => JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
const saveManifest = (copy, manifest) => writeFile(join(copy, 'manifest.json'), JSON.stringify(manifest));

test('копия открытой базы в режиме WAL: опись с размерами и SHA-256, без журнала WAL', async () => {
  const dir = await freshDir();
  const data = await makeData(dir);
  const live = new Database(data.database);
  live.pragma('journal_mode = WAL');
  // запись лежит только в журнале WAL: копия должна её захватить
  live.prepare('INSERT INTO notes (body) VALUES (?)').run('запись из журнала');
  try {
    const copy = await createBackup({ ...data, destination: join(dir, 'backups') });
    assert.match(copy, /today-crm-\d{4}-\d\d-\d\dT[\d-]+Z-[0-9a-f]{6}$/);
    assert.deepEqual(await verifyBackup(copy), { createdAt: (await manifestOf(copy)).createdAt, files: 2 });

    const manifest = await manifestOf(copy);
    assert.equal(manifest.version, 1);
    assert.deepEqual(
      manifest.files.map(entry => entry.path),
      ['today-crm.db', 'uploads/deal-1/смета.txt'],
    );
    for (const entry of manifest.files) {
      const file = join(copy, entry.path);
      assert.equal(entry.bytes, (await stat(file)).size, entry.path);
      assert.equal(entry.sha256, await sha(file), entry.path);
    }
    assert.deepEqual((await readdir(copy)).sort(), ['manifest.json', 'today-crm.db', 'uploads']);
    assert.equal(readValue(join(copy, 'today-crm.db'), 'PRAGMA journal_mode'), 'delete');
    assert.equal(readValue(join(copy, 'today-crm.db'), 'SELECT count(*) FROM notes'), 2);
    // права: копия читается только владельцем
    assert.equal((await stat(join(copy, 'uploads', 'deal-1', 'смета.txt'))).mode & 0o777, 0o600);
  } finally {
    live.close();
  }
});

test('проверка копии ловит порчу, подмену состава и чужие пути', async () => {
  const dir = await freshDir();
  const data = await makeData(dir);
  const pristine = await createBackup({ ...data, destination: join(dir, 'backups') });
  const original = await manifestOf(pristine);
  const attachment = join(pristine, 'uploads', 'deal-1', 'смета.txt');
  const text = await readFile(attachment, 'utf8');
  const expectRefusal = async (pattern, what) => assert.rejects(() => verifyBackup(pristine), pattern, what);

  // тот же размер, другое содержимое — ловит хеш
  await writeFile(attachment, text.replace('исходная', 'подменная'.slice(0, 'исходная'.length)));
  assert.equal((await stat(attachment)).size, Buffer.byteLength(text));
  await expectRefusal(/Повреждён файл: uploads\/deal-1\/смета\.txt/, 'подмена того же размера');
  // другой размер
  await writeFile(attachment, text + '!');
  await expectRefusal(/Повреждён файл/, 'другой размер');
  await writeFile(attachment, text);
  await verifyBackup(pristine);

  // лишний и пропавший файл
  await writeFile(join(pristine, 'uploads', 'лишний.txt'), 'x');
  await expectRefusal(/Состав резервной копии изменён/, 'лишний файл');
  await rm(join(pristine, 'uploads', 'лишний.txt'));
  await rm(attachment);
  await expectRefusal(/Состав резервной копии изменён/, 'пропавший файл');
  await writeFile(attachment, text);

  // опись: формат, путь мимо uploads/, повтор, две базы, путь не строкой
  const broken = [
    [{ ...original, version: 2 }, /Неподдерживаемый формат/],
    [{ ...original, files: 'нет' }, /Неподдерживаемый формат/],
    [{ ...original, files: [...original.files, { path: '../секрет', bytes: 1, sha256: 'x' }] }, /Некорректный список/],
    [
      { ...original, files: [...original.files, { path: 'uploads/../x', bytes: 1, sha256: 'x' }] },
      /Некорректный список/,
    ],
    [
      { ...original, files: [...original.files, { path: 'uploads/deal-1\\..\\..\\x', bytes: 1, sha256: 'x' }] },
      /Некорректный список/,
    ],
    [{ ...original, files: [...original.files, original.files[1]] }, /Некорректный список/],
    [{ ...original, files: [...original.files, { path: 'opencrm.db', bytes: 1, sha256: 'x' }] }, /Некорректный список/],
    [{ ...original, files: original.files.slice(1) }, /Некорректный список/],
    [{ ...original, files: [...original.files, { path: 7, bytes: 1, sha256: 'x' }] }, /Некорректный список/],
  ];
  // размер в описи не совпал, хеш верный
  const [dbEntry, fileEntry] = original.files;
  broken.push([{ ...original, files: [dbEntry, { ...fileEntry, bytes: fileEntry.bytes + 1 }] }, /Повреждён файл/]);
  for (const [manifest, pattern] of broken) {
    await saveManifest(pristine, manifest);
    await expectRefusal(pattern, JSON.stringify(manifest.files).slice(0, 80));
  }
  await saveManifest(pristine, original);
  await verifyBackup(pristine);
});

test('испорченная база с подогнанной описью не проходит проверку SQLite', async () => {
  const dir = await freshDir();
  const data = await makeData(dir);
  const copy = await createBackup({ ...data, destination: join(dir, 'backups') });
  const dbFile = join(copy, 'today-crm.db');
  const bytes = await readFile(dbFile);
  // портим страницу таблицы, заголовок файла цел
  bytes.fill(0xa5, 4096 + 8, 4096 + 200);
  await writeFile(dbFile, bytes);
  const manifest = await manifestOf(copy);
  manifest.files[0].sha256 = await sha(dbFile);
  await saveManifest(copy, manifest);
  await assert.rejects(() => verifyBackup(copy), /SQLite|malformed|corrupt/i);
});

test('восстановление на пустое место; занятое место и испорченная копия отклоняются', async () => {
  const dir = await freshDir();
  const data = await makeData(dir, { note: 'запись для восстановления' });
  const copy = await createBackup({ ...data, destination: join(dir, 'backups') });

  const target = { database: join(dir, 'restored', 'crm.db'), uploads: join(dir, 'restored', 'files') };
  assert.deepEqual(await restoreBackup(copy, target), target);
  assert.equal(readValue(target.database, 'SELECT body FROM notes'), 'запись для восстановления');
  assert.equal(
    await readFile(join(target.uploads, 'deal-1', 'смета.txt'), 'utf8'),
    'вложение: запись для восстановления',
  );
  assert.equal((await stat(target.database)).mode & 0o777, 0o600);
  await assert.rejects(() => restoreBackup(copy, target), /уже существует/);

  // копия испорчена: восстановление ничего не создаёт
  await writeFile(join(copy, 'uploads', 'deal-1', 'смета.txt'), 'испорчено');
  const elsewhere = { database: join(dir, 'other', 'crm.db'), uploads: join(dir, 'other', 'files') };
  await assert.rejects(() => restoreBackup(copy, elsewhere), /Повреждён файл/);
  assert.equal(existsSync(elsewhere.database) || existsSync(elsewhere.uploads), false);
});

// откат неудачного обновления: текущие данные уходят в сторону, на их место — копия
test('откат поверх текущих данных: прежние данные целы в before-restore-…', async () => {
  const dir = await freshDir();
  const data = await makeData(dir, { note: 'до обновления' });
  const copy = await createBackup({ ...data, destination: join(dir, 'backups') });

  const db = new Database(data.database);
  db.prepare('UPDATE notes SET body = ?').run('после неудачного обновления');
  db.close();
  await writeFile(join(data.uploads, 'deal-1', 'смета.txt'), 'после');

  const aside = await replaceFromBackup(copy, data);
  assert.match(aside, /before-restore-/);
  assert.equal(readValue(data.database, 'SELECT body FROM notes'), 'до обновления');
  assert.equal(await readFile(join(data.uploads, 'deal-1', 'смета.txt'), 'utf8'), 'вложение: до обновления');
  assert.equal(readValue(join(aside, 'opencrm.db'), 'SELECT body FROM notes'), 'после неудачного обновления');
  assert.equal(await readFile(join(aside, 'uploads', 'deal-1', 'смета.txt'), 'utf8'), 'после');
});

test('откат из испорченной копии ничего не трогает', async () => {
  const dir = await freshDir();
  const data = await makeData(dir, { note: 'текущая' });
  const copy = await createBackup({ ...data, destination: join(dir, 'backups') });
  await writeFile(join(copy, 'today-crm.db'), 'не база');
  await assert.rejects(() => replaceFromBackup(copy, data), /Повреждён файл/);
  assert.equal(readValue(data.database, 'SELECT body FROM notes'), 'текущая');
  assert.equal(
    (await readdir(join(dir, 'data'))).some(name => name.startsWith('before-restore-')),
    false,
  );
});

test('чистка: остаются keep свежих копий обоих поколений, недоделанные старше суток удаляются', async () => {
  const parent = await freshDir();
  const names = [
    'opencrm-2026-11-01T00-00-00-000Z-aaaaaa',
    'today-crm-2026-11-02T00-00-00-000Z-bbbbbb',
    'opencrm-2026-11-03T00-00-00-000Z-cccccc',
    'today-crm-2026-11-04T00-00-00-000Z-dddddd',
    '.tmp-today-crm-старая',
    '.tmp-today-crm-свежая',
    'чужая-папка',
  ];
  for (const name of names) await mkdir(join(parent, name));
  const dayAgo = (Date.now() - 864e5 - 60_000) / 1000;
  await utimes(join(parent, '.tmp-today-crm-старая'), dayAgo, dayAgo);

  await pruneBackups(parent, 0);
  assert.equal((await readdir(parent)).length, names.length - 1, 'keep = 0 копии не трогает, старую .tmp убирает');

  await pruneBackups(parent, 2);
  assert.deepEqual((await readdir(parent)).sort(), [
    '.tmp-today-crm-свежая',
    'opencrm-2026-11-03T00-00-00-000Z-cccccc',
    'today-crm-2026-11-04T00-00-00-000Z-dddddd',
    'чужая-папка',
  ]);
});

test('новая база today-crm.db и путь копии по умолчанию', async () => {
  const dir = await freshDir();
  const data = await makeData(dir, { dbName: 'today-crm.db' });
  const copy = await createBackup({ ...data, destination: join(dir, 'backups') });
  const target = { database: join(dir, 'restored', 'today-crm.db'), uploads: join(dir, 'restored', 'uploads') };
  await restoreBackup(copy, target);
  assert.equal(readValue(target.database, 'SELECT body FROM notes'), 'исходная запись');
  await assert.rejects(() => createBackup({ ...data, database: join(dir, 'нет.db') }), /База не найдена/);
});
