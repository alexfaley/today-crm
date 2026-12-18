#!/usr/bin/env node
// today CRM: демо-база для раздела «Отчёты» и публичной демки. Только вымышленные данные.
//   node scripts/seed-reports-demo.mjs <путь к новой базе.db> [--months 6] [--seed 42] [--coffee]
// --lang en|sr — те же вымышленные данные по-английски или по-сербски (латиница), с суммами в долларах или динарах
// (окно отчётов на трёх языках, промо-сайт); без ключа — по-русски, в рублях. Только вместе с --coffee.
// --coffee — маленькая команда для окна отчётов на промо-сайте (scripts/reports-window.mjs):
// вымышленная фирма ставит кофемашины и возит зерно в офисы, три менеджера (ровная, с просрочкой, новенькая с быстрым
// ответом), воронки «Новые клиенты» и «Повторные поставки», сделок около сотни за два месяца. Без ключа — прежнее демо
// Две воронки за последние месяцы: «ДЕМО: ВХОДЯЩИЕ ЗАЯВКИ» и «ДЕМО: ИСХОДЯЩИЙ АУТРИЧ»; три менеджера с разным стилем,
// заявки ночью и в выходные, ответы лидов, пинги, успешные, проигранные и брошенные сделки. Даты — в прошлом, история
// этапов и переписка пишутся напрямую, поэтому на время заливки триггеры истории этапов снимаются и потом возвращаются.
import { existsSync } from 'node:fs';
import { randomBytes, scryptSync } from 'node:crypto';
import { createDb } from '../server/db.js';
import { roleForOld } from '../server/access/migrate.js';
import { createTriggerTables } from '../server/triggers.js';
import { setReportRoles } from '../server/reports.js';

const args = process.argv.slice(2);
const path = args.find((a, i) => !a.startsWith('--') && !['--months', '--seed', '--lang'].includes(args[i - 1]));
const coffee = args.includes('--coffee');
// язык вымышленных данных: say('по-русски', 'in English', 'na srpskom')
const langArg = args.includes('--lang') ? args[args.indexOf('--lang') + 1] : 'ru';
const L = coffee && ['en', 'sr'].includes(langArg) ? langArg : 'ru';
const say = (ru, en, sr) => ({ ru, en, sr })[L];
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? Number(args[i + 1]) : def;
};
if (!path) {
  console.error('Укажите путь к новой базе: node scripts/seed-reports-demo.mjs demo.db');
  process.exit(1);
}
if (existsSync(path)) {
  console.error('Файл уже есть — демо-база создаётся только с нуля');
  process.exit(1);
}
const months = opt('months', coffee ? 2 : 6);
let state = opt('seed', 42) >>> 0;
const rnd = () => {
  state = (state * 1664525 + 1013904223) >>> 0;
  return state / 4294967296;
};
const pick = list => list[Math.floor(rnd() * list.length)];
const chance = p => rnd() < p;
const between = (a, b) => a + rnd() * (b - a);
const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  MSK = 3 * HOUR;
const sql = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const mskHour = ms => new Date(ms + MSK).getUTCHours() + new Date(ms + MSK).getUTCMinutes() / 60;
const mskDay = ms => new Date(ms + MSK).getUTCDay();
const working = ms => mskDay(ms) >= 1 && mskDay(ms) <= 5 && mskHour(ms) >= 10 && mskHour(ms) < 19;
// ближайшее рабочее время не раньше ms (10:00 следующего рабочего дня, если сейчас нерабочее)
const nextWorking = ms => {
  let t = ms;
  for (let i = 0; i < 14 * 24 && !working(t); i++) {
    const h = mskHour(t);
    t += h >= 19 || h < 10 ? Math.max(15 * MIN, ((h >= 19 ? 34 : 10) - h) * HOUR) : HOUR;
  }
  return t;
};
const hash = password => {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
};

const db = createDb(path);
createTriggerTables(db);
db.exec('DROP TRIGGER IF EXISTS trg_deal_stage_insert; DROP TRIGGER IF EXISTS trg_deal_stage_update;');
const now = Date.now(),
  start = now - months * 30 * DAY;

