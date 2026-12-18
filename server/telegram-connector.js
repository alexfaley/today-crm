// Своя установка с коннектором Telegram (compose.telegram.yaml, docs/admin/telegram.md): страница подключения живёт в
// коннекторе, браузер ходит на неё через CRM по адресу /telegram/, как в облаке. CRM здесь только передаёт запрос:
//   - запись (POST) — только со своей страницы: хост Origin (или Referer) равен Host, Sec-Fetch-Site не чужой.
//     Коннектор Origin не сверяет: адреса, по которому открывают CRM, он не знает;
//   - коннектору уходят метод, тело формы (до 16 КБ), X-Telegram-View, тип тела и одна кука сессии; остальные
//     заголовки и куки — нет. Владельца и право на интеграции коннектор проверяет сам, спрашивая CRM по этой куке;
//   - ответ возвращается как есть: JSON, код и переход Location на /settings#telegram.
// Без TODAY_CRM_TELEGRAM_URL маршрута нет (облако ведёт /telegram/ своим прокси).
import { setting } from './env.js';

export const PORTAL_BODY_LIMIT = 16 * 1024;
// вход по коду и QR ждут ответа Telegram: дольше обычного запроса, но не бесконечно
const TIMEOUT_MS = 90_000;
const FOREIGN_FETCH_SITES = new Set(['cross-site', 'same-site']);
const SESSION = /(?:^|;\s*)today_session=([a-f0-9]{64})(?:;|$)/;

export function connectorBase(raw = setting('TELEGRAM_URL')) {
  if (!raw) return null;
  if (!/^http:\/\/[a-z0-9.-]+:\d{1,5}$/.test(raw))
    throw Error('TODAY_CRM_TELEGRAM_URL: адрес коннектора вида http://telegram:3087, без пути');
  return raw;
}

function sameSite(req) {
  if (FOREIGN_FETCH_SITES.has(req.get('sec-fetch-site'))) return false;
  const address = req.get('origin') || req.get('referer');
  if (!address) return false;
  try {
    return new URL(address).host === req.get('host');
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > PORTAL_BODY_LIMIT) {
        reject(Object.assign(Error('too large'), { status: 413 }));
        req.resume();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

export function registerTelegramConnector(app, { base = connectorBase(), request = fetch } = {}) {
  if (!base) return false;
  const target = base + '/telegram/crm/';
  // маршруты Express без учёта последней косой черты: переход только для адреса без неё, иначе он зациклится
  app.get('/telegram', (req, res, next) => (req.path === '/telegram' ? res.redirect(302, '/telegram/') : next()));
  app.all('/telegram/', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const post = req.method === 'POST';
    if (!post && req.method !== 'GET') return res.set('Allow', 'GET, POST').sendStatus(405);
    if (post && !sameSite(req)) return res.status(403).json({ error: 'Запрос не со страницы этой CRM' });
    let body;
    if (post) {
      try {
        body = await readBody(req);
      } catch (error) {
        return res.status(error.status || 400).json({ error: 'Не удалось прочитать форму.' });
      }
    }
    const headers = {};
    const session = SESSION.exec(req.get('cookie') || '')?.[1];
    if (session) headers.cookie = 'today_session=' + session;
    const view = req.get('x-telegram-view');
    if (view) headers['x-telegram-view'] = view;
    if (post && req.get('content-type')) headers['content-type'] = req.get('content-type');
    let answer;
    try {
      answer = await request(target, {
        method: req.method,
        headers,
        body: post ? body : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return res.status(502).json({ error: 'Коннектор Telegram не отвечает. Проверьте контейнер telegram.' });
    }
    const location = answer.headers.get('location');
    // переходы коннектора — только внутри CRM: на /settings#telegram
    if (location) res.set('Location', location.startsWith('/') && !location.startsWith('//') ? location : '/');
    const type = answer.headers.get('content-type');
    if (type) res.type(type);
    res.status(answer.status).send(Buffer.from(await answer.arrayBuffer()));
  });
  return true;
}

// Адрес, по которому CRM шлёт коннектору события (отметка прочтения — server/comms/read.js): облако — edge,
// своя установка — контейнер telegram
export const connectorHooks = () => setting('TELEGRAM_HOOKS') || 'http://edge:3088';
