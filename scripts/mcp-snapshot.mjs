// Снимок инструментов MCP (tests/mcp-tools.json): список tools/list и запросы к CRM по примерам аргументов.
// Первый снимок снят с mcp/today_crm_mcp.py 0.5.0; после намеренной правки инструментов в server/mcp/tools.js:
//   node scripts/mcp-snapshot.mjs > /tmp/mcp-tools.json && mv /tmp/mcp-tools.json tests/mcp-tools.json
// (сразу в tests/mcp-tools.json нельзя: оболочка очистит его раньше, чем скрипт прочтёт примеры)
// Примеры аргументов берутся из того же файла (calls[].args); новый инструмент — добавить пример туда руками.
import { readFileSync } from 'node:fs';
import { PYTHON_TOOLS, runTool, toolList } from '../server/mcp/tools.js';

const FIXTURE = new URL('../tests/mcp-tools.json', import.meta.url);

export async function snapshot() {
  const old = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  const calls = [];
  for (const { tool, args } of old.calls) {
    const requests = [];
    const io = {
      async call(method, path, body) {
        const url = new URL(path, 'http://crm.test');
        requests.push([method, url.pathname, [...url.searchParams], body ?? null]);
        return { status: 200, text: '{"_embedded":{},"_links":{}}' };
      },
    };
    const result = await runTool(tool, structuredClone(args), io, {});
    if (result.isError) throw new Error(`${tool}: ${result.content[0].text}`);
    calls.push({ tool, args, requests });
  }
  // три инструмента загрузки — расширение сервера, в снимок Python не входят
  return { source: 'server/mcp/tools.js', tools: toolList(PYTHON_TOOLS), calls };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.write(JSON.stringify(await snapshot(), null, 2) + '\n');
}
