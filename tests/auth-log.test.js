// Журнал неудачных входов для fail2ban (server/auth-log.js, docs/admin/fail2ban.md, contrib/fail2ban/): одна строка
// «today-crm: auth_fail ip=<адрес> where=login|invite|setup» на неудачу входа, приглашения и первой настройки, без
// почты; успешный вход строку не пишет. Строка — в stdout и, при AUTH_LOG_FILE, в файл с отметкой времени ISO.
// Фильтр fail2ban из поставки разбирает строки файла: та же регулярка проверяется здесь.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const logDir = mkdtempSync(join(tmpdir(), 'today-crm-auth-log-'));
// папки ещё нет: CRM создаёт её сама
const logFile = join(logDir, 'nested', 'auth.log');
process.env.AUTH_LOG_FILE = logFile;
process.env.TODAY_CRM_GUESTS = '1';
const { startServer } = await import('./access-helpers.mjs');
const t = await startServer('auth-log');
const { call, owner } = t;
const { cleanIp, authFailLine } = await import('../server/auth-log.js');
const { loginFailures } = await import('../server/core.js');

// строки stdout, которые CRM напишет за время fn
async function stdoutOf(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => {
    lines.push(args.join(' '));
  };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines.filter(line => line.includes('auth_fail'));
}
const fileLines = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
// файл дописывается без ожидания запроса: ждём нужное число строк
async function waitLines(count) {
  for (let i = 0; i < 100 && fileLines().length < count; i++) await new Promise(resolve => setTimeout(resolve, 10));
  return fileLines();
}
const LINE = /^today-crm: auth_fail ip=(\S+) where=(login|invite|setup)$/;

test('неудачный вход — строка login без почты; успешный — ни строки', async () => {
  loginFailures.clear();
  const secret = 'tainaya-pochta@example.test';
  const failed = await stdoutOf(async () => {
    assert.equal((await call('', 'POST', '/login', { email: secret, password: 'wrong-password' })).status, 401);
    assert.equal(
      (await call('', 'POST', '/login', { email: 'admin@example.test', password: 'wrong-password' })).status,
      401,
    );
  });
  assert.equal(failed.length, 2, JSON.stringify(failed));
  for (const line of failed) {
    assert.match(line, LINE);
    assert.equal(line.match(LINE)[2], 'login');
    assert.ok(!line.includes('@') && !line.includes('tainaya'), `в строке нет почты: ${line}`);
  }
  // адрес — настоящий адрес клиента (тест ходит с 127.0.0.1), без «::ffff:»
  assert.equal(failed[0].match(LINE)[1], '127.0.0.1');
  const ok = await stdoutOf(async () => {
    assert.equal(
      (await call('', 'POST', '/login', { email: 'admin@example.test', password: 'passphrase-for-tests' })).status,
      200,
    );
  });
  assert.deepEqual(ok, [], 'успешный вход строку не пишет');
  loginFailures.clear();
});

