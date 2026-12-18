// Настольная обёртка today CRM. Сервер и интерфейс берём из текущего дерева проекта.
/* global process, console */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { rebuild } from '@electron/rebuild';

const desktop = import.meta.dirname;
const root = dirname(desktop);
const runtime = join(desktop, 'out', 'runtime');
const lockfile = 'package-lock.json';
const { devDependencies } = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));

function npm(args, cwd, env = process.env) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm ${args[0]} завершился с кодом ${result.status ?? result.signal}`);
}

await mkdir(runtime, { recursive: true });
const dockerfile = await readFile(join(root, 'Dockerfile'), 'utf8');
const shared = [...dockerfile.matchAll(/^COPY --from=build .* \/app\/(src\/\S+) \.\/.+$/gm)].map(([, path]) => path);
if (!shared.length) throw new Error('В Dockerfile не найдены модули src/ для рабочего образа');

for (const path of ['server', 'src', 'scripts', 'vendor', 'mcp'])
  await rm(join(runtime, path), { recursive: true, force: true });
for (const path of [
  'package.json',
  lockfile,
  'server',
  'vendor',
  ...shared,
  'scripts/backup.mjs',
  'mcp/today_crm_mcp.py',
  'mcp/opencrm_mcp.py',
  'LICENSE',
  'NOTICE',
]) {
  const destination = join(runtime, path);
  await mkdir(dirname(destination), { recursive: true });
  await cp(join(root, path), destination, { recursive: true });
}
await cp(join(desktop, 'runtime-entry.js'), join(runtime, 'desktop-entry.cjs'));

npm(['run', 'build', '--', '--outDir', join(runtime, 'dist')], root, {
  ...process.env,
  TODAY_CRM_BASE_PATH: '/',
  VITE_PUBLIC_DEMO: '0',
});

// Сборка для показа (prepare.js --demo) несёт вымышленные данные scripts/demo.mjs. Приложение копирует их в пустой
// профиль при первом запуске. Обычная сборка папку удаляет, чтобы демо не попало в рабочую версию.
const demo = join(runtime, 'demo');
await rm(demo, { recursive: true, force: true });
if (process.argv.includes('--demo')) {
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'demo.mjs'), '--export', demo], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Демо-данные не собраны: код ${result.status ?? result.signal}`);
}

const stamp = join(runtime, '..', 'electron-deps');
const sqlite = join(runtime, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
const dependencyKey = createHash('sha256')
  .update(await readFile(join(runtime, lockfile)))
  .update(`${devDependencies.electron}:${process.platform}:${process.arch}`)
  .digest('hex');
if (!existsSync(sqlite) || !existsSync(stamp) || (await readFile(stamp, 'utf8')) !== dependencyKey) {
  await rm(stamp, { force: true });
  npm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], runtime);
  console.log(`Сборка better-sqlite3 под Electron ${devDependencies.electron} (${process.arch})`);
  // На macOS gyp-mac-tool нужен Python с рабочим plistlib. Системный Python поставляется с инструментами Xcode.
  if (process.platform === 'darwin' && !process.env.npm_config_python) process.env.PYTHON ||= '/usr/bin/python3';
  await rebuild({
    buildPath: runtime,
    electronVersion: devDependencies.electron,
    onlyModules: ['better-sqlite3'],
    force: true,
    buildFromSource: true,
  });
  if (!existsSync(sqlite)) throw new Error('После сборки не найден better_sqlite3.node');
  await writeFile(stamp, dependencyKey);
}
