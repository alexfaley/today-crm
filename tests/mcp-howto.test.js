// Права: команда подключения MCP на экране «Ключи API и MCP»
import test from 'node:test';
import assert from 'node:assert/strict';
import { mcpCommand, MCP_FILE } from '../src/mcp-howto.js';

test('команда подключения', () => {
  assert.equal(MCP_FILE, '/mcp/today-crm.py');
  assert.equal(
    mcpCommand('https://crm.example', 'tcrm_x'),
    'claude mcp add -s user today-crm -e TODAY_CRM_URL=https://crm.example -e TODAY_CRM_TOKEN=tcrm_x -- python3 ~/today-crm.py',
  );
  assert.equal(
    mcpCommand('https://crm.example', null),
    'claude mcp add -s user today-crm -e TODAY_CRM_URL=https://crm.example -e TODAY_CRM_TOKEN=<ключ> -- python3 ~/today-crm.py',
  );
});

import { agentLine, autoKeyName, crmBase, mcpUrl } from '../src/mcp-howto.js';

test('строка для любого агента', () => {
  assert.equal(mcpUrl('https://crm.example.ru'), 'https://crm.example.ru/api/mcp');
  assert.equal(
    agentLine('https://crm.example.ru/api/mcp', 'tcrm_x'),
    'Подключи MCP-сервер today CRM. Адрес: https://crm.example.ru/api/mcp. Заголовок: Authorization: Bearer tcrm_x',
  );
});

test('адрес: настройка важнее адресной строки', () => {
  assert.equal(crmBase({ public_url: 'https://crm.example.ru' }, 'http://10.0.0.5:3001'), 'https://crm.example.ru');
  assert.equal(crmBase({ public_url: '' }, 'http://10.0.0.5:3001'), 'http://10.0.0.5:3001');
  assert.equal(crmBase(null, 'http://10.0.0.5:3001'), 'http://10.0.0.5:3001');
});

test('автоимя ключа: дата местная, занятое получает номер', () => {
  const day = new Date(2026, 11, 3, 23, 59);
  assert.equal(autoKeyName(day, []), 'Агент 03.12.2026');
  assert.equal(autoKeyName(day, ['Ноутбук']), 'Агент 03.12.2026');
  assert.equal(autoKeyName(day, ['Агент 03.12.2026']), 'Агент 03.12.2026 (2)');
  assert.equal(autoKeyName(day, ['Агент 03.12.2026', 'Агент 03.12.2026 (2)']), 'Агент 03.12.2026 (3)');
  assert.equal(autoKeyName(new Date(2026, 0, 5), ['Агент 05.01.2026 (2)']), 'Агент 05.01.2026');
});

// финальная проверка: строка подключения на языке интерфейса — агенту сотрудника из en и sr приходит его язык;
// русская строка прежняя, адрес и ключ подставляются как есть
test('строка для агента переводится: en и sr', async () => {
  const { setLang, loadLang } = await import('../src/i18n.js');
  const url = 'https://crm.example.ru/api/mcp';
  try {
    setLang('en', { reload: false });
    await loadLang();
    assert.equal(
      agentLine(url, 'tcrm_x'),
      'Connect the today CRM MCP server. URL: https://crm.example.ru/api/mcp. Header: Authorization: Bearer tcrm_x',
    );
    setLang('sr', { reload: false });
    await loadLang();
    assert.equal(
      agentLine(url, 'tcrm_x'),
      'Poveži MCP server today CRM. Adresa: https://crm.example.ru/api/mcp. Zaglavlje: Authorization: Bearer tcrm_x',
    );
  } finally {
    setLang('ru', { reload: false });
  }
  assert.equal(
    agentLine(url, 'tcrm_x'),
    'Подключи MCP-сервер today CRM. Адрес: https://crm.example.ru/api/mcp. Заголовок: Authorization: Bearer tcrm_x',
  );
});