// ── люди: директор и три менеджера с разным стилем ──
// роль — по прежнему полю role (администратор или сотрудник без запретов), тем же переносом, что при первом запуске
const user = (name, email, role) =>
  db
    .prepare('INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,?)')
    .run(name, email, hash('demo-only-' + randomBytes(6).toString('hex')), roleForOld(db, { role })).lastInsertRowid;
const director = user(say('Светлана Директорова', 'Susan Hale', 'Snežana Petrović'), 'director@demo.example', 'admin');
const managers = coffee
  ? [
      // ровная: отвечает за полчаса, просрочек мало
      {
        id: user(say('Марина Соколова', 'Emma Carter', 'Marina Jovanović'), 'marina@coffee.example', 'member'),
        react: 25,
        offHours: 0.15,
        win: 1.7,
        reply: 40,
        pings: 0.7,
      },
      // с просрочкой: отвечает медленно, задачи висят
      {
        id: user(say('Олег Никитин', 'Oliver Grant', 'Ognjen Nikolić'), 'oleg@coffee.example', 'member'),
        react: 80,
        offHours: 0.05,
        win: 1.3,
        reply: 150,
        pings: 0.4,
      },
      // новенькая (три недели в команде): отвечает за минуты
      {
        id: user(say('Даша Лебедева', 'Daisy Miller', 'Dragana Lazić'), 'dasha@coffee.example', 'member'),
        react: 6,
        offHours: 0.4,
        win: 1.5,
        reply: 12,
        pings: 0.85,
        since: Date.now() - 21 * 24 * 3600000,
      },
    ]
  : [
      {
        id: user('Анна Быстрова', 'anna@demo.example', 'member'),
        react: 12,
        offHours: 0.35,
        win: 1.25,
        reply: 20,
        pings: 0.85,
      },
      {
        id: user('Илья Морозов', 'ilya@demo.example', 'member'),
        react: 75,
        offHours: 0.05,
        win: 0.9,
        reply: 140,
        pings: 0.45,
      },
      {
        id: user('Ольга Белова', 'olga@demo.example', 'member'),
        react: 30,
        offHours: 0.15,
        win: 1.05,
        reply: 55,
        pings: 0.65,
      },
    ];
// кто работал в момент t: новенькая получает сделки только с первого дня
const pickOwner = t => (coffee ? pick(managers.filter(m => !m.since || m.since <= t)) : pick(managers));
for (const p of db.prepare('SELECT id FROM pipelines').all()) db.prepare('DELETE FROM pipelines WHERE id=?').run(p.id);

const companies = coffee
  ? [
      say('Офис на Лесной', 'Office on Elm Street', 'Kancelarija u Knez Mihailovoj'),
      say('Коворкинг «Точка»', 'Hub Coworking', 'Kovorking „Tačka”'),
      say('IT-офис на Савёловской', 'IT office on Mill Road', 'IT kancelarija na Novom Beogradu'),
      say('Клиника на Профсоюзной', 'Clinic on Park Avenue', 'Klinika na Vračaru'),
      say('Автосалон на Варшавке', 'Car dealer on West Road', 'Auto-salon na Autokomandi'),
      say('Бизнес-центр «Ривер»', 'Riverside Business Center', 'Poslovni centar „Ušće”'),
      say('Юристы на Тверской', 'Law firm on King Street', 'Advokati u Takovskoj'),
      say('Студия дизайна на Китай-городе', 'Design studio in Soho', 'Dizajn studio na Dorćolu'),
      say('Барбершоп на Арбате', 'Barbershop on Main Street', 'Berbernica na Zelenom vencu'),
      say('Отель «Сокол»', 'Falcon Hotel', 'Hotel „Soko”'),
      say('Склад в Химках', 'Warehouse in Bridgeport', 'Magacin u Zemunu'),
      say('Школа английского на Соколе', 'English school on Oak Avenue', 'Škola engleskog na Banovom brdu'),
      say('Агентство на Павелецкой', 'Agency on Bridge Street', 'Agencija na Slaviji'),
      say('Стоматология на Беговой', 'Dental clinic on Hill Road', 'Stomatologija na Voždovcu'),
      say('Фитнес-клуб на Динамо', 'Fitness club by the stadium', 'Fitnes klub na Karaburmi'),
      say('Банк, отделение на Мясницкой', 'Bank, Market Street branch', 'Banka, filijala u Nemanjinoj'),
      say('Типография на Электрозаводской', 'Print shop on Canal Street', 'Štamparija na Čukarici'),
      say('Шоурум мебели на Нагатинской', 'Furniture showroom on Lake Drive', 'Salon nameštaja na Bulevaru'),
    ]
  : [
      'ООО «Северный ветер»',
      'ГК «Кедр»',
      'АО «Полимерпласт»',
      'ООО «Хлебный дом»',
      'Студия «Окно»',
      'ООО «Транслогик»',
      'Клиника «Здоровье+»',
      'ООО «ЭкоФерма»',
      'Школа «Лингва»',
      'ООО «СтройМастер»',
      'Кофейня «Зерно»',
      'ООО «ТехноПарк»',
      'Агентство «Маршрут»',
      'ООО «Альфа-Сервис»',
      'Фабрика «Уют»',
      'ООО «Медиагрупп»',
      'Сеть «Фитнес-Лайн»',
      'ООО «Вектор»',
      'Типография «Лист»',
      'ООО «Гранд-Отель»',
    ];
