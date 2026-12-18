// Демонстрационный сервер today CRM: во временной папке поднимает настоящее приложение, наполняет его вымышленными
// данными и отдаёт наружу через прокси с готовой сессией администратора. С PUBLIC_DEMO_READ_ONLY=1 записи закрыты.
// Запуск: npm run build, затем node scripts/demo.mjs (порт DEMO_PORT, адрес DEMO_HOST).
// node scripts/demo.mjs --export <папка> только сохраняет базу today-crm.db и вложения uploads/ в папку и завершается:
// так демо-данные попадают в сборку настольного приложения (desktop/prepare.js --demo).
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

const root = resolve(import.meta.dirname, '..');
const exportFlag = process.argv.indexOf('--export');
const exportDir = exportFlag === -1 ? undefined : process.argv[exportFlag + 1];
if (exportFlag !== -1 && !exportDir) {
  console.error('Укажите папку: node scripts/demo.mjs --export <папка>');
  process.exit(1);
}
if (!exportDir && !existsSync(join(root, 'dist/index.html'))) {
  console.error('Сначала соберите интерфейс: npm run build');
  process.exit(1);
}

const workDir = mkdtempSync(join(tmpdir(), 'today-crm-demo-'));
process.env.DATABASE_PATH = join(workDir, 'demo.db');
process.env.UPLOAD_DIR = join(workDir, 'uploads');
process.env.NODE_ENV = 'test';
process.env.TODAY_CRM_WEBHOOK_WORKER = '1';

const { app, db } = await import('../server/index.js');
const { roleForOld } = await import('../server/access/migrate.js');

const inner = app.listen(0, '127.0.0.1');
await new Promise(done => inner.once('listening', done));
const innerUrl = `http://127.0.0.1:${inner.address().port}`;
let session = '';

