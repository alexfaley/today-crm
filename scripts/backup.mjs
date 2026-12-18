// Резервные копии today CRM: create (собрать), verify (проверить), restore (развернуть на пустое место),
// replace (откат: текущие данные уходят в сторону, на их место ложится копия).
// Копия — папка с файлом базы, каталогом uploads/ и manifest.json (размер и SHA-256 каждого файла).
// Новые копии: today-crm-<время>/today-crm.db. Старые (opencrm-<время>/opencrm.db) читаются и чистятся наравне с новыми.
import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { setting } from '../server/env.js';
// корень проекта: копии по умолчанию лежат в его backups/, данные — в data/
const root = resolve(import.meta.dirname, '..');

const DB_NAME = 'today-crm.db';
const OLD_DB_NAME = 'opencrm.db';
const COPY_PREFIXES = ['today-crm-', 'opencrm-'];
const TMP_PREFIX = '.tmp-';
const DAY_MS = 864e5;

function defaultPaths() {
  const dataDir = join(root, 'data');
  // без DATABASE_PATH берём today-crm.db; если лежит только база под прежним именем, остаёмся на ней
  const fallback =
    existsSync(join(dataDir, DB_NAME)) || !existsSync(join(dataDir, OLD_DB_NAME)) ? DB_NAME : OLD_DB_NAME;
  return {
    database: resolve(process.env.DATABASE_PATH || join(dataDir, fallback)),
    uploads: resolve(process.env.UPLOAD_DIR || join(dataDir, 'uploads')),
  };
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

// плоский отсортированный список обычных файлов под base; ссылки и устройства в данных недопустимы
async function listFiles(base, sub = '') {
  const out = [];
  for (const item of await readdir(join(base, sub), { withFileTypes: true })) {
    const rel = sub ? `${sub}/${item.name}` : item.name;
    if (item.isDirectory()) out.push(...(await listFiles(base, rel)));
    else if (item.isFile()) out.push(rel);
    else throw new Error(`Неподдерживаемый файл в данных: ${rel}`);
  }
  return out.sort();
}

async function cloneTree(from, to) {
  await mkdir(to, { recursive: true, mode: 0o700 });
  if (!existsSync(from)) return;
  for (const rel of await listFiles(from)) {
    const dest = join(to, rel);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await copyFile(join(from, rel), dest);
    await chmod(dest, 0o600);
  }
}

// SHA-256 файла в шестнадцатеричном виде; файл читается потоком, целиком в память не попадает
const sha256 = path =>
  new Promise((done, failed) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('error', failed)
      .on('data', chunk => hash.update(chunk))
      .on('end', () => done(hash.digest('hex')));
  });

async function assertIntegrity(dbFile, message) {
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    if (db.pragma('integrity_check')[0]?.integrity_check !== 'ok') throw new Error(message);
  } finally {
    db.close();
  }
}

const isDbName = name => name === DB_NAME || name === OLD_DB_NAME;
const isSafeUploadPath = name =>
  name.startsWith('uploads/') &&
  !name.includes('\\') &&
  name.split('/').every(part => part && part !== '.' && part !== '..');