// название сделки в окне отчётов: место и что везём
const coffeeDeal = (place, repeat) =>
  repeat
    ? `${place}, ${pick(say(['зерно на месяц', 'зерно 20 кг', 'зерно и молоко', 'обслуживание машин'], ['beans for a month', 'beans, 20 kg', 'beans and milk', 'machine service'], ['zrno za mesec', 'zrno 20 kg', 'zrno i mleko', 'servis aparata']))}`
    : `${place}, ${pick(say(['1 машина', '2 машины', '2 машины', '3 машины', 'машина и зерно'], ['1 machine', '2 machines', '2 machines', '3 machines', 'machine and beans'], ['1 aparat', '2 aparata', '2 aparata', '3 aparata', 'aparat i zrno']))}`;
const firstRu = [
  'Алексей',
  'Мария',
  'Дмитрий',
  'Елена',
  'Сергей',
  'Ольга',
  'Андрей',
  'Наталья',
  'Игорь',
  'Татьяна',
  'Павел',
  'Ирина',
  'Максим',
  'Юлия',
  'Роман',
  'Анастасия',
];
// фамилии в мужской форме; у женских имён — женская (+«а»), иначе выходило бы «Иван Михайлова»
const lastRu = [
  'Иванов',
  'Петров',
  'Смирнов',
  'Кузнецов',
  'Попов',
  'Васильев',
  'Соколов',
  'Михайлов',
  'Новиков',
  'Фёдоров',
  'Морозов',
  'Волков',
  'Лебедев',
  'Козлов',
];
const female = new Set(['Мария', 'Елена', 'Ольга', 'Наталья', 'Татьяна', 'Ирина', 'Юлия', 'Анастасия']);
const first = say(
  firstRu,
  [
    'James',
    'Mary',
    'David',
    'Emily',
    'Michael',
    'Sarah',
    'Andrew',
    'Laura',
    'Peter',
    'Kate',
    'Paul',
    'Anna',
    'Max',
    'Julia',
    'Ryan',
    'Grace',
  ],
  [
    'Aleksandar',
    'Marija',
    'Dragan',
    'Jelena',
    'Stefan',
    'Milica',
    'Nikola',
    'Ana',
    'Igor',
    'Tamara',
    'Pavle',
    'Ivana',
    'Marko',
    'Jovana',
    'Luka',
    'Sanja',
  ],
);
const last = say(
  lastRu,
  [
    'Smith',
    'Brown',
    'Taylor',
    'Wilson',
    'Davies',
    'Evans',
    'Thomas',
    'Johnson',
    'Roberts',
    'Walker',
    'Wright',
    'Hughes',
    'Green',
    'Hall',
  ],
  [
    'Jovanović',
    'Petrović',
    'Nikolić',
    'Marković',
    'Đorđević',
    'Stojanović',
    'Ilić',
    'Pavlović',
    'Popović',
    'Kovačević',
    'Stanković',
    'Simić',
    'Lukić',
    'Savić',
  ],
);
// по-английски и по-сербски фамилия одна для всех
const fullName = (name, surname) => `${name} ${L === 'ru' && female.has(name) ? surname + 'а' : surname}`;
const companyIds = companies.map(
  name => db.prepare('INSERT INTO companies (name) VALUES (?)').run(name).lastInsertRowid,
);
// телефоны не повторяются: одинаковый номер у двух контактов — дубль, его отменит защита (server/duplicate-guard.js).
// Число контактов зависит от сегодняшней даты, поэтому совпадение случайных номеров возможно в любой день
const usedPhones = new Set();
const phone = () => {
  let number;
  do number = say('+7 900 ', '+1 555 ', '+381 60 ') + String(Math.floor(rnd() * 9e6)).padStart(7, '0');
  while (usedPhones.has(number));
  usedPhones.add(number);
  return number;
};
const contact = companyIdx =>
  db
    .prepare('INSERT INTO contacts (name,company_id,phone) VALUES (?,?,?)')
    .run(fullName(pick(first), pick(last)), companyIds[companyIdx], phone()).lastInsertRowid;

