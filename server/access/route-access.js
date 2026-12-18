// today CRM: объявление права у маршрута. Каждый маршрут /api ставит одну из этих функций первым обработчиком;
// у функции есть поле access = { type, codes } (+ reason у open), по нему проверка находит маршруты без объявления
// (undeclaredRoutes) и тесты сверяют права (declaredRoutes). Решения «можно / нельзя» — в server/access/policy.js.
import { METHODS } from 'node:http';
import { auth, db, fail } from '../core.js';
import { BROWSER_ONLY, INTEGRATION_ACCESS, can, keyMayWrite, keyRouteAllowed, maySignedWrite } from './policy.js';
import { isRight } from './catalog.js';
import { OPEN_NO_KEY, bearerToken, requestKey } from './key-auth.js';
import { setActor } from '../db.js';
import { parseJsonList } from '../../src/json.js';
import { isWriting } from '../write-state.js';

// метка заморожена вместе с codes: маршрут не может поменять своё объявление на ходу
const tag = (middleware, access) =>
  Object.assign(middleware, { access: Object.freeze({ ...access, codes: Object.freeze([...access.codes]) }) });

// опечатка в коде права — ошибка при загрузке модуля маршрута, а не тихий запрет
function checkCodes(codes) {
  if (!codes.length) throw new Error('Не указано ни одного права');
  for (const code of codes) if (!isRight(code)) throw new Error('Неизвестное право: ' + code);
}

const DENIED = 'Нет прав на это действие';
// право есть — ещё решение о записи по ключу: настройки CRM по ключу только читаются (решение контроллера 9)
const decide = (req, res, next, codes, granted) =>
  !granted ? fail(res, 403, DENIED) : keyMayWrite(req, codes) ? next() : fail(res, 403, BROWSER_ONLY);

// вход + все перечисленные права
export function need(...codes) {
  checkCodes(codes);
  const granted = req => codes.every(code => can(req, code));
  return tag((req, res, next) => auth(req, res, () => decide(req, res, next, codes, granted(req))), {
    type: 'need',
    codes: [...codes],
  });
}

// вход + хотя бы одно из прав
export function needAny(...codes) {
  checkCodes(codes);
  const granted = req => codes.some(code => can(req, code));
  return tag((req, res, next) => auth(req, res, () => decide(req, res, next, codes, granted(req))), {
    type: 'any',
    codes: [...codes],
  });
}

// чтение не меняет данных: его signedIn пропускает любому вошедшему
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
// вход; запись — по решению политики (гость пишет только через маршруты, объявленные personal)
const signedGate = personal => (req, res, next) =>
  auth(req, res, () => (READS.has(req.method) || maySignedWrite(req, personal) ? next() : fail(res, 403, DENIED)));

// только вход, права не нужны (своя обёртка: пометка не меняет общий auth). Запись гостю закрыта
export const signedIn = tag(signedGate(false), { type: 'signed', codes: [] });

// только вход, без решения о записи — для слоёв app.use из ALLOWED_USE (видимость сделки /api/deals/:id): запись
// за ними решает объявление самого маршрута. Объявлением маршрута не служит (пометки access нет)
export const signedInOnly = (req, res, next) => auth(req, res, next);

// только вход, личная запись вошедшего — его язык, тема, пароль, отчёты, фильтры, колонки и избранное: её может
// и гость.
// В снимке объявлений — «signed личное»
export const personal = tag(signedGate(true), { type: 'signed', codes: [], personal: true });

// маршрут без входа (вход, вебхук, публичная страница); причина обязательна и видна в описи. Ключ здесь не нужен и не
// принимается (решение контроллера 20): запрос с заголовком Bearer — 401, даже с живым личным ключом. Так правило
// Caddy «пропустить запрос с ключом» не открывает вход, установку, приглашения и формы мимо пароля Caddy
export function open(reason) {
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('У открытого маршрута нужна причина');
  return tag((req, res, next) => (bearerToken(req) == null ? next() : fail(res, 401, OPEN_NO_KEY)), {
    type: 'open',
    codes: [],
    reason,
  });
}

// ключ API для /api/v1 и /api/v4. Общий ключ интеграции (user_id IS NULL) — как раньше: нужная область, отметка
// «последнее использование», доступ «Интеграция» со всей видимостью, автор правок — система. Личный ключ сотрудника
// — тот же вход, что в обычных маршрутах (auth: владелец, его роль и видимость, источник via);
// областей у него нет, права решает правило маршрута keyRule
export function apiKey(scope) {
  if (typeof scope !== 'string' || !scope) throw new Error('У ключа API нужна область');
  return tag(
    (req, res, next) => {
      const key = requestKey(db, req);
      if (!key) return fail(res, 401, 'Нужен действующий ключ API');
      if (key.user_id != null)
        return auth(req, res, () => {
          req.apiKey = key;
          next();
        });
      if (!parseJsonList(key.scopes_json).includes(scope)) return fail(res, 403, 'У ключа нет нужного права');
      // не во время записи потока загрузки (она ждала бы блокировку) и не чаще раза в минуту
      if (!isWriting())
        db.prepare(
          "UPDATE api_keys SET last_used_at=CURRENT_TIMESTAMP WHERE id=? AND (last_used_at IS NULL OR last_used_at<datetime('now','-60 seconds'))",
        ).run(key.id);
      // автор правок общего ключа — система: автор прошлого запроса (сотрудник, его ключ MCP) сюда не переходит
      setActor(null);
      req.apiKey = key;
      req.access = INTEGRATION_ACCESS;
      next();
    },
    { type: 'key', codes: [scope] },
  );
}

