#!/usr/bin/env node
// today CRM: большая база для проверки на объёме и нагрузочного теста.
// Только вымышленные данные. Пишет в указанную базу (пустую или демо-базу из scripts/seed-reports-demo.mjs):
//   node scripts/seed-scale.mjs <база.db> --deals 200000 --pipelines 25 --users 50
//   [--contacts N] [--companies N] [--tasks N] [--notes N] [--messages N] [--long-threads K]
// --messages N — переписка и звонки из подключения (по умолчанию нет): K сделок (20) с перепиской по 5 000 строк,
// остальное — на каждую 3-ю сделку. Замер на 2 млн сообщений: --messages 2000000.
// Без явных чисел остальное считается от сделок в пропорции нашей базы после переезда из amo: контакты и компании
// ≈ 0,95 сделок, задачи ≈ 0,385 (открытых около 12%), примечания ≈ 0,45.
// --users U создаёт сотрудников load01@load.test … для скрипта нагрузки (пароль LOAD_PASSWORD, по умолчанию
// load-test-only): первые 2 — администраторы, следующие 3 — видят все сделки, остальные — «только свои».
// Сотрудники делятся на отделы по 10 («Отдел 1», «Отдел 2»…); каждый 3-й в десятке (load03, load13…) —
// «Руководитель отдела», каждый 4-й (load04, load14…) — роль «Воронки»: все сделки двух первых заведённых здесь воронок.
// С --users ещё гость guest01@load.test (готовая роль «Гость», те же две воронки): сделок и задач у него нет.
// Сделки, задачи и контакты раздаются этим сотрудникам. Генератор случайных чисел свой: база одинаковая при каждом
// запуске, замеры сравнимы.
import { randomBytes, scryptSync } from 'node:crypto';
import { createDb } from '../server/db.js';
import { TEMPLATES, roleForOld } from '../server/access/migrate.js';
import { createSearchIndex } from '../server/search-index.js';
import { backfillConvKeys } from '../server/comms/thread-key.js';

const args = process.argv.slice(2);
const path = args.find(a => !a.startsWith('--') && !/^\d+$/.test(a));
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? Number(args[i + 1]) : def;
};
if (!path) {
  console.error('Укажите базу: node scripts/seed-scale.mjs crm.db --deals 200000 --pipelines 25 --users 50');
  process.exit(1);
}
process.env.DATABASE_PATH = path;
const db = createDb(path);
const nDeals = opt('deals', 50000),
  nContacts = opt('contacts', Math.round(nDeals * 0.95)),
  nCompanies = opt('companies', Math.round(nDeals * 0.95)),
  nTasks = opt('tasks', Math.round(nDeals * 0.385)),
  nNotes = opt('notes', Math.round(nDeals * 0.45)),
  nPipelines = Math.max(1, opt('pipelines', 1)),
  nUsers = opt('users', 0),
  nMessages = opt('messages', 0),
  nLong = opt('long-threads', 20);
// длинная переписка (тысячи сообщений в одной сделке): карточка и окно чата не должны расти вместе с ней
const LONG_THREAD = 5000;
let state = 7;
const rnd = () => {
  state = (state * 1664525 + 1013904223) >>> 0;
  return state / 4294967296;
};
const pick = list => list[Math.floor(rnd() * list.length)];
const first = ['Анна', 'Борис', 'Вера', 'Глеб', 'Дарья', 'Егор', 'Жанна', 'Захар', 'Инна', 'Кирилл', 'Лидия', 'Марк'];
const firstMore = ['Нина', 'Олег', 'Полина', 'Роман', 'Семён', 'Таисия', 'Ульяна', 'Фёдор'];
const names = [...first, ...firstMore];
const last = ['Архипов', 'Белов', 'Волков', 'Гусев', 'Дьяков', 'Ершов', 'Жуков', 'Зимин', 'Исаев', 'Карпов'];
const lastMore = ['Лаптев', 'Миронов', 'Носов', 'Орлов', 'Панов', 'Рябов', 'Седов', 'Титов', 'Уваров', 'Фомин'];
const surnames = [...last, ...lastMore];
const kinds = ['ООО', 'АО', 'ИП', 'Студия', 'Завод', 'Агентство', 'Сеть', 'Бюро'];
const words = ['Север', 'Вектор', 'Прайм', 'Гранит', 'Луч', 'Опора', 'Стрела', 'Квант', 'Кедр', 'Маяк', 'Орбита'];
const sources = ['Сайт', 'Звонок', 'Рекомендация', 'Выставка', 'Telegram', ''];
const tagsList = ['', '', 'VIP', 'опт', 'повторная', 'тендер'];