function pipeline(name, order, stages) {
  const pid = db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,?)').run(name, order).lastInsertRowid;
  const ids = {};
  stages.forEach(([key, title, color, kind, role], i) => {
    ids[key] = {
      id: db
        .prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)')
        .run(pid, title, color, kind === 'active' ? i : kind === 'won' ? 10005 : 11005, kind).lastInsertRowid,
      title,
      role,
    };
  });
  setReportRoles(
    db,
    pid,
    Object.fromEntries(
      Object.values(ids)
        .filter(s => s.role)
        .map(s => [s.id, s.role]),
    ),
  );
  return { pid, ids };
}
const inbound = pipeline(coffee ? say('Новые клиенты', 'New clients', 'Novi klijenti') : 'ДЕМО: ВХОДЯЩИЕ ЗАЯВКИ', 0, [
  ['new', coffee ? say('Заявка', 'Request', 'Upit') : 'Новая заявка', '#c1e0ff', 'active'],
  [
    'work',
    coffee ? say('Связались', 'Contacted', 'Kontaktirani') : 'Взяли в работу',
    '#98cbff',
    'active',
    'first_touch',
  ],
  [
    'need',
    coffee ? say('Дегустация', 'Tasting', 'Degustacija') : 'Выявили потребность',
    '#ffdc7f',
    'active',
    'replied',
  ],
  ['offer', coffee ? say('КП', 'Proposal', 'Ponuda') : 'Отправили КП', '#deff81', 'active', 'proposal'],
  ['meet', coffee ? say('Договор', 'Contract', 'Ugovor') : 'Встреча', '#87f2c0', 'active', 'meeting'],
  [
    'won',
    coffee ? say('Машины стоят', 'Machines installed', 'Aparati postavljeni') : 'Успешно реализовано',
    '#ccff66',
    'won',
  ],
  ['lost', coffee ? say('Отказ', 'Declined', 'Odbili') : 'Закрыто и не реализовано', '#d5d8db', 'lost'],
]);
const outbound = coffee
  ? pipeline(say('Повторные поставки', 'Repeat deliveries', 'Ponovne isporuke'), 1, [
      ['base', say('Пора заказать', 'Time to reorder', 'Vreme za porudžbinu'), '#c1e0ff', 'active'],
      ['cold', say('Напомнили', 'Reminded', 'Podsetili'), '#98cbff', 'active', 'first_touch'],
      ['ping1', say('Напомнили ещё раз', 'Reminded again', 'Ponovo podsetili'), '#ffdc7f', 'active', 'ping'],
      ['ping2', say('Третье напоминание', 'Third reminder', 'Treći podsetnik'), '#ffc8c8', 'active', 'ping'],
      ['replied', say('Подтвердили заказ', 'Order confirmed', 'Potvrdili porudžbinu'), '#deff81', 'active', 'replied'],
      ['meet', say('Собираем заказ', 'Packing the order', 'Pakujemo porudžbinu'), '#87f2c0', 'active', 'meeting'],
      ['offer', say('Счёт выставлен', 'Invoice sent', 'Faktura poslata'), '#ccc8f9', 'active', 'proposal'],
      ['won', say('Доставлено', 'Delivered', 'Isporučeno'), '#ccff66', 'won'],
      ['lost', say('Не заказали', 'Did not order', 'Nisu poručili'), '#d5d8db', 'lost'],
    ])
  : pipeline('ДЕМО: ИСХОДЯЩИЙ АУТРИЧ', 1, [
      ['base', 'База', '#c1e0ff', 'active'],
      ['cold', 'Написали в холод', '#98cbff', 'active', 'first_touch'],
      ['ping1', 'Пинганули 1 раз', '#ffdc7f', 'active', 'ping'],
      ['ping2', 'Пинганули 2 раз', '#ffc8c8', 'active', 'ping'],
      ['replied', 'Ответили, интерес', '#deff81', 'active', 'replied'],
      ['meet', 'Встреча', '#87f2c0', 'active', 'meeting'],
      ['offer', 'Готовим КП', '#ccc8f9', 'active', 'proposal'],
      ['won', 'Успешно реализовано', '#ccff66', 'won'],
      ['lost', 'Закрыто и не реализовано', '#d5d8db', 'lost'],
    ]);