async function call(path, method = 'GET', payload) {
  const res = await fetch(`${innerUrl}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: session },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) session = setCookie.split(';')[0];
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

// ---------- вымышленные данные ----------

const DEMO_PASSWORD = 'demo-only-local-password';
const DAY = 86400000;

const COMPANIES = [
  'Вектор Диджитал',
  'Норд Студио',
  'Городские сервисы',
  'Новая Линия',
  'Альфа Лаб',
  'Пиксель Про',
  'Точка Роста',
  'Меридиан',
  'Бизнес Платформа',
  'Техно Сфера',
  'Зелёный Дом',
  'Квант Медиа',
  'Северный Проект',
  'Форма Групп',
  'Авангард ИТ',
  'Креатив Парк',
  'Старт Консалт',
  'Белый Квадрат',
];
const FIRST_NAMES = [
  'Мария',
  'Алексей',
  'Елена',
  'Дмитрий',
  'Ольга',
  'Павел',
  'Наталья',
  'Игорь',
  'Дарья',
  'Сергей',
  'Анна',
  'Роман',
  'Ирина',
  'Андрей',
  'Светлана',
  'Артём',
  'Татьяна',
  'Максим',
];
const LAST_NAMES = [
  'Иванова',
  'Петров',
  'Соколова',
  'Орлов',
  'Кузнецова',
  'Миронов',
  'Беляева',
  'Фёдоров',
  'Зайцева',
  'Волков',
  'Морозова',
  'Громов',
  'Сидорова',
  'Смирнов',
  'Новикова',
  'Егоров',
  'Лебедева',
  'Борисов',
];
const POSITIONS = ['Генеральный директор', 'Маркетинг-директор', 'Руководитель продаж'];
const CONTACT_TAGS = ['ЛПР', 'Маркетинг', 'Продажи'];
const COMPANY_TAGS = ['Ключевой клиент', 'Партнёр', '', ''];
const DEAL_NAMES = [
  'Внедрение системы продаж',
  'Аудит лидогенерации',
  'Новая воронка заявок',
  'Пилот AI-ассистента',
  'Автоматизация CRM',
  'Исследование рынка',
  'Outbound-кампания',
  'Обновление сайта',
  'Контент-система',
  'Настройка аналитики',
  'Интеграция заявок',
  'Программа партнёров',
  'Пакет маркетинга',
  'Серия встреч',
  'Тестовый запуск',
  'Рост конверсии',
  'Обработка обращений',
  'Стратегическая сессия',
];
const DEAL_SOURCES = ['Сайт', 'Рекомендация', 'Вебинар', 'Исходящий'];
const DEAL_TAGS = ['Приоритет, Пилот', 'Тёплый лид', 'Партнёр'];
const PROJECT_TYPES = ['Консалтинг', 'Автоматизация', 'Аналитика'];
const TASK_TITLES = ['Обсудить условия', 'Отправить предложение', 'Провести демонстрацию'];
const EXTRA_TASK_TITLES = [
  'Уточнить сроки',
  'Подготовить расчёт',
  'Отправить кейсы',
  'Согласовать встречу',
  'Проверить договор',
  'Обсудить пилот',
  'Позвонить клиенту',
  'Вернуться с предложением',
];
// чек-листы трёх демо-задач (ключ — номер задачи в цикле), done — сколько первых пунктов отмечено
const CHECKLISTS = {
  1: {
    items: [
      'Собрать расчёт по тарифам',
      'Согласовать скидку с руководителем',
      'Приложить кейсы',
      'Отправить письмо клиенту',
    ],
    done: 2,
  },
  2: {
    items: ['Проверить доступ к демо-стенду', 'Подготовить сценарий показа', 'Пригласить технического специалиста'],
    done: 1,
  },
  3: {
    items: [
      'Уточнить бюджет',
      'Выяснить, кто принимает решение',
      'Назвать сроки запуска',
      'Договориться о следующем звонке',
      'Записать итоги в сделку',
    ],
    done: 0,
  },
};

const pick = (list, i) => list[i % list.length];
const two = n => String(n).padStart(2, '0');

// ---------- шаги наполнения ----------

async function createTeam() {
  const admin = await call('/setup', 'POST', {
    name: 'Демо администратор',
    email: 'admin@demo.example',
    password: DEMO_PASSWORD,
  });
  await call('/settings', 'PATCH', { name: 'Демо CRM' });
  const group = await call('/user-groups', 'POST', { name: 'Отдел продаж' });
  const roleId = roleForOld(db, { role: 'member' });
  const addUser = (name, email) =>
    call('/users', 'POST', { name, email, password: DEMO_PASSWORD, role_id: roleId, group_id: group.id });
  const anna = await addUser('Анна Сергеева', 'anna@demo.example');
  const ilya = await addUser('Илья Морозов', 'ilya@demo.example');
  return { admin, team: [anna, ilya] };
}

// компании и по одному контакту в каждой; владельцы чередуются между сотрудниками
async function createDirectory(team) {
  const pairs = [];
  for (const [i, name] of COMPANIES.entries()) {
    const n = i + 1;
    const owner = i % 2 ? team[0] : team[1];
    const company = await call('/companies', 'POST', {
      name,
      owner_id: owner.id,
      website: `https://company-${n}.example`,
      phone: `+7 000 100-00-${two(n)}`,
      email: `hello@company-${n}.example`,
      tags: pick(COMPANY_TAGS, i),
    });
    const contact = await call('/contacts', 'POST', {
      name: `${FIRST_NAMES[i]} ${LAST_NAMES[i]}`,
      company_id: company.id,
      owner_id: owner.id,
      position: pick(POSITIONS, i),
      phone: `+7 000 000-00-${two(n)}`,
      email: `person-${n}@demo.example`,
      tags: pick(CONTACT_TAGS, i),
    });
    pairs.push({ company, contact });
  }
  return { companies: pairs.map(pair => pair.company), contacts: pairs.map(pair => pair.contact) };
}

async function createDeals({ team, companies, contacts, stages }) {
  const active = stages.filter(s => s.kind === 'active');
  const deals = [];
  for (const [i, name] of DEAL_NAMES.entries())
    deals.push(
      await call('/deals', 'POST', {
        name,
        stage_id: pick(active, i).id,
        company_id: companies[i].id,
        contact_id: contacts[i].id,
        owner_id: (i % 2 ? team[0] : team[1]).id,
        price: 35000 + i * 8500,
        source: pick(DEAL_SOURCES, i),
        tags: pick(DEAL_TAGS, i),
      }),
    );

  const typeField = await call('/custom-fields', 'POST', {
    entity_type: 'deal',
    name: 'Тип проекта',
    field_type: 'select',
    options: PROJECT_TYPES,
  });
  for (const [i, deal] of deals.entries())
    await call(`/custom-fields/${typeField.id}/values/${deal.id}`, 'PUT', { value: pick(PROJECT_TYPES, i) });

  await call('/deals', 'POST', {
    name: 'Продолжение проекта',
    stage_id: active[2].id,
    company_id: companies[0].id,
    contact_id: contacts[0].id,
    owner_id: team[1].id,
    price: 98000,
    source: 'Повторное обращение',
    tags: 'Повторная сделка',
  });
  await call(`/deals/${deals[0].id}/contacts`, 'POST', { contact_id: contacts[1].id });
  await call(`/deals/${deals[14].id}`, 'PATCH', { stage_id: stages.find(s => s.kind === 'won').id });
  await call(`/deals/${deals[15].id}`, 'PATCH', {
    stage_id: stages.find(s => s.kind === 'lost').id,
    loss_reason: 'Дорого',
  });
  return deals;
}