const DAY = 86400000;
const now = Date.now();
const start = now - 3 * 365 * DAY; // сделки за последние три года
const sqlTime = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

const hashPassword = password => {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
};

db.transaction(() => {
  // сотрудники для нагрузки
  let owners = db.prepare('SELECT id FROM users').pluck().all();
  const assigned = []; // сотрудники роли «Воронки» и гость: им назначаются две первые воронки
  if (nUsers > 0) {
    const password = hashPassword(process.env.LOAD_PASSWORD || 'load-test-only');
    const user = db.prepare('INSERT INTO users (name,email,password_hash,group_id,role_id) VALUES (?,?,?,?,?)');
    owners = [];
    // отделы по 10 сотрудников: существующий отдел с тем же именем берётся как есть
    const groupOf = i => {
      const name = `Отдел ${Math.ceil(i / 10)}`;
      db.prepare('INSERT OR IGNORE INTO user_groups (name) VALUES (?)').run(name);
      return db.prepare('SELECT id FROM user_groups WHERE name=?').pluck().get(name);
    };
    const leadRole = db.prepare("SELECT id FROM roles WHERE builtin='lead'").pluck().get();
    // роль «Воронки»: права «Менеджера», все сделки, только назначенные воронки
    const manager = TEMPLATES.find(t => t.builtin === 'manager');
    db.prepare(
      "INSERT OR IGNORE INTO roles (name,kind,rights_json,deal_scope,pipeline_scope,updated_at) VALUES ('Воронки','staff',?,'all','assigned',?)",
    ).run(JSON.stringify(manager.rights), Date.now());
    const pipesRole = db.prepare("SELECT id FROM roles WHERE name='Воронки'").pluck().get();
    for (let i = 1; i <= nUsers; i++) {
      const access = i <= 5 ? 'all' : 'own';
      const n = String(i).padStart(2, '0');
      // остальным — роль по прежним правилам набора (администратор, «все» или «только свои»), тем же переносом
      const role =
        i % 10 === 3
          ? leadRole
          : i % 10 === 4
            ? pipesRole
            : roleForOld(db, {
                role: i <= 2 ? 'admin' : 'member',
                deal_access: access,
                task_access: access,
                contact_access: access,
                company_access: access,
              });
      owners.push(user.run(`Менеджер ${n}`, `load${n}@load.test`, password, groupOf(i), role).lastInsertRowid);
      if (role === pipesRole) assigned.push(owners.at(-1));
    }
    // гость: готовая гостевая роль, ответственным сделок не бывает (в owners не входит)
    const guestRole = db.prepare("SELECT id FROM roles WHERE builtin='guest'").pluck().get();
    const guestId = db
      .prepare('INSERT INTO users (name,email,password_hash,role_id) VALUES (?,?,?,?)')
      .run('Гость 01', 'guest01@load.test', password, guestRole).lastInsertRowid;
    assigned.push(guestId);
  }
  const owner = () => (owners.length ? pick(owners) : null);

  const company = db.prepare('INSERT INTO companies (name,owner_id,phone,created_at) VALUES (?,?,?,?)');
  const firstCompany = Number(db.prepare('SELECT COALESCE(MAX(id),0) n FROM companies').get().n) + 1;
  for (let i = 0; i < nCompanies; i++)
    company.run(
      `${pick(kinds)} «${pick(words)}-${i + 1}»`,
      owner(),
      `+7 495 ${String(1000000 + i).slice(-7)}`,
      sqlTime(start + Math.floor(rnd() * (now - start))),
    );
  const contact = db.prepare(
    'INSERT INTO contacts (name,company_id,owner_id,phone,email,created_at) VALUES (?,?,?,?,?,?)',
  );
  const firstContact = Number(db.prepare('SELECT COALESCE(MAX(id),0) n FROM contacts').get().n) + 1;
  for (let i = 0; i < nContacts; i++)
    contact.run(
      `${pick(surnames)} ${pick(names)} ${i + 1}`,
      nCompanies ? firstCompany + (i % nCompanies) : null,
      owner(),
      `+7 (9${String(i).padStart(2, '0').slice(-2)}) ${String(1000000 + i).slice(-7)}`,
      `person${i + 1}@example.test`,
      sqlTime(start + Math.floor(rnd() * (now - start))),
    );

  // воронки: три рабочих этапа, успех и отказ
  const order = Number(db.prepare('SELECT COALESCE(MAX(sort_order),0) n FROM pipelines').get().n) + 1;
  const pipeline = db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,?)');
  const stage = db.prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)');
  const funnels = [];
  for (let p = 0; p < nPipelines; p++) {
    const name = nPipelines === 1 ? 'Демо: большая база' : `Демо: большая база ${p + 1}`;
    const pid = Number(pipeline.run(name, order + p).lastInsertRowid);
    const ids = [
      ['Новые', '#bcd3f6', 'active'],
      ['В работе', '#c9e7d0', 'active'],
      ['КП отправлено', '#f6e3b4', 'active'],
      ['Успешно', '#a8d5b0', 'won'],
      ['Закрыто', '#e4c1c1', 'lost'],
    ].map(([stageName, color, kind], i) => ({
      id: Number(stage.run(pid, stageName, color, i + 1, kind).lastInsertRowid),
      name: stageName,
    }));
    funnels.push({ pid, stages: ids });
  }
  const assign = db.prepare('INSERT OR IGNORE INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)');
  for (const id of assigned) for (const { pid } of funnels.slice(0, 2)) assign.run(id, pid);
  const reasons = db.prepare('SELECT name FROM loss_reasons').pluck().all();
  const lossReasons = reasons.length ? reasons : ['Дорого', 'Пропал', 'Выбрали другого'];

  const deal = db.prepare(
    `INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,price,source,tags,loss_reason,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const link = db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)');
  const history = db.prepare(
    `INSERT INTO deal_stage_history (deal_id,from_pipeline_id,from_stage_id,from_stage_name,to_pipeline_id,to_stage_id,
     to_stage_name,user_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  const dealIds = [];
  for (let i = 0; i < nDeals; i++) {
    const { pid, stages } = funnels[i % nPipelines];
    // больше всего — закрытых, как в настоящей воронке за годы
    const at = i % 10 < 3 ? i % 3 : 3 + (i % 2);
    const c = nContacts ? firstContact + Math.floor(rnd() * nContacts) : null;
    const created = start + Math.floor(rnd() * (now - start - 2 * DAY));
    const who = owner();
    // путь по этапам: рабочие этапы по порядку, отказ — с любого рабочего
    const path = at < 3 ? stages.slice(0, at + 1) : [...stages.slice(0, at === 3 ? 3 : 1 + (i % 3)), stages[at]];
    const step = Math.max(1, Math.floor((now - created) / (path.length + 1)));
    const updated = created + step * (path.length - 1);
    const id = Number(
      deal.run(
        `Сделка ${i + 1}`,
        stages[at].id,
        c && nCompanies ? firstCompany + ((c - firstContact) % nCompanies) : null,
        c,
        who,
        1000 * (1 + (i % 50)),
        pick(sources),
        pick(tagsList),
        at === 4 ? pick(lossReasons) : '',
        sqlTime(created),
        sqlTime(updated),
      ).lastInsertRowid,
    );
    dealIds.push(id);
    path.forEach((s, k) =>
      history.run(
        id,
        k ? pid : null,
        k ? path[k - 1].id : null,
        k ? path[k - 1].name : null,
        pid,
        s.id,
        s.name,
        who,
        sqlTime(created + step * k),
      ),
    );
    if (c) link.run(id, c);
    if (c && i % 7 === 0) link.run(id, firstContact + Math.floor(rnd() * nContacts));
  }

  // задачи: около 88% выполнены; открытые — просроченные, на сегодня, будущие; немного без срока
  const task = db.prepare(
    'INSERT INTO tasks (title,task_type,due_at,deal_id,owner_id,created_by,important,completed_at) VALUES (?,?,?,?,?,?,?,?)',
  );
  const types = ['Связаться', 'Встреча', 'КП', 'пинг'];
  const today = new Date(now);
  today.setUTCHours(9, 0, 0, 0);
  for (let i = 0; i < nTasks; i++) {
    const r = rnd();
    const done = r < 0.88;
    let due;
    if (i % 33 === 0) due = null;
    else if (done) due = now - Math.floor(rnd() * 700) * DAY;
    else if (r < 0.92) due = now - (1 + Math.floor(rnd() * 60)) * DAY;
    else if (r < 0.945) due = today.getTime() + Math.floor(rnd() * 8) * 3600000;
    else due = now + (2 + Math.floor(rnd() * 90)) * DAY;
    const who = owner();
    task.run(
      `${pick(['Позвонить', 'Отправить КП', 'Пингануть', 'Встреча'])} ${i + 1}`,
      pick(types),
      due == null ? null : new Date(due).toISOString(),
      dealIds.length ? pick(dealIds) : null,
      who,
      who,
      rnd() < 0.05 ? 1 : 0,
      done ? sqlTime(due ?? now - Math.floor(rnd() * 700) * DAY) : null,
    );
  }

  const note = db.prepare('INSERT INTO notes (deal_id,user_id,body,created_at) VALUES (?,?,?,?)');
  for (let i = 0; i < nNotes && dealIds.length; i++)
    note.run(
      pick(dealIds),
      owner(),
      `${pick(['Созвонились', 'Отправили КП', 'Ждём ответа', 'Перенесли встречу'])}: ${pick(words)} ${i + 1}`,
      sqlTime(start + Math.floor(rnd() * (now - start))),
    );

  if (nMessages > 0 && dealIds.length) seedCommunications(dealIds, owner);
  // ключ разговора окна чата (conv_key) — тем же переносом, что заполняет старые строки при запуске сервера
  if (nMessages > 0) backfillConvKeys(db);
})();

