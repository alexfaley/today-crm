// Инструкция подключения своего ИИ-агента по MCP: скрипт скачивается с самой CRM,
// команда ставит его в Claude для всех папок (-s user: сервер виден в любой папке, а не только в той, где выполнили
// команду). Без ключа на его месте <ключ>.
import { t } from './i18n.js';

export const MCP_FILE = '/mcp/today-crm.py';
export const mcpCommand = (origin, token) =>
  `claude mcp add -s user today-crm -e TODAY_CRM_URL=${origin} -e TODAY_CRM_TOKEN=${token || '<ключ>'} -- python3 ~/today-crm.py`;

// Одна строка подключения: CRM сама отвечает как MCP-сервер на /api/mcp.
// Адрес — «Публичный адрес CRM» из настроек, пусто — адрес из адресной строки браузера.
export const crmBase = (settings, origin) => settings?.public_url || origin;
export const mcpUrl = base => `${base}/api/mcp`;
// Строка для любого агента: вставляется в его чат как есть, без названий программ. Слова — на языке интерфейса
// сотрудника (его агент читает тот же язык), адрес и ключ подставляются как есть.
export const agentLine = (url, key) =>
  t('Подключи MCP-сервер today CRM. Адрес: {url}. Заголовок: Authorization: Bearer {key}', { url, key });

// Автоматическое имя ключа «Агент ДД.ММ.ГГГГ» (местная дата); занято — добавляем « (2)», « (3)»…
export const autoKeyName = (date, taken) => {
  const pad = n => String(n).padStart(2, '0');
  const base = `Агент ${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;
  const used = new Set(taken);
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base} (${n})`;
  return name;
};
