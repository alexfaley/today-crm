// today CRM: окно «Отчётов» для промо-сайта (src/EmbedReports.jsx). Страница /embed/reports есть
// только в образе демо и только если задан список сайтов, которым можно встроить её в рамку
// (TODAY_CRM_EMBED_ANCESTORS, его ставит scripts/public-demo.mjs). Остальные страницы — frame-ancestors 'none'.
import { existsSync } from 'node:fs';

const ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

// «https://a.ru https://b.ru» → тот же список через пробел; что-то не адрес сайта по https — null, страницы нет
export function embedAncestors(value) {
  const list = String(value || '')
    .split(/[\s,]+/)
    .filter(Boolean);
  if (!list.length || list.some(item => !ORIGIN.test(item))) return null;
  return [...new Set(list)].join(' ');
}

export function registerEmbedRoutes(app, { csp, cspHeader, file, env = process.env }) {
  const ancestors = env.VITE_PUBLIC_DEMO === '1' ? embedAncestors(env.TODAY_CRM_EMBED_ANCESTORS) : null;
  if (!ancestors) return false;
  const policy = csp.replace("frame-ancestors 'none'", `frame-ancestors ${ancestors}`);
  if (policy === csp) throw new Error("server/embed.js: в CSP нет frame-ancestors 'none'");
  app.get('/embed/reports', (_req, res) => {
    if (!existsSync(file)) return res.status(404).type('text/plain').send('Окно отчётов не собрано');
    res.set(cspHeader, policy);
    res.set('Cache-Control', 'no-cache');
    return res.sendFile(file);
  });
  return true;
}
