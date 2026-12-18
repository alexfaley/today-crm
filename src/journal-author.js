// today CRM: подпись автора в журнале и ленте сделки: «Мария», «Мария · через MCP»,
// «Мария · через API». Источник (via) приходит от сервера вместе с автором; у действий из интерфейса его нет.
// Имя автора — user_name (журнал) или author (лента сделки, контакта и компании); нет имени — «Система».
import { t } from './i18n.js';

const VIA = { mcp: 'через MCP', api: 'через API' };

export function authorLabel(row) {
  const name = row.user_name || row.author || t('Система');
  const via = row.user_name || row.author ? VIA[row.via] : null;
  return via ? `${name} · ${t(via)}` : name;
}
