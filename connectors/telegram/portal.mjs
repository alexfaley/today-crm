import express from 'express';
import { promisify } from 'node:util';

const parse = promisify(express.urlencoded({ extended: false, limit: '16kb', inflate: false, parameterLimit: 5 }));
const username = /^@[a-z][a-z0-9_]{3,31}$/i;
const accountId = /^[1-9]\d{0,15}$/;
const policy = /^(all|selected)$/;
const schema = {
  groups: { account: accountId, cursor: /^(new|[a-f0-9-]{36})$/ },
  groupFilter: {
    account: accountId,
    cursor: /^[a-f0-9-]{36}$/,
    peers: /^(?:[gs][1-9]\d{0,15}(?:,[gs][1-9]\d{0,15})*)?$/,
  },
  historyList: { account: accountId, cursor: /^(new|[a-f0-9-]{36})$/ },
  dialogs: { account: accountId, cursor: /^(new|[a-f0-9-]{36})$/ },
  filter: { account: accountId, cursor: /^[a-f0-9-]{36}$/, policy, peers: /^[0-9,]*$/ },
  bot: { botToken: /^\d{5,16}:[\w-]{25,100}$/, consent: /^1$/ },
  personal: { policy, phone: /^\+[\d\s()-]{7,23}$/, consent: /^1$/ },
  code: { code: /^[\d\s]{5,12}$/ },
  password: { password: /^[^\p{Cc}]{1,1024}$/u },
  history: { account: accountId, peer: /^[gs]?[1-9]\d{0,15}$/, cursor: /^[a-f0-9-]{36}$/, consent: /^1$/ },
  chat: { username, account: /^[1-9]\d{0,15}$/, consent: /^1$/ },
  disconnect: { mode: /^(bot|personal)$/, account: /^[1-9]\d{0,15}$/ },
  cancel: {},
};

function validated(body) {
  const { action, ...values } = body || {};
  if (typeof action !== 'string' || !Object.hasOwn(schema, action)) return null;
  const rules = schema[action];
  if (Object.keys(values).some(key => !Object.hasOwn(rules, key))) return null;
  for (const [key, pattern] of Object.entries(rules)) {
    if (action === 'history' && key === 'cursor' && values.cursor === undefined) continue;
    // Открытая до обновления форма явно запрашивала согласие на все личные чаты.
    if (action === 'personal' && key === 'policy' && values.policy === undefined) continue;
    // необязательный номер телефона: без него вход идёт по QR-коду. Пустой номер браузер присылает пустой строкой
    if (key === 'phone' && (values[key] === undefined || values[key] === '')) {
      delete values[key];
      continue;
    }
    if (typeof values[key] !== 'string' || !pattern.test(values[key])) return null;
  }
  const { consent: _, ...fields } = values;
  return { action, ...fields };
}

// Каждое чтение, включая обновление QR-кода, требует действующей сессии именно этой CRM.
async function access(request, origin, slot, cookie) {
  const get = path =>
    request(`${origin(slot)}/api/${path}`, {
      headers: { cookie: 'today_session=' + cookie },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
  const denied = async response => {
    await response.body?.cancel();
    return [401, 403].includes(response.status) ? response.status : 503;
  };
  const me = await get('me');
  if (me.status !== 200) return denied(me);
  if ((await me.json())?.role_kind !== 'owner') return 403;
  const links = await get('integrations/links');
  if (links.status !== 200) return denied(links);
  return Array.isArray(await links.json()) ? 200 : 503;
}

// Страница подключения для одной или многих CRM. Облако и своя установка различаются только тем, что передают:
//   origin(slot)     — адрес CRM для проверки сессии владельца;
//   slotOf(name)     — организация по имени из адреса /<name>/ (облако — поддомен компании, своя установка — «crm»),
//                      null — такой нет (404);
//   allowed(slot)    — организация сейчас обслуживается (облако — не приостановлена);
//   postOrigin(slot) — какой Origin ждать у записи; null — Origin уже проверил тот, кто передал запрос (CRM своей
//                      установки сверяет его с адресом, по которому её открыли).
export function createPortal({ bridge, origin, slotOf, allowed, postOrigin, request = fetch }) {
  for (const fn of [origin, slotOf, allowed, postOrigin])
    if (typeof fn !== 'function') throw Error('Страница Telegram: нужны origin, slotOf, allowed и postOrigin');
  return async (req, res) => {
    res.set({
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy':
        "default-src 'none'; img-src data:; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    const name = req.url.slice(1, -1);
    if (!/^[a-z0-9-]{1,63}$/.test(name) || req.url !== '/' + name + '/') return res.sendStatus(404);
    const slot = slotOf(name);
    if (!slot) return res.sendStatus(404);
    const fail = (status, error) => res.status(status).json({ error });
    const post = req.method === 'POST';
    if (!post && req.method !== 'GET') return res.set('Allow', 'GET, POST').sendStatus(405);
    // Старые закладки ведут в тот же раздел CRM. Настройки и история читаются только запросом приложения.
    const view = req.get('X-Telegram-View');
    if (!post && !view) return res.redirect(302, '/settings#telegram');
    const expected = postOrigin(slot);
    if (post && expected !== null && req.get('origin') !== expected) return res.sendStatus(403);
    const sessions = (req.get('cookie') || '')
      .split(';')
      .map(s => s.trim())
      .filter(s => s.startsWith('today_session='));
    const cookie = sessions.length === 1 && /^today_session=([a-f0-9]{64})$/.exec(sessions[0])?.[1];
    const login = () => fail(401, 'Войдите в CRM как владелец компании и вернитесь к настройкам Telegram.');
    if (!cookie) return login();
    let fields;
    if (post) {
      if (!req.is('application/x-www-form-urlencoded')) return res.sendStatus(415);
      try {
        await parse(req, res);
      } catch (error) {
        return fail(error.status === 413 ? 413 : 400, 'Не удалось прочитать форму. Проверьте размер и формат данных.');
      }
      fields = validated(req.body);
      if (!fields) return fail(400, 'Проверьте значения полей и подтвердите разрешения в форме.');
    }
    const serving = () => allowed(slot) === true;
    if (!serving()) return res.sendStatus(403);
    const status = await access(request, origin, slot, cookie).catch(() => 503);
    if (status === 401) return login();
    if (status === 503) return fail(503, 'Не удалось проверить доступ к CRM. Попробуйте позже.');
    if (status !== 200 || !serving())
      return fail(403, 'Настройки доступны владельцу компании с правом управления интеграциями.');
    try {
      if (post) {
        const result = await bridge.action(slot, cookie, fields);
        if (view || fields.action === 'dialogs' || fields.action === 'filter') return res.json(result || {});
        return res.redirect(303, '/settings#telegram');
      }
      if (view === 'selected') return res.json(bridge.selection(slot, cookie));
      if (view !== 'settings') return res.sendStatus(400);
      return res.json(bridge.status(slot, cookie));
    } catch (error) {
      if (fields?.action === 'dialogs' || fields?.action === 'filter')
        return res.status(400).json({ error: error?.publicMessage || 'Не удалось обновить список чатов.' });
      if (typeof error?.publicMessage === 'string') return fail(400, error.publicMessage);
      return fail(503, 'Не удалось обновить настройки Telegram. Проверьте подключение и повторите попытку.');
    }
  };
}