async function createTasks({ team, deals }) {
  for (let i = 0; i < 9; i++) {
    const allDay = i === 5;
    const due = new Date(Date.now() + (i - 2) * DAY);
    if (allDay) due.setHours(23, 59, 0, 0);
    const meeting = i % 3 === 2;
    const checklist = CHECKLISTS[i];
    const task = await call('/tasks', 'POST', {
      title: pick(TASK_TITLES, i),
      task_type: meeting ? 'Встреча' : i % 3 === 1 ? 'Письмо' : 'Связаться',
      deal_id: deals[i].id,
      owner_id: (i % 2 ? team[0] : team[1]).id,
      due_at: due.toISOString(),
      duration_minutes: meeting && !allDay ? 30 : 0,
      all_day: allDay,
      checklist: checklist?.items,
    });
    if (checklist?.done) {
      const { items } = await call(`/tasks/${task.id}/checklist`);
      for (const item of items.slice(0, checklist.done))
        await call(`/tasks/${task.id}/checklist/${item.id}`, 'PATCH', { done: true });
    }
    if (i === 0)
      await call(`/tasks/${task.id}`, 'PATCH', {
        completed: true,
        result: 'Клиент подтвердил интерес, договорились подготовить расчёт.',
      });
  }

  // дополнительные задачи: завтра по получасовой сетке, пять рабочих дней со следующего понедельника, пять дней через два месяца
  const now = new Date();
  const at = (monthShift, day, hour) => new Date(now.getFullYear(), now.getMonth() + monthShift, day, hour);
  const tomorrow = at(0, now.getDate() + 1, 10);
  const nextMonday = at(0, now.getDate() + ((8 - now.getDay()) % 7 || 7), 10);
  const later = at(2, 3, 10);
  const slots = [
    ...Array.from({ length: 10 }, (_, k) => new Date(tomorrow.getTime() + k * 30 * 60000)),
    ...Array.from({ length: 5 }, (_, k) => new Date(nextMonday.getTime() + k * DAY)),
    ...Array.from({ length: 5 }, (_, k) => new Date(later.getTime() + k * DAY)),
  ];
  for (const [i, slot] of slots.entries()) {
    const meeting = i % 5 === 3;
    await call('/tasks', 'POST', {
      title: pick(EXTRA_TASK_TITLES, i),
      task_type: meeting ? 'Встреча' : 'Связаться',
      deal_id: deals[(i + 3) % deals.length].id,
      owner_id: team[i % 2].id,
      due_at: slot.toISOString(),
      duration_minutes: meeting ? 30 : 0,
    });
  }
}

async function createHistory({ deals, companies, pipeline }) {
  const dealPath = `/deals/${deals[0].id}`;
  const focus = `/deals/${deals[16].id}`;
  await call(`${dealPath}/notes`, 'POST', { body: 'Демо-заметка: обсудили задачи и согласовали следующий шаг.' });
  const pinned = await call(`${focus}/notes`, 'POST', {
    body: 'Перед встречей отправить клиенту обновлённое коммерческое предложение и согласовать участников.',
  });
  await call(`${focus}/notes/${pinned.id}`, 'PATCH', { pinned: true });
  await call(`${focus}/communications`, 'POST', {
    kind: 'call',
    direction: 'outgoing',
    body: 'Демо-звонок: обсудили задачу и договорились о следующем шаге.',
  });
  await call(`${focus}/communications`, 'POST', {
    kind: 'email',
    direction: 'incoming',
    subject: 'Материалы для встречи',
    body: 'Демо-письмо: клиент прислал вопросы перед встречей.',
  });
  await call(`/entity-notes/company/${companies[1].id}`, 'POST', {
    body: 'Демо-заметка: компания заинтересована в пилоте.',
  });
  await call('/inbox', 'POST', {
    pipeline_id: pipeline.id,
    title: 'Новый запрос на консультацию',
    contact_name: 'Тестовый лид',
    company_name: 'Демо компания',
    email: 'lead@demo.example',
    source: 'Форма сайта',
    message: 'Хотим обсудить пилот.',
  });
  const upload = await fetch(`${innerUrl}/api/attachments/deal/${deals[0].id}`, {
    method: 'POST',
    headers: {
      Cookie: session,
      'Content-Type': 'application/octet-stream',
      'x-file-name': encodeURIComponent('demo-brief.txt'),
      'x-file-type': 'text/plain',
    },
    body: Buffer.from('today CRM demo file. No real customer data.\n'),
  });
  if (!upload.ok) throw new Error(`Демо-файл: ${upload.status}`);
}

