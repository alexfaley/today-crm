// Скрипт MCP для скачивания: GET /mcp/today-crm.py отдаёт ровно один файл и без кэша.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startServer } from './access-helpers.mjs';

const { base } = await startServer('mcp-download');
const origin = base.replace(/\/api$/, '');

test('скрипт MCP отдаётся без кэша и совпадает с файлом форка', async () => {
  const response = await fetch(`${origin}/mcp/today-crm.py`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  assert.equal(await response.text(), readFileSync(new URL('../mcp/today_crm_mcp.py', import.meta.url), 'utf8'));
});

test('другие файлы папки mcp/ не отдаются', async () => {
  for (const name of [
    'test_mcp_e2e.py',
    'today_crm_mcp.py',
    'opencrm_mcp.py',
    'opencrm-mcp.sh',
    '../server/index.js',
  ]) {
    const response = await fetch(`${origin}/mcp/${name}`);
    const text = await response.text();
    assert.ok(!text.includes('def main'), `/mcp/${name} отдал код`);
    assert.ok(!text.includes('registerIntegrations'), `/mcp/${name} отдал код`);
  }
});

// финальная проверка: переходник ждёт ответа дольше, чем сервер даёт вызову инструмента (DEADLINE_MS): иначе агент
// получил бы обрыв соединения вместо ответа сервера «Запрос занял слишком много времени» или собранного с _truncated
test('срок ожидания переходника больше срока вызова на сервере', async () => {
  const { DEADLINE_MS } = await import('../server/mcp/loopback.js');
  const source = readFileSync(new URL('../mcp/today_crm_mcp.py', import.meta.url), 'utf8');
  const timeouts = [...source.matchAll(/urlopen\([^)]*timeout=(\d+)\)/g)].map(m => Number(m[1]));
  assert.deepEqual(timeouts, [150]);
  assert.ok(timeouts[0] * 1000 >= DEADLINE_MS + 20_000, `${timeouts[0]} с при сроке сервера ${DEADLINE_MS} мс`);
});