export async function verifyBackup(folder) {
  const base = resolve(folder);
  const manifest = JSON.parse(await readFile(join(base, 'manifest.json'), 'utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.files))
    throw new Error('Неподдерживаемый формат резервной копии');

  const listed = manifest.files.map(entry => entry.path);
  const dbFiles = listed.filter(isDbName);
  const listOk =
    dbFiles.length === 1 &&
    new Set(listed).size === listed.length &&
    listed.every(name => typeof name === 'string' && (isDbName(name) || isSafeUploadPath(name)));
  if (!listOk) throw new Error('Некорректный список файлов резервной копии');

  const actual = (await listFiles(base)).filter(name => name !== 'manifest.json');
  if (JSON.stringify(actual) !== JSON.stringify([...listed].sort())) throw new Error('Состав резервной копии изменён');

  for (const entry of manifest.files) {
    const file = join(base, entry.path);
    if ((await stat(file)).size !== entry.bytes || (await sha256(file)) !== entry.sha256)
      throw new Error(`Повреждён файл: ${entry.path}`);
  }
  await assertIntegrity(join(base, dbFiles[0]), 'SQLite: проверка целостности не пройдена');
  return { createdAt: manifest.createdAt, files: manifest.files.length };
}

// Имя копии без префикса: дальше идёт время в ISO, по нему копии разных поколений сравниваются между собой.
const copyStamp = name => name.slice(COPY_PREFIXES.find(prefix => name.startsWith(prefix)).length);

// Хранит keep свежих копий (оба префикса вместе); keep = 0 — не удалять. Недоделанные .tmp-… старше суток убирает всегда.
export async function pruneBackups(parent, keep) {
  const entries = await readdir(parent, { withFileTypes: true });
  const dirs = entries.filter(e => e.isDirectory());
  if (Number.isSafeInteger(keep) && keep > 0) {
    const copies = dirs
      .filter(e => COPY_PREFIXES.some(prefix => e.name.startsWith(prefix)))
      .map(e => e.name)
      .sort((a, b) => copyStamp(a).localeCompare(copyStamp(b)));
    for (const name of copies.slice(0, Math.max(0, copies.length - keep)))
      await rm(join(parent, name), { recursive: true, force: true });
  }
  for (const e of dirs.filter(e => e.name.startsWith(TMP_PREFIX))) {
    const idle = Date.now() - (await stat(join(parent, e.name))).mtimeMs;
    if (idle > DAY_MS) await rm(join(parent, e.name), { recursive: true, force: true });
  }
}

export async function createBackup({ database, uploads, destination = join(root, 'backups') } = {}) {
  const defaults = defaultPaths();
  database = resolve(database || defaults.database);
  uploads = resolve(uploads || defaults.uploads);
  if (!existsSync(database)) throw new Error(`База не найдена: ${database}`);

  const parent = resolve(destination);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  // собираем в .tmp-…, переименовываем после проверки: ночной restic не увидит недоделанную копию
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `today-crm-${stamp}-${randomBytes(3).toString('hex')}`;
  const finalDir = join(parent, name);
  const workDir = join(parent, `${TMP_PREFIX}${name}`);
  const dbCopy = join(workDir, DB_NAME);
  await mkdir(workDir, { mode: 0o700 });
  try {
    const live = new Database(database, { readonly: true, fileMustExist: true });
    try {
      await live.backup(dbCopy);
    } finally {
      live.close();
    }
    // в копии журнал WAL не нужен: один файл базы
    const copy = new Database(dbCopy);
    try {
      copy.pragma('journal_mode = DELETE');
    } finally {
      copy.close();
    }
    await cloneTree(uploads, join(workDir, 'uploads'));

    const manifest = { version: 1, createdAt: new Date().toISOString(), files: [] };
    for (const path of await listFiles(workDir)) {
      const file = join(workDir, path);
      manifest.files.push({ path, bytes: (await stat(file)).size, sha256: await sha256(file) });
    }
    await writeFile(join(workDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    await verifyBackup(workDir);
    await rename(workDir, finalDir);
    await pruneBackups(parent, Number(setting('BACKUP_KEEP') || 0));
    return finalDir;
  } catch (err) {
    await rm(workDir, { recursive: true, force: true });
    throw err;
  }
}

// путь к копии, которая прошла проверку: из испорченной копии ничего не разворачиваем и ничего не двигаем
async function checkedCopy(folder) {
  const base = resolve(folder);
  return verifyBackup(base).then(() => base);
}

export async function restoreBackup(folder, { database, uploads } = {}) {
  const base = await checkedCopy(folder);
  const defaults = defaultPaths();
  database = resolve(database || defaults.database);
  uploads = resolve(uploads || defaults.uploads);
  if ((await exists(database)) || (await exists(uploads)))
    throw new Error(
      'Путь восстановления уже существует. Остановите CRM и сначала переместите текущие данные в безопасное место.',
    );
  await mkdir(dirname(database), { recursive: true, mode: 0o700 });
  await mkdir(dirname(uploads), { recursive: true, mode: 0o700 });

  // файл базы в копии называется по-старому или по-новому; куда его положить, решает вызывающий
  const sourceDb = (await exists(join(base, DB_NAME))) ? join(base, DB_NAME) : join(base, OLD_DB_NAME);
  let uploadsDone = false;
  let databaseDone = false;
  try {
    await mkdir(uploads, { mode: 0o700 });
    uploadsDone = true;
    await cloneTree(join(base, 'uploads'), uploads);
    await copyFile(sourceDb, database, constants.COPYFILE_EXCL);
    databaseDone = true;
    await chmod(database, 0o600);
    await assertIntegrity(database, 'Восстановленная база повреждена');
  } catch (err) {
    if (databaseDone) await rm(database, { force: true });
    if (uploadsDone) await rm(uploads, { recursive: true, force: true });
    throw err;
  }
  return { database, uploads };
}

// Откат неудачного обновления (deploy/updater/updater.mjs): база и файлы уходят в before-restore-<время> рядом с базой,
// ничего не стирается; затем копия разворачивается на их место. Не получилось: всё возвращается обратно.
export async function replaceFromBackup(folder, { database, uploads } = {}) {
  const defaults = defaultPaths();
  database = resolve(database || defaults.database);
  uploads = resolve(uploads || defaults.uploads);
  await checkedCopy(folder);

  const dataDir = dirname(database);
  const aside = join(dataDir, `before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await mkdir(aside, { mode: 0o700 });
  const moved = [];
  try {
    for (const path of [database, `${database}-wal`, `${database}-shm`, uploads]) {
      if (!(await exists(path))) continue;
      const target = join(aside, path === uploads ? 'uploads' : path.slice(dataDir.length + 1));
      await rename(path, target);
      moved.push([path, target]);
    }
    await restoreBackup(folder, { database, uploads });
  } catch (err) {
    for (const [path, target] of moved.reverse()) await rename(target, path).catch(() => {});
    throw err;
  }
  return aside;
}

const USAGE = 'Использование: backup.mjs create [каталог] | verify <копия> | restore <копия> | replace <копия>';

async function cli(action, path) {
  const needFolder = () => {
    if (!path) throw new Error('Укажите каталог копии');
    return path;
  };
  switch (action) {
    case 'create':
      return createBackup({ destination: path });
    case 'verify':
      return verifyBackup(needFolder());
    case 'restore':
      return restoreBackup(needFolder());
    case 'replace':
      return replaceFromBackup(needFolder());
    default:
      throw new Error(USAGE);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(await cli(...process.argv.slice(2, 4)));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