// наполнение по порядку: команда, вторая воронка, справочник, сделки, задачи, история
async function seed() {
  const { team } = await createTeam();
  const pipeline = (await call('/pipelines'))[0];
  const stages = await call(`/stages?pipeline_id=${pipeline.id}`);
  await call('/pipelines', 'POST', { name: 'Повторные продажи' });
  const { companies, contacts } = await createDirectory(team);
  const deals = await createDeals({ team, companies, contacts, stages });
  await createTasks({ team, deals });
  await createHistory({ deals, companies, pipeline });
}

function closeInner() {
  inner.closeAllConnections();
  inner.close();
  db.close();
  rmSync(workDir, { recursive: true, force: true });
}

try {
  await seed();
} catch (err) {
  closeInner();
  console.error(err);
  process.exit(1);
}

// Копия для чужих компьютеров: без сессий входа, ссылок отмены и секрета подписи курсоров переписки (сервер создаст
// его заново). comms_thread_secret остаётся: по нему уже посчитаны ключи разговоров, а номера в демо вымышлены.
if (exportDir) {
  const target = resolve(exportDir);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const file = join(target, 'today-crm.db');
  db.prepare('VACUUM INTO ?').run(file);
  if (existsSync(process.env.UPLOAD_DIR)) cpSync(process.env.UPLOAD_DIR, join(target, 'uploads'), { recursive: true });
  closeInner();
  const copy = new Database(file);
  copy.exec(
    "DELETE FROM sessions; DELETE FROM undo_actions; DELETE FROM app_settings WHERE key = 'comms_cursor_secret'; VACUUM;",
  );
  copy.close();
  console.log(`Демо-данные сохранены: ${target}`);
  process.exit(0);
}

// ---------- прокси наружу ----------

const jsonHead = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const MAX_BODY = 16 * 1024 * 1024;
const READ_METHODS = ['GET', 'HEAD'];
const FORWARD_REQUEST_HEADERS = ['x-file-name', 'x-file-type', 'range', 'authorization', 'idempotency-key'];
const FORWARD_RESPONSE_HEADERS = ['content-type', 'cache-control', 'content-disposition', 'content-range'];

async function readBody(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_BODY) return null;
    parts.push(part);
  }
  return parts.length ? Buffer.concat(parts) : undefined;
}

// отказ прокси JSON-ответом
const refuse = (res, status, error, extraHead = {}) =>
  res.writeHead(status, { ...jsonHead, ...extraHead }).end(JSON.stringify({ error }));

// каждый запрос уходит во внутренний сервер с сессией администратора; наружу — только нужные заголовки ответа
async function forward(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  const reading = READ_METHODS.includes(req.method);
  if (process.env.PUBLIC_DEMO_READ_ONLY === '1' && !reading)
    return refuse(res, 405, 'Публичное демо доступно только для просмотра', { Allow: 'GET, HEAD' });
  if (reading && Number(req.headers['content-length'] || 0) > 0)
    return refuse(res, 413, 'Тело запроса не поддерживается');
  if (reading) req.resume();
  const body = reading ? undefined : await readBody(req);
  if (body === null) return res.writeHead(413).end();
  const headers = { 'Content-Type': req.headers['content-type'] || 'application/json', Cookie: session };
  for (const key of FORWARD_REQUEST_HEADERS) if (req.headers[key]) headers[key] = req.headers[key];
  const reply = await fetch(innerUrl + req.url, {
    method: req.method,
    headers,
    body,
    duplex: body ? 'half' : undefined,
  });
  res.statusCode = reply.status;
  for (const key of FORWARD_RESPONSE_HEADERS) {
    const value = reply.headers.get(key);
    if (value) res.setHeader(key, value);
  }
  res.end(Buffer.from(await reply.arrayBuffer()));
}

const proxy = createServer((req, res) =>
  forward(req, res).catch(() => {
    res.statusCode = 502;
    res.end('Ошибка демонстрационного сервера');
  }),
);

const port = Number(process.env.DEMO_PORT) || 3002;
const host = process.env.DEMO_HOST || '127.0.0.1';
proxy.listen(port, host, () => console.log(`today CRM, демо: http://${host}:${port} (только вымышленные данные)`));

function shutdown() {
  proxy.closeAllConnections();
  proxy.close();
  closeInner();
  process.exit(0);
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
