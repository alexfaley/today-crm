import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { execPath, env } from 'node:process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../../tests/access-helpers.mjs';

const path = fileURLToPath(import.meta.resolve('./today-crm.mjs'));

test(
  'stdio: личный ключ MCP, initialize, уведомление, tools/list и заголовки новой ревизии',
  {
    timeout: 15_000,
  },
  async t => {
    const { base, owner, call } = await startServer('mcp-stdio');
    assert.ok(owner, 'Установка вернула сессию администратора');
    const issued = await call(owner, 'POST', '/me/keys', { kind: 'mcp', name: 'Проверка stdio' });
    assert.equal(issued.status, 201);
    const token = issued.body.token;
    assert.equal(typeof token, 'string');

    const child = spawn(execPath, [path], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...env, TODAY_CRM_URL: base.slice(0, -'/api'.length), TODAY_CRM_TOKEN: token },
    });
    const closed = once(child, 'close');
    t.after(() => {
      child.kill();
      return closed;
    });
    const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk));

    const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const read = async id => {
      const line = await output.next();
      assert.equal(line.done, false, 'Переходник завершился до ответа');
      assert.equal(line.value.includes(token), false, 'В ответе появился ключ');
      const reply = JSON.parse(line.value);
      assert.equal(reply.jsonrpc, '2.0');
      assert.equal(reply.id, id);
      assert.ok(reply.result, 'CRM вернула результат JSON-RPC');
      return reply.result;
    };

    const clientInfo = { name: 'stdio-test', version: '1' };
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo } });
    const hello = await read(1);
    assert.equal(hello.protocolVersion, '2025-11-25');
    assert.equal(hello.serverInfo.name, 'today-crm');

    send({ method: 'notifications/initialized' });
    send({ id: 'list', method: 'tools/list' });
    const legacy = await read('list');
    for (const name of ['list_pipelines', 'get_lead', 'add_note', 'import_preview']) {
      assert.ok(
        legacy.tools.some(tool => tool.name === name),
        `В каталоге администратора нет ${name}`,
      );
    }

    const _meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': clientInfo,
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    send({ id: 2, method: 'tools/list', params: { _meta } });
    const modern = await read(2);
    assert.equal(modern.resultType, 'complete');
    assert.deepEqual(modern.tools, legacy.tools);
    send({ id: 3, method: 'tools/call', params: { _meta, name: 'list_pipelines', arguments: {} } });
    assert.equal((await read(3)).isError, false);

    child.stdin.end();
    assert.equal((await output.next()).done, true);
    assert.equal((await closed)[0], 0);
    assert.equal(stderr.length, 0, 'Переходник написал в stderr');
  },
);