// переписка и звонки из подключения: nMessages строк. nLong сделок —
// длинные переписки по LONG_THREAD строк, остальное — на каждую 3-ю сделку поровну. Внутри сделки — разговоры: подряд
// идущие входящие клиента (1–4) и ответы менеджера (1–3), каждый 20-й — звонок; время растёт с номером строки в пределах
// последнего года, последние входящие части сделок — новые (seen_at пусто). Генерируется после всего остального,
// чтобы прежние записи базы не менялись от числа сообщений
function seedCommunications(dealIds, owner) {
  const link = Number(
    db
      .prepare("INSERT INTO integration_links (name,kind,channels_json) VALUES ('Демо: мессенджеры','messaging',?)")
      .run(JSON.stringify(['whatsapp', 'telegram'])).lastInsertRowid,
  );
  const insert = db.prepare(`INSERT INTO deal_communications
    (deal_id,user_id,kind,direction,body,created_at,source,integration_id,external_id,channel,peer,status,duration_sec,
     seen_at) VALUES (?,?,?,?,?,?,'integration',?,?,?,?,?,?,?)`);
  const phrases = ['Добрый день', 'Когда будет счёт?', 'Пришлите КП', 'Спасибо, получили', 'Договорились', 'Перезвоню'];
  const answers = ['Отправили', 'Сегодня пришлём', 'Да, всё в силе', 'Уточню и вернусь', 'Счёт во вложении'];
  const longCount = Math.min(nLong, dealIds.length, Math.floor(nMessages / LONG_THREAD));
  const plan = [];
  for (let i = 0; i < longCount; i++) plan.push([dealIds[(i * 7919) % dealIds.length], LONG_THREAD]);
  const rest = nMessages - longCount * LONG_THREAD;
  const others = dealIds.filter((_, i) => i % 3 === 1).slice(0, Math.max(1, rest));
  for (let i = 0; i < others.length && rest > 0; i++)
    plan.push([others[i], Math.floor(rest / others.length) + (i < rest % others.length ? 1 : 0)]);
  let serial = 0;
  for (const [dealId, count] of plan) {
    if (!count) continue;
    const who = owner();
    const channel = rnd() < 0.6 ? 'whatsapp' : 'telegram';
    const peer = channel === 'whatsapp' ? `+7 (9${serial % 100}) ${1000000 + (serial % 9000000)}` : `@client${serial}`;
    // переписка — за последний год (2 млн сообщений — около 5 500 в день на 50 менеджеров); шаг — равный, с разбросом
    const span = 365 * DAY;
    let at = now - span;
    const step = span / (count + 1);
    let incoming = true,
      left = 1 + Math.floor(rnd() * 4);
    for (let k = 0; k < count; k++) {
      serial++;
      at += step * (0.5 + rnd());
      const time = sqlTime(Math.min(at, now - 60000));
      const call = serial % 20 === 0;
      const fresh = incoming && k >= count - 2 && dealId % 5 === 0;
      insert.run(
        dealId,
        incoming ? null : who,
        call ? 'call' : 'message',
        incoming ? 'incoming' : 'outgoing',
        call ? '' : incoming ? `${pick(phrases)} ${serial}` : `${pick(answers)} ${serial}`,
        time,
        link,
        `seed-${serial}`,
        call ? null : channel,
        peer,
        call ? pick(['answered', 'answered', 'missed']) : incoming ? null : pick(['sent', 'delivered', 'read']),
        call ? Math.floor(rnd() * 600) : null,
        fresh ? null : time,
      );
      if (--left === 0) {
        incoming = !incoming;
        left = incoming ? 1 + Math.floor(rnd() * 4) : 1 + Math.floor(rnd() * 3);
      }
    }
  }
}
// поисковый индекс: триггеры отметили новые записи, пересчёт — тем же кодом, что у сервера при запуске
createSearchIndex(db);
const count = t => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
console.log(
  `Готово: контактов ${count('contacts')}, компаний ${count('companies')}, сделок ${count('deals')}, задач ${count('tasks')}, примечаний ${count('notes')}, переписки ${count('deal_communications')}, сотрудников ${count('users')}`,
);