const insDeal = db.prepare(
  'INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,price,source,created_at,updated_at,loss_reason) VALUES (?,?,?,?,?,?,?,?,?,?)',
);
const insHist = db.prepare(
  'INSERT INTO deal_stage_history (deal_id,from_pipeline_id,from_stage_id,from_stage_name,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
);
// демо-переписка прочитана (seen_at = created_at): новыми бывают только входящие из подключений
const insComm = db.prepare(
  'INSERT INTO deal_communications (deal_id,user_id,kind,direction,subject,body,created_at,seen_at) VALUES (?,?,?,?,?,?,?,?)',
);
const insTask = db.prepare(
  'INSERT INTO tasks (title,task_type,due_at,completed_at,completion_result,deal_id,owner_id,created_at,created_by,all_day) VALUES (?,?,?,?,?,?,?,?,?,1)',
);
const insNote = db.prepare('INSERT INTO notes (deal_id,user_id,body,created_at) VALUES (?,?,?,?)');
let counts = { deals: 0, comms: 0, tasks: 0 };
// суммы окна отчётов: рубли, доллары (машины $1 500–7 500, зерно $375–1 500) или динары; валюта — настройкой установки,
// её берут карточки «Директору» (server/reports.js), а браузер выбирает ту же по языку (src/money.js)
const PRICE = say(1000, 25, 1200);
if (coffee)
  db.prepare('INSERT OR REPLACE INTO app_settings (key,value) VALUES (?,?)').run('currency', say('RUB', 'USD', 'RSD'));

// задачи во входящих сделках (в демо нужны просроченные задачи у менеджеров).
// Свой генератор случайных чисел — остальные демо-данные не меняются. Срок задачи — от «сейчас», поэтому при каждом
// старте демо есть и просроченные, и на сегодня, и на будущее. У Ильи просрочек больше, у Анны меньше.
let taskState = 20261122;
const trnd = () => {
  taskState = (taskState * 1664525 + 1013904223) >>> 0;
  return taskState / 4294967296;
};
const tBetween = (a, b) => a + trnd() * (b - a),
  tChance = p => trnd() < p;