// решение маршрута /api/v1 и /api/v4 для личного ключа — второй обработчик после apiKey, рядом с маршрутом:
// rights — права роли владельца сверх входа ([] — только вход; видимость и скрытие полей решает сам маршрут).
// Нет прав — 403 (deny — ответ в формате маршрута). Метка keyRule: сторож тестов проверяет, что она есть у каждого
// маршрута /api/v1 и /api/v4 (по умолчанию закрыто)
export function keyRule(rule, deny = res => fail(res, 403, DENIED)) {
  const rights = rule?.rights;
  if (!Array.isArray(rights)) throw new Error('У правила ключа нужен список прав rights');
  for (const code of rights) if (!isRight(code)) throw new Error('Неизвестное право: ' + code);
  const frozen = Object.freeze({ rights: Object.freeze([...rights]) });
  return Object.assign((req, res, next) => (keyRouteAllowed(req, frozen) ? next() : deny(res)), { keyRule: frozen });
}

// все маршруты /api приложения: { method, path, access }. Объявление — только у первого обработчика маршрута:
// метка на втором обработчике не защищает то, что стоит до неё
function* apiRoutes(app) {
  for (const layer of app.router?.stack || []) {
    const route = layer.route;
    if (!route) continue; // app.use и прочие слои — в strayLayers
    const all$ = Array.isArray(route.path) ? route.path : [route.path];
    // путь-регулярку не разобрать: что она ловит, не видно — такой маршрут считается без объявления
    const paths = all$.filter(p => p instanceof RegExp || (typeof p === 'string' && p.startsWith('/api')));
    const first = route.stack[0]?.handle?.access ?? null;
    // app.all в Express 5 раскрывается в записи по всем методам http: показываем одной строкой «ALL»
    const all = route.methods._all || METHODS.every(m => route.methods[m.toLowerCase()]);
    const methods = all
      ? ['ALL']
      : Object.keys(route.methods)
          .filter(m => route.methods[m])
          .map(m => m.toUpperCase());
    for (const path of paths)
      for (const method of methods) yield { method, path: String(path), access: path instanceof RegExp ? null : first };
  }
}

// app.use, которым можно стоять под /api без объявления: ворота ключа /api/v1 и /api/v4 (server/integrations.js),
// разбор строки запроса /api/v4 (server/api-v4.js) и проверка видимости сделки /api/deals/:id/… (server/routes/deals.js).
// Слой узнаётся по тому, какие адреса он ловит (hits) и какие нет (misses); больше max таких слоёв — лишние без объявления
const ALLOWED_USE = [
  { hits: ['/api/v1/x', '/api/v4/x'], misses: ['/api', '/api/x', '/api/deals/1'], max: 1 },
  { hits: ['/api/v4/x'], misses: ['/api', '/api/x', '/api/v1/x'], max: 1 },
  { hits: ['/api/deals/1', '/api/deals/1/x'], misses: ['/api', '/api/x', '/api/deals'], max: 2 },
];
const catches = (layer, path) => layer.matchers.some(match => match(path));

// слои app.use, которые могут пропустить запрос /api мимо объявления. Express 5 не хранит путь app.use, поэтому
// проверка строже: любой слой не на «/» вне списка разрешённых, любой вложенный Router или приложение (их маршруты
// здесь не видны). Обычные слои на всё приложение (разбор тела, статика, ошибки) не маршруты и не считаются
function strayLayers(app) {
  const used = ALLOWED_USE.map(() => 0);
  const out = [];
  (app.router?.stack || []).forEach((layer, index) => {
    if (layer.route) return;
    const nested = Array.isArray(layer.handle?.stack) || layer.handle?.name === 'mounted_app';
    if (!nested && layer.slash) return;
    const allowed = nested
      ? -1
      : ALLOWED_USE.findIndex(
          rule =>
            rule.hits.every(path => catches(layer, path)) &&
            !rule.misses.some(path => catches(layer, path)) &&
            used[ALLOWED_USE.indexOf(rule)] < rule.max,
        );
    if (allowed >= 0) used[allowed]++;
    else out.push(`USE ${layer.name} (слой ${index})`);
  });
  return out;
}

// 'GET /api/…' для маршрутов без объявления и 'USE …' для слоёв мимо объявления, по алфавиту
export const undeclaredRoutes = app =>
  [...[...apiRoutes(app)].filter(r => !r.access).map(r => `${r.method} ${r.path}`), ...strayLayers(app)].sort();

export const declaredRoutes = app => [...apiRoutes(app)].filter(r => r.access);
