// Обновления (server/updates.js, deploy/updater/updater.mjs)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import {
  isNewer,
  normalizeRelease,
  parseVersion,
  checkUpdates,
  knownUpdate,
  requestUpdate,
  resetUpdatesCache,
  updaterState,
  UpdateError,
} from '../server/updates.js';
import { execRun, runUpdate, setEnv, settings, settingsProblem } from '../deploy/updater/updater.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const bump = v =>
  v
    .split('.')
    .map((n, i) => (i === 1 ? Number(n) + 1 : i === 2 ? 0 : n))
    .join('.');

test('версии: только выпуски x.y.z, сравнение по числам', () => {
  assert.deepEqual(parseVersion('v1.10.2'), [1, 10, 2]);
  assert.equal(parseVersion('1.2.3-beta'), null);
  assert.equal(parseVersion('1.2'), null);
  assert.ok(isNewer('0.10.0', '0.9.9'));
  assert.ok(!isNewer('0.3.0', '0.3.0'));
  assert.ok(!isNewer('мусор', '0.1.0'));
});

test('выпуск из ленты: черновики и пред-выпуски не ставим, ссылка только на github.com', () => {
  assert.equal(normalizeRelease({ tag_name: 'v1.0.0', draft: true }), null);
  assert.equal(normalizeRelease({ tag_name: 'v1.0.0-rc1' }), null);
  const release = normalizeRelease({
    tag_name: 'v1.2.0',
    body: 'Новое\r\n- пункт',
    html_url: 'https://evil.example/x',
  });
  assert.equal(release.version, '1.2.0');
  assert.equal(release.notes, 'Новое\n- пункт');
  assert.equal(release.url, '');
});