const overdueRate = coffee ? [0.12, 0.55, 0.1] : [0.12, 0.45, 0.28]; // по порядку в managers
const nextTask = {
  // тип задачи в базе всегда по-русски (src/task-types.js), подпись переводит интерфейс; текст — на языке данных
  work: ['Связаться', say('Уточнить задачу клиента', 'Clarify what the client needs', 'Razjasniti šta klijentu treba')],
  need: ['КП', say('Подготовить КП', 'Prepare a proposal', 'Pripremiti ponudu')],
  offer: ['Связаться', say('Обсудить КП', 'Discuss the proposal', 'Razgovarati o ponudi')],
  meet: ['Встреча', say('Провести встречу', 'Hold the meeting', 'Održati sastanak')],
};
const localNoon = ms => {
  const d = new Date(ms + MSK);
  d.setUTCHours(20, 59, 0, 0);
  return d.getTime() - MSK;
}; // конец дня по Москве
function inboundTasks(dealId, owner, steps) {
  const [key, at] = steps.at(-1);
  if (!nextTask[key]) return; // новые, успешные и закрытые — без задач
  // прошлая выполненная задача — для истории и показателя «задачи вовремя»
  if (tChance(0.5)) {
    const due = localNoon(at - tBetween(1, 4) * DAY);
    const done = due + (tChance(0.75) ? -tBetween(1, 20) : tBetween(2, 48)) * HOUR;
    if (done < now) {
      insTask.run(
        say('Связаться с клиентом', 'Contact the client', 'Kontaktirati klijenta'),
        'Связаться',
        new Date(due).toISOString(),
        new Date(done).toISOString(),
        say('Связались', 'Contacted', 'Kontaktirani'),
        dealId,
        owner.id,
        sql(Math.min(at, done) - DAY),
        owner.id,
      );
      counts.tasks++;
    }
  }
  if (!tChance(0.72)) return; // остальные открытые сделки — «без задач» для «Контроля менеджера»
  const [type, title] = nextTask[key];
  const r = trnd(),
    od = overdueRate[managers.indexOf(owner)] ?? 0.25;
  const due =
    r < od
      ? localNoon(now - Math.ceil(tBetween(0.5, 9)) * DAY)
      : r < od + 0.25
        ? localNoon(now)
        : localNoon(now + Math.ceil(tBetween(0.5, 7)) * DAY);
  insTask.run(
    title,
    type,
    new Date(due).toISOString(),
    null,
    '',
    dealId,
    owner.id,
    sql(Math.min(at, now - HOUR)),
    owner.id,
  );
  counts.tasks++;
}

// путь сделки: список шагов [ключ этапа, момент], плюс переписка; потом всё пишется в базу
function writeDeal(p, owner, created, steps, comms, { amount = 0, source = '', lossReason = '', name }) {
  const companyIdx = Math.floor(rnd() * companies.length),
    contactId = contact(companyIdx);
  const final = steps.at(-1),
    last = Math.max(final[1], ...comms.map(c => c[2]), created);
  const dealId = insDeal.run(
    name || (coffee ? coffeeDeal(companies[companyIdx], p === outbound) : companies[companyIdx]),
    p.ids[final[0]].id,
    companyIds[companyIdx],
    contactId,
    owner.id,
    amount,
    source,
    sql(created),
    sql(Math.min(last, now)),
    lossReason,
  ).lastInsertRowid;
  let prev = null;
  for (const [key, at] of steps) {
    const st = p.ids[key];
    insHist.run(
      dealId,
      prev ? p.pid : null,
      prev?.id ?? null,
      prev?.title ?? null,
      p.pid,
      st.id,
      st.title,
      prev ? owner.id : null,
      sql(at),
    );
    prev = st;
  }
  for (const [direction, kind, at, body] of comms)
    insComm.run(dealId, direction === 'outgoing' ? owner.id : null, kind, direction, '', body, sql(at), sql(at));
  counts.deals++;
  counts.comms += comms.length;
  return dealId;
}