test('неверная ссылка приглашения и повторная настройка — строки invite и setup', async () => {
  loginFailures.clear();
  const lines = await stdoutOf(async () => {
    assert.equal((await call('', 'GET', `/invite/${randomBytes(32).toString('base64url')}`)).status, 404);
    assert.equal((await call('', 'POST', '/invite/short', { name: 'Г', email: 'g@example.test' })).status, 404);
    const setup = await call('', 'POST', '/setup', {
      name: 'Чужой',
      email: 'chuzhoy@example.test',
      password: 'passphrase-for-tests',
    });
    assert.equal(setup.status, 409);
  });
  assert.deepEqual(
    lines.map(line => line.match(LINE)?.[2]),
    ['invite', 'invite', 'setup'],
  );
  assert.ok(lines.every(line => !line.includes('@')));
  // живая ссылка, открытая как надо, строку не пишет
  const role = (await call(owner, 'GET', '/roles')).body.find(r => r.builtin === 'guest');
  const pipe = await t.newPipeline('Воронка журнала');
  const sent = await call(owner, 'POST', '/invites', {
    role_id: role.id,
    pipeline_ids: [pipe.id],
    access: { days: 14 },
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const quiet = await stdoutOf(async () => {
    assert.equal((await call('', 'GET', `/invite/${sent.body.token}`)).status, 200);
  });
  assert.deepEqual(quiet, []);
  // занятая почта при принятии — неудача по ссылке, строка invite без почты
  const taken = await stdoutOf(async () => {
    const r = await call('', 'POST', `/invite/${sent.body.token}`, {
      name: 'Гость',
      email: 'admin@example.test',
      password: 'guest-password',
    });
    assert.equal(r.status, 409);
  });
  assert.equal(taken.length, 1);
  assert.equal(taken[0], 'today-crm: auth_fail ip=127.0.0.1 where=invite');
  loginFailures.clear();
});

test('AUTH_LOG_FILE: строки с отметкой времени ISO, папка создаётся сама; фильтр fail2ban их разбирает', async () => {
  const lines = await waitLines(6);
  assert.ok(lines.length >= 6, `строк в файле: ${lines.length}`);
  const STAMPED = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (today-crm: auth_fail ip=\S+ where=\S+)$/;
  for (const line of lines) {
    const m = line.match(STAMPED);
    assert.ok(m, `строка файла: ${line}`);
    assert.ok(Math.abs(Date.parse(m[1]) - Date.now()) < 60_000, 'отметка — сейчас, UTC');
    assert.ok(!line.includes('@'));
  }
  assert.deepEqual(
    lines.map(line => line.match(/where=(\S+)$/)[1]),
    ['login', 'login', 'invite', 'invite', 'setup', 'invite'],
  );
  // регулярка фильтра из поставки: <HOST> — адрес; fail2ban сначала снимает отметку времени, потом сверяет строку
  const filter = readFileSync(new URL('../contrib/fail2ban/filter.d/today-crm.conf', import.meta.url), 'utf8');
  const failregex = filter.match(/^failregex = (.+)$/m)[1];
  const re = new RegExp(failregex.replace('<HOST>', '(?<host>[0-9a-fA-F:.]+)'));
  for (const line of lines) assert.equal(line.replace(STAMPED, '$2').match(re)?.groups.host, '127.0.0.1', line);
  // строка из журнала systemd (с префиксом контейнера) — тоже
  assert.equal('today-crm[812]: today-crm: auth_fail ip=203.0.113.7 where=login'.match(re)?.groups.host, '203.0.113.7');
  // datepattern файла — та же отметка ISO с Z
  assert.match(filter, /^datepattern = \{\^LN-BEG\}%%Y-%%m-%%dT%%H:%%M:%%S\(\?:\\\.%%f\)\?%%z$/m);
  // jail: 10 попыток, 10 минут, бан 3 часа, порты 80 и 443
  const jail = readFileSync(new URL('../contrib/fail2ban/jail.d/today-crm.conf', import.meta.url), 'utf8');
  for (const setting of [/maxretry\s*=\s*10$/m, /findtime\s*=\s*10m$/m, /bantime\s*=\s*3h$/m, /port\s*=\s*80,443$/m])
    assert.match(jail, setting);
  assert.match(jail, /journalmatch\s*=\s*CONTAINER_NAME=today-crm/);
  rmSync(logDir, { recursive: true, force: true });
});

test('адрес в строке: IPv4, IPv6, «::ffff:» снимается; подделка и пусто — «-», фильтр её не разберёт', () => {
  assert.equal(cleanIp('203.0.113.7'), '203.0.113.7');
  assert.equal(cleanIp('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(cleanIp('2001:DB8::1'), '2001:db8::1');
  for (const bad of ['', undefined, null, '1.2.3.4 where=login', 'evil.example', '1.2.3.4\nx', 'a'.repeat(50)])
    assert.equal(cleanIp(bad), '-', String(bad));
  assert.equal(authFailLine('1.2.3.4 x', 'login'), 'today-crm: auth_fail ip=- where=login');
});