test('лента и заявка на обновление', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-updates-'));
  const next = bump(pkg.version);
  const feed = join(dir, 'feed.json'),
    shared = join(dir, 'updater');
  writeFileSync(feed, JSON.stringify({ tag_name: `v${next}`, name: 'Выпуск', body: 'Что нового' }));
  const before = { ...process.env };
  try {
    process.env.TODAY_CRM_UPDATE_FEED = 'off';
    resetUpdatesCache();
    assert.equal((await checkUpdates({ force: true })).feed, false);
    process.env.TODAY_CRM_UPDATE_FEED = 'http://plain.example/feed';
    assert.match((await checkUpdates({ force: true })).error, /https/);
    process.env.TODAY_CRM_UPDATE_FEED = `file:${feed}`;
    const check = await checkUpdates({ force: true });
    assert.equal(check.latest.version, next);
    assert.equal(knownUpdate().version, next);
    // обновлятора нет — заявка не принимается
    delete process.env.TODAY_CRM_UPDATER_DIR;
    assert.throws(
      () => requestUpdate(next, { name: 'Админ' }),
      e => e instanceof UpdateError && e.status === 400,
    );
    process.env.TODAY_CRM_UPDATER_DIR = shared;
    (await import('node:fs')).mkdirSync(shared);
    // обновлятор не запущен (нет пульса)
    assert.throws(
      () => requestUpdate(next, {}),
      e => e.status === 503,
    );
    writeFileSync(join(shared, 'heartbeat.json'), JSON.stringify({ at: new Date().toISOString() }));
    assert.throws(
      () => requestUpdate('9.9.9', {}),
      e => e.status === 409,
    );
    const request = requestUpdate(`v${next}`, { name: 'Админ' });
    assert.equal(request.version, next);
    assert.equal(request.from_version, pkg.version);
    assert.ok(existsSync(join(shared, 'request.json')));
    assert.ok(updaterState().pending);
    assert.throws(() => requestUpdate(next, {}), /уже идёт/);
  } finally {
    process.env = before;
    resetUpdatesCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('.env: значения заменяются или дописываются', () => {
  assert.equal(
    setEnv('A=1\nTODAY_CRM_VERSION=0.3.0\n', { TODAY_CRM_VERSION: '0.4.0', TODAY_CRM_IMAGE: 'r@sha256:1' }),
    'A=1\nTODAY_CRM_VERSION=0.4.0\nTODAY_CRM_IMAGE=r@sha256:1\n',
  );
  assert.equal(setEnv('A=1', { TODAY_CRM_VERSION: '0.4.0' }), 'A=1\nTODAY_CRM_VERSION=0.4.0\n');
});

// Проверка безопасности: подписант — строгое выражение от ^ до $ с экранированными точками
test('обновлятор: настройки подписи проверяются строго', () => {
  const ok = {
    repo: 'ghcr.io/today/today-crm',
    identity:
      '^https://github\\.com/today/today-crm/\\.github/workflows/release\\.yml@refs/tags/v[0-9]+\\.[0-9]+\\.[0-9]+$',
    repository: 'today/today-crm',
  };
  assert.equal(settingsProblem(ok), '');
  assert.match(settingsProblem({ ...ok, identity: 'https://github\\.com/today/.*' }), /\^/);
  assert.match(
    settingsProblem({ ...ok, identity: '^https://github.com/today/today-crm/.github/workflows/release.yml@.*$' }),
    /экранированы/,
  );
  assert.match(settingsProblem({ ...ok, repository: '' }), /COSIGN_REPOSITORY/);
  assert.match(settingsProblem({ ...ok, repo: '' }), /IMAGE_REPO/);
});

// обновлятор с поддельным Docker: какие команды и в каком порядке, откат при неудаче
function fakeDocker({ healthyAfterSwitch = true, cosignOk = true, telegram = false } = {}) {
  const calls = [];
  let switched = 0;
  const files = { '/project/.env': 'TODAY_CRM_VERSION=0.3.0\nTODAY_CRM_IMAGE=ghcr.io/today/today-crm:0.3.0\n' };
  const digest = `ghcr.io/today/today-crm@sha256:${'a'.repeat(64)}`;
  const run = async (cmd, args, options) => {
    calls.push([cmd, ...args].join(' '));
    // compose ищет COMPOSE_FILE (compose.updates.yaml) от текущей папки: команды — из папки проекта
    if (args[0] === 'compose') assert.equal(options?.cwd, args[2]);
    if (cmd === 'cosign') return { code: cosignOk ? 0 : 1, stdout: '', stderr: 'no signatures found' };
    if (args.includes('scripts/backup.mjs') && args.includes('create'))
      return { code: 0, stdout: '/app/backups/opencrm-1\n' };
    if (args.includes('up')) switched++;
    if (args[0] === 'image')
      return { code: 0, stdout: JSON.stringify(['other/repo@sha256:' + 'b'.repeat(64), digest]) };
    if (args[0] === 'inspect') {
      const ok = files['/project/.env'].includes('0.3.0') ? true : healthyAfterSwitch;
      return { code: 0, stdout: ok ? 'healthy\n' : 'unhealthy\n' };
    }
    if (args.includes('ps')) return { code: 0, stdout: 'abc\n' };
    // compose config: образ CRM — из текущего .env (как подставляет compose); коннектор — на том же образе
    if (args.includes('config') && telegram) {
      const image = /TODAY_CRM_IMAGE=(.*)/.exec(files['/project/.env'])[1];
      const services = { 'today-crm': { image }, telegram: { image }, updater: { image: 'today-crm-updater:x' } };
      return { code: 0, stdout: JSON.stringify({ services }) };
    }
    return { code: 0, stdout: '' };
  };
  const fs = {
    readFile: async path => files[path],
    writeFile: async (path, text) => {
      files[path] = text;
    },
  };
  return { calls, files, run, fs, digest, switched: () => switched };
}
const cfg = {
  ...settings({}),
  repo: 'ghcr.io/today/today-crm',
  identity:
    '^https://github\\.com/today/today-crm/\\.github/workflows/release\\.yml@refs/tags/v[0-9]+\\.[0-9]+\\.[0-9]+$',
  repository: 'today/today-crm',
  healthSeconds: 6,
};
const request = { id: 'r1', version: '0.4.0', from_version: '0.3.0' };
const noSleep = async () => {};

test('обновлятор: копия, образ, подпись, перезапуск, проверка', async () => {
  const docker = fakeDocker();
  const reports = [];
  const result = await runUpdate(request, { cfg, ...docker, sleep: noSleep, report: s => reports.push(s) });
  assert.equal(result.state, 'done');
  assert.deepEqual(
    result.steps.map(s => s.name),
    ['backup', 'download', 'verify', 'switch', 'check'],
  );
  // в .env и в проверку подписи — ровно скачанный digest
  assert.equal(docker.files['/project/.env'], `TODAY_CRM_VERSION=0.4.0\nTODAY_CRM_IMAGE=${docker.digest}\n`);
  assert.match(docker.files['/project/.env.before-update'], /TODAY_CRM_VERSION=0\.3\.0/);
  assert.ok(docker.calls.some(c => c.startsWith('cosign verify') && c.endsWith(docker.digest)));
  assert.ok(docker.calls.some(c => c.includes('--certificate-github-workflow-repository today/today-crm')));
  const order = docker.calls.map(c => c.split(' ').slice(0, 2).join(' '));
  assert.ok(
    order.indexOf('cosign verify') < docker.calls.findIndex(c => c.includes(' up -d')),
    'подпись — до перезапуска',
  );
  assert.ok(reports.length >= 5);
});

test('обновлятор: коннектор Telegram на образе CRM перезапускается вместе с ней, и при откате тоже', async () => {
  const docker = fakeDocker({ telegram: true });
  const done = await runUpdate(request, { cfg, ...docker, sleep: noSleep, report: () => {} });
  assert.equal(done.state, 'done');
  const up = docker.calls.filter(c => c.includes(' up -d'));
  assert.deepEqual(up, ['docker compose --project-directory /project up -d today-crm telegram']);
  // новая версия не поднялась: прежний образ возвращается обоим, обновлятор не трогаем
  const failing = fakeDocker({ telegram: true, healthyAfterSwitch: false });
  const back = await runUpdate(request, { cfg, ...failing, sleep: noSleep, report: () => {} });
  assert.equal(back.state, 'rolled-back');
  const ups = failing.calls.filter(c => c.includes(' up -d'));
  assert.equal(ups.length, 2);
  assert.ok(
    ups.every(c => c.endsWith(' today-crm telegram')),
    ups.join('\n'),
  );
});

test('обновлятор: подпись не подтверждена — CRM не трогаем', async () => {
  const docker = fakeDocker({ cosignOk: false });
  const result = await runUpdate(request, { cfg, ...docker, sleep: noSleep, report: () => {} });
  assert.equal(result.state, 'failed');
  assert.match(result.message, /Подпись/);
  assert.equal(docker.switched(), 0);
  assert.match(docker.files['/project/.env'], /TODAY_CRM_VERSION=0\.3\.0/);
});

test('обновлятор: новая версия не поднялась — откат версии и базы из копии', async () => {
  const docker = fakeDocker({ healthyAfterSwitch: false });
  const result = await runUpdate(request, { cfg, ...docker, sleep: noSleep, report: () => {} });
  assert.equal(result.state, 'rolled-back');
  assert.match(docker.files['/project/.env'], /TODAY_CRM_IMAGE=ghcr\.io\/today\/today-crm:0\.3\.0/);
  assert.ok(docker.calls.some(c => c.includes('backup.mjs replace /app/backups/opencrm-1')));
});

test('обновлятор: без проверки подписи не обновляет', async () => {
  const docker = fakeDocker();
  const result = await runUpdate(request, {
    cfg: { ...cfg, identity: '' },
    ...docker,
    sleep: noSleep,
    report: () => {},
  });
  assert.equal(result.state, 'failed');
  assert.equal(docker.calls.length, 0);
});

// Проверка безопасности: заявку могут написать в обход CRM — на старую или ту же версию не ставим
test('обновлятор: на старую версию не откатывается', async () => {
  for (const version of ['0.2.9', '0.3.0']) {
    const docker = fakeDocker();
    const result = await runUpdate({ ...request, version }, { cfg, ...docker, sleep: noSleep, report: () => {} });
    assert.equal(result.state, 'failed');
    assert.match(result.message, /не новее/);
    assert.equal(docker.calls.length, 0);
  }
});

test('обновлятор: странный путь копии — стоп', async () => {
  const docker = fakeDocker();
  const run = async (cmd, args, options) =>
    args.includes('create') ? { code: 0, stdout: '/app/backups/../data\n' } : docker.run(cmd, args, options);
  const result = await runUpdate(request, { cfg, ...docker, run, sleep: noSleep, report: () => {} });
  assert.equal(result.state, 'failed');
  assert.match(result.message, /путь копии/);
});

test('красная цифра «Обновления»: до открытия раздела с этой версией', async () => {
  const { updateBadge, markUpdateSeen } = await import('../server/updates.js');
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, update_seen_version TEXT NOT NULL DEFAULT '')");
  db.prepare('INSERT INTO users (id) VALUES (1)').run();
  const dir = mkdtempSync(join(tmpdir(), 'today-crm-badge-'));
  const feed = join(dir, 'feed.json');
  writeFileSync(feed, JSON.stringify({ tag_name: `v${bump(pkg.version)}` }));
  const before = process.env.TODAY_CRM_UPDATE_FEED;
  try {
    process.env.TODAY_CRM_UPDATE_FEED = `file:${feed}`;
    resetUpdatesCache();
    await checkUpdates({ force: true });
    // кому показывать цифру, решает маршрут по праву settings.maintenance (tests/access-no-legacy.test.js)
    const admin = { id: 1 };
    assert.equal(updateBadge(db, admin).due, true);
    markUpdateSeen(db, admin);
    assert.equal(updateBadge(db, admin).due, false);
  } finally {
    process.env.TODAY_CRM_UPDATE_FEED = before;
    resetUpdatesCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

// режим git: настоящий git (клон и «удалённый» репозиторий во временной папке), поддельный Docker
describe('обновлятор в режиме git', () => {
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const pkgJson = version => JSON.stringify({ name: 'today-crm', version }, null, 2) + '\n';
  let root;
  function setup({ tagVersion = '0.4.0', pkgVersion = tagVersion } = {}) {
    root = mkdtempSync(join(tmpdir(), 'today-crm-git-update-'));
    const remote = join(root, 'remote.git'),
      work = join(root, 'work'),
      project = join(root, 'project');
    sh(root, 'init', '-q', '--bare', '-b', 'main', remote);
    sh(root, 'clone', '-q', remote, work);
    for (const [k, v] of [
      ['user.email', 't@example.com'],
      ['user.name', 't'],
      ['commit.gpgsign', 'false'],
      ['tag.gpgsign', 'false'],
    ])
      sh(work, 'config', k, v);
    writeFileSync(join(work, 'package.json'), pkgJson('0.3.0'));
    sh(work, 'add', '.');
    sh(work, 'commit', '-q', '-m', '0.3.0');
    sh(work, 'push', '-q', 'origin', 'main');
    sh(root, 'clone', '-q', remote, project);
    // выпуск появился в «GitHub» после установки
    writeFileSync(join(work, 'package.json'), pkgJson(pkgVersion));
    sh(work, 'commit', '-q', '-am', pkgVersion);
    sh(work, 'tag', '-a', `v${tagVersion}`, '-m', `today CRM ${tagVersion}`);
    sh(work, 'push', '-q', 'origin', 'main', `v${tagVersion}`);
    return { project, work, release: sh(work, 'rev-parse', 'HEAD'), installed: sh(project, 'rev-parse', 'HEAD') };
  }
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function fakeDockerGit({ healthyAfterSwitch = true, buildOk = true } = {}) {
    const calls = [];
    let switched = false;
    const run = async (cmd, args, options) => {
      if (cmd === 'git') return execRun(cmd, args, options);
      calls.push([cmd, ...args].join(' '));
      // compose ищет COMPOSE_FILE от текущей папки: команды — из папки проекта
      if (args[0] === 'compose') assert.equal(options?.cwd, args[2]);
      if (args.includes('scripts/backup.mjs') && args.includes('create'))
        return { code: 0, stdout: '/app/backups/today-crm-1\n' };
      if (args.includes('build')) return buildOk ? { code: 0, stdout: '' } : { code: 1, stderr: 'npm ci failed' };
      if (args.includes('up') && !calls.some(c => c.includes('backup.mjs replace'))) switched = true;
      if (args.includes('replace')) switched = false;
      if (args.includes('ps')) return { code: 0, stdout: 'abc\n' };
      if (args[0] === 'inspect' && args[2] === '{{.Image}} {{.Config.Image}}')
        return { code: 0, stdout: `sha256:${'c'.repeat(64)} today-crm:local\n` };
      if (args[0] === 'inspect')
        return { code: 0, stdout: !switched || healthyAfterSwitch ? 'healthy\n' : 'unhealthy\n' };
      return { code: 0, stdout: '' };
    };
    return { calls, run };
  }
  const gitCfg = project => ({ ...settings({ UPDATE_MODE: 'git', PROJECT_DIR: project }), healthSeconds: 6 });

  test('тег выпуска: копия, скачивание, сверка версии, сборка, перезапуск', async () => {
    const { project, release } = setup();
    const docker = fakeDockerGit();
    const result = await runUpdate(request, {
      cfg: gitCfg(project),
      run: docker.run,
      sleep: noSleep,
      report: () => {},
    });
    assert.equal(result.state, 'done', result.message);
    assert.deepEqual(
      result.steps.map(s => s.name),
      ['backup', 'fetch', 'verify-tag', 'build', 'switch', 'check'],
    );
    assert.equal(sh(project, 'rev-parse', 'HEAD'), release);
    assert.equal(result.commit, release);
    assert.ok(
      docker.calls.some(c => c.endsWith(`build --build-arg TODAY_CRM_COMMIT=${release.slice(0, 7)} today-crm`)),
    );
    assert.ok(docker.calls.some(c => c.endsWith('up -d --no-build today-crm')));
    assert.ok(
      docker.calls.findIndex(c => c.includes('backup.mjs create')) < docker.calls.findIndex(c => c.includes(' build ')),
    );
  });

  test('правки в файлах из git не затираем', async () => {
    const { project, installed } = setup();
    writeFileSync(join(project, 'package.json'), pkgJson('0.3.0') + ' ');
    const docker = fakeDockerGit();
    const result = await runUpdate(request, {
      cfg: gitCfg(project),
      run: docker.run,
      sleep: noSleep,
      report: () => {},
    });
    assert.equal(result.state, 'failed');
    assert.match(result.message, /изменены файлы из git/);
    assert.equal(sh(project, 'rev-parse', 'HEAD'), installed);
    assert.equal(docker.calls.length, 0);
  });

  test('версия в package.json тега не совпала — не собираем', async () => {
    const { project, installed } = setup({ tagVersion: '0.4.0', pkgVersion: '0.3.5' });
    const docker = fakeDockerGit();
    const result = await runUpdate(request, {
      cfg: gitCfg(project),
      run: docker.run,
      sleep: noSleep,
      report: () => {},
    });
    assert.equal(result.state, 'failed');
    assert.match(result.message, /версия 0\.3\.5/);
    assert.equal(sh(project, 'rev-parse', 'HEAD'), installed);
    assert.ok(!docker.calls.some(c => c.includes(' build ') || c.includes(' up ')));
  });

  test('новая версия не поднялась — прежний код, прежний образ, база из копии', async () => {
    const { project, installed } = setup();
    const docker = fakeDockerGit({ healthyAfterSwitch: false });
    const reports = [];
    const result = await runUpdate(request, {
      cfg: gitCfg(project),
      run: docker.run,
      sleep: noSleep,
      report: r => reports.push(r),
    });
    assert.equal(result.state, 'rolled-back', result.message);
    // пока шёл откат, обновление считалось идущим: новую заявку CRM не приняла бы
    assert.ok(reports.some(r => r.step === 'rollback' && r.state === 'running'));
    assert.equal(sh(project, 'rev-parse', 'HEAD'), installed);
    assert.equal(sh(project, 'symbolic-ref', '--short', 'HEAD'), 'main');
    // containerd (Docker 29) удаляет образ без тега сразу: прежний держим под тегом before-update до сборки
    const kept = docker.calls.indexOf(`docker tag sha256:${'c'.repeat(64)} today-crm:before-update`);
    assert.ok(kept >= 0 && kept < docker.calls.findIndex(c => c.includes(' build ')));
    assert.ok(docker.calls.includes('docker tag today-crm:before-update today-crm:local'));
    assert.ok(docker.calls.some(c => c.includes('backup.mjs replace /app/backups/today-crm-1')));
  });

  test('сборка упала — CRM не перезапускаем, код возвращаем', async () => {
    const { project, installed } = setup();
    const docker = fakeDockerGit({ buildOk: false });
    const result = await runUpdate(request, {
      cfg: gitCfg(project),
      run: docker.run,
      sleep: noSleep,
      report: () => {},
    });
    assert.equal(result.state, 'rolled-back');
    assert.match(result.message, /не собралась.*CRM не перезапускали/);
    assert.equal(sh(project, 'rev-parse', 'HEAD'), installed);
    assert.ok(!docker.calls.some(c => c.includes(' up ') || c.includes(' stop ')));
  });

  test('на старую или ту же версию не ставит; GIT_REMOTE без ключей и локальных путей', async () => {
    const { project } = setup();
    for (const version of ['0.2.9', '0.3.0']) {
      const docker = fakeDockerGit();
      const cfg = gitCfg(project);
      const result = await runUpdate(
        { ...request, version },
        { cfg, run: docker.run, sleep: noSleep, report: () => {} },
      );
      assert.match(result.message, /не новее/);
      assert.equal(docker.calls.length, 0);
    }
    const cfg = gitCfg(project);
    assert.equal(settingsProblem(cfg), '');
    assert.equal(settingsProblem({ ...cfg, remote: 'https://github.com/today-crm-official/today-crm.git' }), '');
    for (const remote of ['--upload-pack=touch /tmp/x', 'file:///tmp/x', '/tmp/x', 'ext::sh -c x', 'http://x/y'])
      assert.match(settingsProblem({ ...cfg, remote }), /GIT_REMOTE/, remote);
    assert.match(settingsProblem({ ...cfg, mode: 'zip' }), /UPDATE_MODE/);
  });
});