// ── входящие заявки: 60–110 в месяц, треть ночью и в выходные ──
for (let t = start; t < now - 2 * HOUR;) {
  t += ((between(0.3, 1.0) * DAY) / 3.2) * (coffee ? 4 : 1);
  if (t >= now - 2 * HOUR) break;
  const created = working(t) || chance(0.35) ? t : t; // время прихода — как есть, ночью тоже приходят
  const owner = pickOwner(created);
  const steps = [['new', created]],
    comms = [];
  // реакция: в рабочее время — минуты, в нерабочее — кто-то отвечает сразу, остальные утром
  const off = !working(created);
  const reactMin = owner.react * between(0.3, 2.2);
  let touch = off
    ? chance(owner.offHours)
      ? created + between(10, 90) * MIN
      : nextWorking(created) + reactMin * MIN
    : created + reactMin * MIN;
  if (chance(0.06)) touch = null; // так и не взяли в работу
  if (touch && touch < now) {
    steps.push(['work', touch]);
    comms.push([
      'outgoing',
      'call',
      touch,
      say('Перезвонили по заявке', 'Called back about the request', 'Pozvali povodom upita'),
    ]);
    let t2 = touch;
    // лид отвечает, менеджер отвечает на вопросы
    const replies = chance(0.7) ? 1 + Math.floor(rnd() * 3) : 0;
    for (let i = 0; i < replies; i++) {
      t2 += between(2, 40) * HOUR;
      if (t2 > now) break;
      comms.push([
        'incoming',
        'message',
        t2,
        say('Вопрос клиента по условиям', 'Client asked about the terms', 'Klijent pitao za uslove'),
      ]);
      const answer = (working(t2) ? t2 : nextWorking(t2)) + owner.reply * between(0.3, 2) * MIN;
      if (answer < now)
        comms.push([
          'outgoing',
          'message',
          answer,
          say('Ответили на вопрос', 'Answered the question', 'Odgovorili na pitanje'),
        ]);
      t2 = answer;
    }
    if (!replies && chance(owner.pings)) {
      t2 += between(1, 3) * DAY;
      if (t2 < now) comms.push(['outgoing', 'message', t2, say('Напомнили о себе', 'Followed up', 'Javili se ponovo')]);
    }
    const go = (key, p, days) => {
      if (steps.at(-1)[0] === 'lost' || steps.at(-1)[0] === 'won') return false;
      const at = steps.at(-1)[1] + between(...days) * DAY;
      if (at >= now || !chance(p)) return false;
      steps.push([key, at]);
      return true;
    };
    const ok =
      replies > 0 && go('need', 0.75, [0.2, 3]) && go('offer', 0.6, [1, 5]) && go('meet', 0.55 * owner.win, [2, 8]);
    if (ok && chance(0.55 * owner.win)) go('won', 1, [3, 25]);
    const age = (now - steps.at(-1)[1]) / DAY;
    if (!['won'].includes(steps.at(-1)[0]) && age > 10 && chance(coffee ? 0.6 : 0.88)) {
      const at = Math.min(now - HOUR, steps.at(-1)[1] + between(5, 20) * DAY);
      steps.push(['lost', at]);
    }
  }
  const won = steps.at(-1)[0] === 'won';
  const inboundDealId = writeDeal(inbound, owner, created, steps, comms, {
    amount: coffee
      ? Math.round(between(60, 300)) * PRICE
      : won
        ? Math.round(between(60, 420)) * 1000
        : chance(0.5)
          ? Math.round(between(50, 400)) * 1000
          : 0,
    source: pick(
      say(
        ['Сайт', 'Сайт', 'Telegram', 'Рекомендация', 'Яндекс Директ'],
        ['Website', 'Website', 'LinkedIn', 'Referral', 'Google Ads'],
        ['Sajt', 'Sajt', 'Instagram', 'Preporuka', 'Google Ads'],
      ),
    ),
    lossReason:
      steps.at(-1)[0] === 'lost'
        ? pick(
            coffee
              ? say(
                  ['Дорого', 'Купили свою машину', 'Нет ответа', 'Не понравился вкус'],
                  ['Too expensive', 'Bought their own machine', 'No reply', 'Did not like the taste'],
                  ['Skupo', 'Kupili svoj aparat', 'Nema odgovora', 'Nije im se svideo ukus'],
                )
              : ['Дорого', 'Выбрали конкурента', 'Нет ответа', 'Неактуально'],
          )
        : '',
  });
  inboundTasks(inboundDealId, owner, steps);
}

