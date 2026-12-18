import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

// условие проверки безопасности: гость-администратор живёт только в образе демо
test('today CRM: публичное демо не запускается вне образа демо', () => {
  const env = { ...process.env };
  delete env.VITE_PUBLIC_DEMO;
  const run = spawnSync(process.execPath, ['scripts/public-demo.mjs'], {
    env: { ...env, DEMO_DIR: '/nonexistent-today-demo' },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /только в образе демо/);
});
test('today CRM: гость демо создаётся только скриптом демо, не сервером', () => {
  const files = readdirSync('server', { recursive: true }).filter(f => f.endsWith('.js'));
  assert.ok(
    files.some(f => f.startsWith('routes')),
    'маршруты в server/routes проверяются тоже',
  );
  for (const f of files) assert.ok(!readFileSync(`server/${f}`, 'utf8').includes('Гость демо'), f);
  const demo = readFileSync('scripts/public-demo.mjs', 'utf8');
  assert.ok(
    demo.indexOf("process.env.VITE_PUBLIC_DEMO !== '1'") < demo.indexOf("'Гость демо'"),
    'проверка образа стоит до создания гостя',
  );
});

test('today CRM: признак образа демо есть в итоговом образе, иначе демо не стартует', () => {
  const docker = readFileSync('Dockerfile', 'utf8'),
    last = docker.slice(docker.lastIndexOf('\nFROM '));
  assert.match(last, /ARG VITE_PUBLIC_DEMO=0/);
  assert.match(last, /ENV VITE_PUBLIC_DEMO=\$\{VITE_PUBLIC_DEMO\}/);
});
