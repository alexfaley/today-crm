#!/usr/bin/env node
// today CRM: публичное демо (crm-demo.today-agency.ru). Только вымышленные данные и только просмотр.
// При старте генерирует свежую демо-базу во временной папке (tmpfs контейнера), поднимает приложение на внутреннем
// порту и отдаёт его через прослойку: вход выполняется сам под демо-директором, любые запросы кроме GET/HEAD — 405.
// Данные живут до перезапуска контейнера; перезапуск раз в сутки обновляет даты.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

// гость-администратор допустим только в образе демо (собран с VITE_PUBLIC_DEMO=1, условие проверки безопасности):
// в боевой сборке этот скрипт не запускается и ничего не создаёт
if (process.env.VITE_PUBLIC_DEMO !== '1') {
  console.error('public-demo.mjs запускается только в образе демо (VITE_PUBLIC_DEMO=1)');
  process.exit(1);
}

const folder = join(process.env.DEMO_DIR || '/tmp', 'today-crm-demo');
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
const dbPath = join(folder, 'demo.db');
const seeded = spawnSync(process.execPath, [new URL('./seed-reports-demo.mjs', import.meta.url).pathname, dbPath], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
if (seeded.status !== 0) {
  console.error('Демо-база не создана');
  process.exit(1);
}
// живая лента: в каждой сделке 3–20 событий — этапы, примечания, задачи разных статусов
const lively = spawnSync(process.execPath, [new URL('./demo-life.mjs', import.meta.url).pathname, dbPath], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
if (lively.status !== 0) {
  console.error('Демо-база не оживлена');
  process.exit(1);
}
// теги с цветами: 30% сделок без тегов, 30% — один, 20% — два, 10% — четыре, 10% — пять
const tagged = spawnSync(process.execPath, [new URL('./demo-tags.mjs', import.meta.url).pathname, dbPath], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
if (tagged.status !== 0) {
  console.error('Теги демо не расставлены');
  process.exit(1);
}
// группа воронок «НАПРАВЛЕНИЯ»
const grouped = spawnSync(process.execPath, [new URL('./demo-groups.mjs', import.meta.url).pathname, dbPath], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
if (grouped.status !== 0) {
  console.error('Группа воронок демо не создана');
  process.exit(1);
}

const innerPort = Number(process.env.DEMO_INNER_PORT) || 3111;
process.env.DATABASE_PATH = dbPath;
process.env.UPLOAD_DIR = join(folder, 'uploads');
process.env.PORT = String(innerPort);
process.env.HOST = '127.0.0.1';
// все посетители — один демо-директор: пределы «на человека» (server/rate-limit.js) шире, иначе двое разом получают
// 429 и пустую доску (как в окне отчётов). Каждого посетителя по адресу и всё демо держит прослойка ниже
process.env.RATE_LIMIT_BURST ||= '300';
process.env.RATE_LIMIT_RPS ||= '60';
process.env.HEAVY_PER_CLIENT ||= '20';
process.env.SEARCH_PER_CLIENT ||= '20';
// приглашения гостей видны, как в обычной установке: кнопка «Пригласить гостя» и список ниже (создать нельзя — только GET)
process.env.TODAY_CRM_GUESTS ||= '1';
const { db } = await import('../server/index.js');

// гость демо — администратор на чтение (директора должны видеть весь интерфейс, в том числе
// настройки и фильтры администратора). Изменить ничего нельзя: прослойка пропускает только GET/HEAD,
// Caddy отвечает 405 на остальное. Токен сессии знает только эта прослойка
const token = randomBytes(32).toString('hex');
const guest = db
  .prepare(
    "INSERT INTO users (name,email,password_hash,role_id) VALUES ('Гость демо','guest@demo.example',?,(SELECT id FROM roles WHERE kind='owner'))",
  )
  .run('disabled:' + randomBytes(16).toString('hex')).lastInsertRowid;
// избранное гостя: раздел «Избранное» сверху меню и флажок в колонке группы
{
  const { favoriteDemo } = await import('./demo-groups.mjs');
  favoriteDemo(db, guest);
}
// приглашения вымышленным клиентам в «Настройки → Пользователи»: одно действует, одно истекло
{
  const role = db.prepare("SELECT id FROM roles WHERE kind='guest' ORDER BY id LIMIT 1").pluck().get();
  const pipes = db.prepare('SELECT id FROM pipelines ORDER BY sort_order, id LIMIT 2').pluck().all();
  const by = db.prepare('SELECT id FROM users WHERE id<>? ORDER BY id LIMIT 1').pluck().get(guest);
  const now = Math.floor(Date.now() / 1000);
  const add = db.prepare(
    `INSERT INTO invites (token_hash,role_id,pipeline_ids_json,access_json,note,created_by,created_at,expires_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  if (role && pipes.length) {
    const hash = () => createHash('sha256').update(randomBytes(32)).digest('hex');
    add.run(
      hash(),
      role,
      JSON.stringify([pipes[0]]),
      '{"days":90}',
      'Ирина Соколова',
      by,
      now - 2 * 86400,
      now + 5 * 86400,
    );
    add.run(
      hash(),
      role,
      JSON.stringify(pipes.slice(-1)),
      '{"days":30}',
      'Олег Литвин, консультант',
      by,
      now - 40 * 86400,
      now - 33 * 86400,
    );
  }
}
db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)').run(
  createHash('sha256').update(token).digest('hex'),
  guest,
  Date.now() + 400 * 86400000,
);
// «Мои задачи» для проверки телефона:
// гостю — 15 открытых сделок с контактом и телефоном, их открытые задачи — тоже гостю. У ближайшей задачи каждой
// сделки свой срок по кругу: просрочено, сегодня, завтра, позже — на телефоне заполнены все вкладки «Моих задач».
{
  const HOUR = 3600000,
    DAY = 24 * HOUR,
    MSK = 3 * HOUR,
    now = Date.now();
  const at = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const midnight = Math.floor((now + MSK) / DAY) * DAY - MSK; // полночь по Москве
  // «сегодня» — вечер этого дня; если вечер уже прошёл, через полчаса, но не позже конца дня
  const today = now < midnight + 17 * HOUR ? midnight + 18 * HOUR : Math.min(now + HOUR / 2, midnight + DAY - 60000);
  const slots = [
    midnight - DAY + 11 * HOUR,
    today,
    midnight + DAY + 10 * HOUR,
    midnight - 3 * DAY + 15 * HOUR,
    Math.min(today + HOUR / 4, midnight + DAY - 60000),
    midnight + DAY + 15 * HOUR,
    midnight + 3 * DAY + 12 * HOUR,
    midnight + 7 * DAY + 11 * HOUR,
  ];
  const mine = db
    .prepare(
      "SELECT d.id,d.contact_id FROM deals d JOIN stages s ON s.id=d.stage_id JOIN contacts c ON c.id=d.contact_id WHERE d.deleted_at IS NULL AND s.kind='active' AND c.phone<>'' ORDER BY d.updated_at DESC,d.id DESC LIMIT 15",
    )
    .all();
  const firstOpen = db.prepare(
    'SELECT id FROM tasks WHERE deal_id=? AND completed_at IS NULL AND deleted_at IS NULL ORDER BY due_at,id LIMIT 1',
  );
  db.transaction(() => {
    mine.forEach((deal, index) => {
      db.prepare('UPDATE deals SET owner_id=? WHERE id=?').run(guest, deal.id);
      db.prepare('UPDATE tasks SET owner_id=?,important=0 WHERE deal_id=? AND completed_at IS NULL').run(
        guest,
        deal.id,
      );
      const slot = index % slots.length;
      const due = at(slots[slot]);
      // пункты меню «Задачи» и «Важные»: обе сегодняшние задачи — важные, просроченные — обычные:
      // галочка «Задач» малиновая (есть просроченные), флажок «Важных» зелёный (важные только на сегодня)
      const important = slot === 1 || slot === 4 ? 1 : 0;
      const task = firstOpen.get(deal.id);
      if (task) db.prepare('UPDATE tasks SET due_at=?,important=? WHERE id=?').run(due, important, task.id);
      else
        db.prepare(
          "INSERT INTO tasks (title,task_type,due_at,deal_id,owner_id,important) VALUES ('Перезвонить','Связаться',?,?,?,?)",
        ).run(due, deal.id, guest, important);
    });
  })();
  console.log(`Демо: гостю ${mine.length} сделок с задачами`);
}
// звонки и переписка: подключения «ДемоТел» и «ДемоЧат», вымышленные звонки
// с записями, WhatsApp и Telegram в тех же сделках, три заявки во «Входящих». После выбора сделок гостя (те же сделки)
{
  const { seedDemoComms, seedDemoMail, seedDemoBulk } = await import('./demo-comms.mjs');
  const seeded = seedDemoComms(db);
  const mail = seedDemoMail(db, seeded);
  // остальные сделки: звонки и переписка в 60% сделок, объём разный
  const bulk = seedDemoBulk(db, seeded);
  console.log(
    `Демо: звонки и переписка в ${seeded.deals.length} сделках гостя, письма в ${mail.deals.length}; ` +
      `всего с перепиской ${bulk.deals} из ${bulk.total} сделок (${bulk.rows} записей фона)`,
  );
}
const cookie = `today_session=${token}`;
const base = `http://127.0.0.1:${innerPort}`;

// предел запросов: на адрес 240 в минуту, на всё демо 3000 в минуту (Caddy на сервере без модуля rate_limit)
const PER_IP = Number(process.env.DEMO_RATE_IP) || 240,
  TOTAL = Number(process.env.DEMO_RATE_TOTAL) || 3000;
let windowStart = Date.now(),
  total = 0,
  perIp = new Map();
const limited = req => {
  const now = Date.now();
  if (now - windowStart > 60000) {
    windowStart = now;
    total = 0;
    perIp = new Map();
  }
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0]
    .trim();
  const n = (perIp.get(ip) || 0) + 1;
  perIp.set(ip, n);
  total++;
  return n > PER_IP || total > TOTAL;
};
const send = (res, code, error, extra = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify({ error }));
};
const { DEMO_OFF } = await import('../server/comms/actions.js');
const COMMS_ACTION = /^\/api\/deals\/\d+\/(call|messages|communications\/\d+\/retry)$/;
const proxy = createServer(async (req, res) => {
  try {
    if (limited(req)) return send(res, 429, 'Слишком много запросов, подождите минуту', { 'Retry-After': '60' });
    // «Позвонить», «Написать», «Повторить»: сервер отвечает 403 с текстом демо сам (server/comms/actions.js), но тело
    // запроса прослойка не пропускает, поэтому тот же ответ даёт она
    if (req.method === 'POST' && COMMS_ACTION.test(req.url.split('?')[0])) {
      req.resume();
      return send(res, 403, DEMO_OFF);
    }
    if (!['GET', 'HEAD'].includes(req.method))
      return send(res, 405, 'Демо доступно только для просмотра', { Allow: 'GET, HEAD' });
    if (Number(req.headers['content-length'] || 0) > 0) return send(res, 413, 'Тело запроса не поддерживается');
    if (/^\/api\/(v1|v4)\//.test(req.url)) return send(res, 404, 'Внешний API в демо выключен');
    req.resume();
    const headers = { Cookie: cookie };
    for (const key of ['accept', 'range', 'if-none-match']) if (req.headers[key]) headers[key] = req.headers[key];
    const response = await fetch(base + req.url, { method: req.method, headers, redirect: 'manual' });
    res.statusCode = response.status;
    for (const key of [
      'content-type',
      'cache-control',
      'content-disposition',
      'content-range',
      'content-security-policy',
      'x-content-type-options',
      'referrer-policy',
      'etag',
      'location',
    ]) {
      const value = response.headers.get(key);
      if (value) res.setHeader(key, value);
    }
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.end(req.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
  } catch {
    res.statusCode = 502;
    res.end('Ошибка демо-сервера');
  }
});
const port = Number(process.env.DEMO_PORT) || 3001;
proxy.listen(port, process.env.DEMO_HOST || '0.0.0.0', () =>
  console.log(`today CRM демо: порт ${port}, только просмотр, вымышленные данные`),
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    proxy.close();
    db.close();
    rmSync(folder, { recursive: true, force: true });
    process.exit(0);
  });