// ── исходящий аутрич: базы по 40–80 контактов раз в 2–3 недели ──
for (let t = start; t < now - DAY; t += between(14, 21) * DAY) {
  const owner = pickOwner(t),
    size = Math.floor(coffee ? between(5, 11) : between(40, 80));
  for (let i = 0; i < size; i++) {
    const created = t + between(0, 6) * HOUR;
    const steps = [['base', created]],
      comms = [];
    let at = nextWorking(created + between(0.2, 6) * DAY);
    if (at < now && chance(0.85)) {
      steps.push(['cold', at]);
      comms.push(['outgoing', 'message', at, say('Первое сообщение', 'First message', 'Prva poruka')]);
      const answered = chance(coffee ? 0.45 * owner.win : 0.22 * owner.win);
      if (!answered) {
        for (const ping of ['ping1', 'ping2']) {
          if (!chance(owner.pings)) break;
          at = nextWorking(at + between(2, 5) * DAY);
          if (at >= now) break;
          steps.push([ping, at]);
          comms.push(['outgoing', 'message', at, say('Пинг', 'Follow-up', 'Podsetnik')]);
          if (chance(0.12)) {
            const r = at + between(1, 30) * HOUR;
            if (r < now) {
              comms.push([
                'incoming',
                'message',
                r,
                say('Ответ на пинг', 'Reply to the follow-up', 'Odgovor na podsetnik'),
              ]);
              steps.push(['replied', r]);
            }
            break;
          }
        }
      } else {
        const r = at + between(2, 72) * HOUR;
        if (r < now) {
          comms.push(['incoming', 'message', r, say('Ответ лида', 'Lead replied', 'Odgovor klijenta')]);
          steps.push(['replied', r]);
        }
      }
      if (steps.at(-1)[0] === 'replied') {
        const r = steps.at(-1)[1],
          answer = (working(r) ? r : nextWorking(r)) + owner.reply * between(0.3, 2) * MIN;
        if (answer < now)
          comms.push([
            'outgoing',
            'message',
            answer,
            say('Ответили и предложили созвон', 'Replied and offered a call', 'Odgovorili i predložili poziv'),
          ]);
        const step = (key, p, days) => {
          const a = steps.at(-1)[1] + between(...days) * DAY;
          if (a < now && chance(p)) {
            steps.push([key, a]);
            return true;
          }
          return false;
        };
        if (step('meet', 0.6 * owner.win, [1, 7]) && step('offer', 0.7, [1, 5]) && chance(0.45 * owner.win))
          step('won', 1, [5, 30]);
      }
      const lastAt = steps.at(-1)[1];
      if (steps.at(-1)[0] !== 'won' && (now - lastAt) / DAY > 12 && chance(0.85))
        steps.push(['lost', Math.min(now - HOUR, lastAt + between(4, 14) * DAY)]);
    }
    const won = steps.at(-1)[0] === 'won';
    const dealId = writeDeal(outbound, owner, created, steps, comms, {
      amount: coffee ? Math.round(between(15, 60)) * PRICE : won ? Math.round(between(80, 600)) * 1000 : 0,
      source: coffee ? say('Постоянный клиент', 'Regular client', 'Stalni klijent') : 'База аутрича',
      lossReason:
        steps.at(-1)[0] === 'lost'
          ? pick(
              say(
                ['Нет ответа', 'Неактуально', 'Дорого'],
                ['No reply', 'Not needed now', 'Too expensive'],
                ['Nema odgovora', 'Nije aktuelno', 'Skupo'],
              ),
            )
          : '',
    });
    // задачи «пинг» у части сделок: закрытые и открытые
    const last = steps.at(-1);
    if (['cold', 'ping1', 'ping2'].includes(last[0]) && chance(0.5)) {
      const due = last[1] + between(2, 4) * DAY;
      const done = due < now && chance(0.6) ? due + between(0, 2) * HOUR : null;
      insTask.run(
        say('Пингануть', 'Follow up', 'Podsetiti'),
        'пинг',
        new Date(due).toISOString(),
        done ? new Date(done).toISOString() : null,
        '',
        dealId,
        owner.id,
        sql(last[1]),
        owner.id,
      );
      counts.tasks++;
    }
  }
}
insNote.run(
  db.prepare('SELECT id FROM deals ORDER BY id DESC LIMIT 1').get().id,
  director,
  say(
    'Демо-данные: все компании и люди вымышлены.',
    'Demo data: all companies and people are fictional.',
    'Demo podaci: sve firme i osobe su izmišljene.',
  ),
  sql(now),
);
db.close();
// вернуть триггеры истории этапов
const again = createDb(path);
again.close();
console.log(
  JSON.stringify({
    path,
    ...counts,
    director: 'director@demo.example',
    note: 'пароли случайные; вход в демо — через setup-сессию или сброс пароля',
  }),
);
