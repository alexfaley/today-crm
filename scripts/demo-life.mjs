#!/usr/bin/env node
// today CRM: «живая» лента для публичного демо. После seed-reports-demo.mjs дописывает в каждую
// сделку от 3 до 20 событий, как на боевых данных: «Сделка создана», смены этапов из истории, примечания менеджеров,
// выполненные задачи с результатом, правки бюджета и источника; у открытых сделок — просроченные, сегодняшние
// и предстоящие задачи. Только вымышленные данные. Запускается только для демо (public-demo.mjs), e2e-база не меняется.
//   node scripts/demo-life.mjs <демо-база.db> [--seed 7]
import { createDb } from '../server/db.js';
import { splitName } from '../server/person-name.js';

const args = process.argv.slice(2);
const path = args.find(a => !a.startsWith('--'));
if (!path) {
  console.error('Укажите демо-базу: node scripts/demo-life.mjs demo.db');
  process.exit(1);
}
const seedAt = args.indexOf('--seed');
let state = (seedAt >= 0 ? Number(args[seedAt + 1]) : 7) >>> 0;
const rnd = () => {
  state = (state * 1664525 + 1013904223) >>> 0;
  return state / 4294967296;
};
const pick = list => list[Math.floor(rnd() * list.length)];
const chance = p => rnd() < p;
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  MSK = 3 * HOUR;
const sql = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const parse = s => Date.parse(String(s).includes('T') ? s : String(s).replace(' ', 'T') + 'Z');
// рабочее время по Москве: 10:00–19:00, будни
const workTime = ms => {
  const d = new Date(ms + MSK);
  if (d.getUTCDay() === 0) ms += DAY;
  if (d.getUTCDay() === 6) ms += 2 * DAY;
  const day = new Date(ms + MSK);
  day.setUTCHours(10 + int(0, 8), int(0, 59), int(0, 59), 0);
  return day.getTime() - MSK;
};
const dayAt = (ms, hour, minute = 0) => {
  const d = new Date(ms + MSK);
  d.setUTCHours(hour, minute, 0, 0);
  return d.getTime() - MSK;
};

const notes = [
  'Набрал, секретарь соединила с коммерческим. Интерес есть, просил прислать примеры кейсов в их нише.',
  'ЛПР в отпуске до конца месяца, вернуться после 1-го числа.',
  'Отправил КП на почту, продублировал в телеграм. Обещали посмотреть до пятницы.',
  'Говорят, бюджет на этот квартал уже распределён. Вернуться в январе.',
  'Сравнивают нас ещё с двумя подрядчиками. Упираются в сроки запуска.',
  'Попросили скидку 10% за предоплату. Согласовать с директором.',
  'Созвонились втроём с их маркетологом. Задачу поняли, ждут расчёт.',
  'Не берёт трубку третий день, написал в мессенджер.',
  'Ответил помощник: решения принимает собственник, контакт дадут после согласования.',
  'Встреча прошла хорошо. Нужен договор на их форме, юристы пришлют шаблон.',
  'Счёт выставлен, оплата по договору в течение 5 рабочих дней.',
  'Клиент переслал КП финансовому директору, ответ в среду.',
  'Работают с агентством по старому договору до марта. Повторно касаемся в феврале.',
  'Уточнил объём: 3 филиала, в каждом свой администратор.',
  'Перенесли встречу на следующую неделю по их просьбе.',
  'Пришёл встречный запрос: нужна интеграция с их 1С. Узнать у техотдела сроки.',
  'Сказали, что дорого. Предложил урезанный пакет, думают.',
  'Попросили презентацию покороче, на 5–7 слайдов, для собственника.',
  'Номер с сайта не отвечает, нашёл коммерческого директора через знакомых, написал.',
  'Получили подписанный договор, передал в работу аккаунту.',
  'Уже работают с конкурентом, но недовольны отчётностью. Держим в тёплых.',
  'Секретарь не соединяет, просит всё письмом. Отправил короткое письмо с одним вопросом.',
  'На звонке был и финдиректор, спрашивал про постоплату. Узнать, можем ли.',
  'Прислали ТЗ на две страницы, посчитать до четверга.',
  'Попросили контакты клиентов, с кем уже работали. Отправил двоих, с их согласия.',
];
const tasks = {
  Связаться: [
    'Перезвонить по КП',
    'Уточнить, кто принимает решение',
    'Созвониться после отпуска ЛПР',
    'Узнать решение по бюджету',
    'Напомнить о встрече',
  ],
  пинг: ['Пингануть в мессенджере', 'Напомнить о себе', 'Пинг после КП'],
  Встреча: ['Встреча в офисе клиента', 'Онлайн-встреча с собственником', 'Показать CRM их команде'],
  КП: ['Подготовить КП', 'Обновить КП со скидкой', 'Отправить КП на 3 филиала'],
};
const results = [
  'Дозвонился, ждут КП',
  'Не взял трубку, написал в мессенджер',
  'Перенесли на следующую неделю',
  'Отправил, получение подтвердили',
  'Встреча прошла, нужен договор',
  'Сказали, что вернутся сами',
  'Согласовали созвон с собственником',
  'Попросили пересчитать на 2 филиала',
  '',
  '',
];
const sources = ['Сайт', 'Рекомендация', 'Холодный звонок', 'Выставка', 'Telegram'];
const money = n => `${new Intl.NumberFormat('ru-RU').format(n)} ₽`;

const db = createDb(path);
const now = Date.now();

// Воронка «ДЕМО: ВХОДЯЩИЕ ЗАЯВКИ»: в этих этапах — столько сделок, самые свежие; остальные
// удаляются вместе с задачами, примечаниями и историей (связи в базе — ON DELETE CASCADE)
const KEEP = { 'Новая заявка': 3, 'Взяли в работу': 6, 'Успешно реализовано': 16 };
const inbound = db.prepare("SELECT id FROM pipelines WHERE name='ДЕМО: ВХОДЯЩИЕ ЗАЯВКИ'").get();
if (inbound) {
  const stageId = db.prepare('SELECT id FROM stages WHERE pipeline_id=? AND name=?');
  const extra = db.prepare(
    'SELECT id FROM deals WHERE stage_id=? AND deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT -1 OFFSET ?',
  );
  const drop = db.prepare('DELETE FROM deals WHERE id=?');
  db.transaction(() => {
    for (const [name, keep] of Object.entries(KEEP)) {
      const stage = stageId.get(inbound.id, name);
      if (stage) for (const row of extra.all(stage.id, keep)) drop.run(row.id);
    }
  })();
}
// менеджеры демо — сотрудники на роли вида «сотрудник» (прежнего столбца users.role больше нет)
const users = db
  .prepare("SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE r.kind='staff' ORDER BY u.id")
  .all()
  .map(u => u.id);
const deals = db
  .prepare(
    'SELECT d.id,d.owner_id,d.created_at,d.price,d.source,d.loss_reason,s.kind FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.deleted_at IS NULL',
  )
  .all();
const history = db.prepare(
  'SELECT to_stage_name,from_stage_id,user_id,created_at FROM deal_stage_history WHERE deal_id=? ORDER BY created_at,id',
);
const count = db.prepare(
  'SELECT (SELECT COUNT(*) FROM notes WHERE deal_id=@id)+(SELECT COUNT(*) FROM tasks WHERE deal_id=@id)+(SELECT COUNT(*) FROM deal_communications WHERE deal_id=@id) n',
);
const dropOpen = db.prepare('DELETE FROM tasks WHERE deal_id=? AND completed_at IS NULL');
const setDeal = db.prepare('UPDATE deals SET price=?,source=? WHERE id=?');
const insEvent = db.prepare('INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,?,?)');
const insNote = db.prepare('INSERT INTO notes (deal_id,user_id,body,created_at) VALUES (?,?,?,?)');
const insTask = db.prepare(
  'INSERT INTO tasks (title,task_type,due_at,completed_at,completion_result,deal_id,owner_id,created_at,created_by,all_day,duration_minutes) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
);
const typeOf = () => pick(['Связаться', 'Связаться', 'Связаться', 'пинг', 'пинг', 'Встреча', 'КП']);

let added = 0,
  slots = [];
const shuffle = list => {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
};
db.transaction(() => {
  for (const deal of deals) {
    const owner = deal.owner_id || pick(users);
    const born = parse(deal.created_at);
    const steps = history.all(deal.id);
    const end = steps.length && deal.kind !== 'active' ? parse(steps[steps.length - 1].created_at) : now;
    const when = () => Math.min(end - MIN, workTime(born + rnd() * Math.max(HOUR, end - born)));
    insEvent.run(deal.id, owner, 'Сделка создана', sql(born));
    let total = 1;
    for (const step of steps) {
      if (step.from_stage_id == null) continue; // заведение сделки — уже «Сделка создана»
      const lost = deal.kind === 'lost' && step === steps[steps.length - 1] && deal.loss_reason;
      insEvent.run(
        deal.id,
        step.user_id || owner,
        `Этап изменён: ${step.to_stage_name}${lost ? ` · ${deal.loss_reason}` : ''}`,
        step.created_at,
      );
      total++;
    }
    total += count.get({ id: deal.id }).n;
    const target = int(3, 20),
      edits = [];
    for (; total < target; total++) {
      const r = rnd(),
        at = when();
      if (r < 0.45) insNote.run(deal.id, owner, pick(notes), sql(at));
      else if (r < 0.75) {
        const type = typeOf(),
          due = at + int(1, 3) * DAY;
        insTask.run(
          pick(tasks[type]),
          type,
          new Date(dayAt(due, 23, 59)).toISOString(), // «весь день» — 23:59, как ставит CRM
          sql(Math.min(due, end - MIN)),
          pick(results),
          deal.id,
          owner,
          sql(at),
          owner,
          1,
          0,
        );
      } else edits.push({ field: r < 0.9 ? 'amount' : 'source', at });
      added++;
    }
    // правки бюджета и источника — цепочкой по времени от исходного значения; итог остаётся в самой сделке
    let amount = Number(deal.price) || 0,
      source = deal.source || '';
    for (const edit of edits.sort((a, b) => a.at - b.at)) {
      if (edit.field === 'amount') {
        let next = amount && chance(0.4) ? Math.round((amount * int(70, 95)) / 100 / 1000) * 1000 : int(6, 60) * 10000;
        if (next === amount) next += 25000;
        insEvent.run(deal.id, owner, `Поле «Бюджет»: ${money(amount)} → ${money(next)}`, sql(edit.at));
        amount = next;
      } else {
        const next = pick(sources.filter(s => s !== source));
        insEvent.run(deal.id, owner, `Поле «Источник»: ${source || '—'} → ${next}`, sql(edit.at));
        source = next;
      }
    }
    if (edits.length) setDeal.run(amount, source, deal.id);
    // открытые сделки: 30% без открытых задач, 20% — задача на сегодня, 50% — просроченная.
    // Открытые задачи сида у них убираем, чтобы раскладка была ровно такой
    if (deal.kind === 'active') {
      dropOpen.run(deal.id);
      // ровно 3 из 10 — без задач, 2 из 10 — на сегодня, 5 из 10 — просроченная (порядок внутри десятка случайный)
      if (!slots.length) slots = shuffle(['none', 'none', 'none', 'today', 'today', ...Array(5).fill('overdue')]);
      const slot = slots.pop();
      if (slot !== 'none') {
        const type = typeOf(),
          today = slot === 'today';
        const nowHour = new Date(now + MSK).getUTCHours();
        // сегодня: «весь день» или на час позже текущего (до 18:00), чтобы днём не становилась просроченной
        const timed = today ? nowHour < 17 && chance(0.4) : chance(0.4);
        const dueAt = today
          ? timed
            ? dayAt(now, int(nowHour + 1, 18))
            : dayAt(now, 23, 59)
          : timed
            ? dayAt(now - int(1, 12) * DAY, int(10, 18))
            : dayAt(now - int(1, 12) * DAY, 23, 59);
        insTask.run(
          pick(tasks[type]),
          type,
          new Date(dueAt).toISOString(),
          null,
          '',
          deal.id,
          owner,
          sql(Math.min(now - HOUR, workTime(Math.max(born, dueAt - int(1, 10) * DAY)))),
          owner,
          timed ? 0 : 1,
          timed ? 30 : 0,
        );
        added++;
      }
    }
  }
})();
// чек-листы: у открытых задач «КП», «Встреча» и «Связаться» — пункты, часть
// отмечена исполнителем задачи; первая такая задача каждого типа и ещё одна «Связаться» — 4 задачи на демо
let checked = 0;
(() => {
  const lists = {
    КП: {
      items: [
        'Собрать расчёт по тарифам',
        'Согласовать скидку с руководителем',
        'Приложить кейсы',
        'Отправить письмо клиенту',
      ],
      done: 2,
    },
    Встреча: {
      items: ['Подготовить сценарий показа', 'Проверить доступ к демо-стенду', 'Пригласить технического специалиста'],
      done: 1,
    },
    Связаться: {
      items: [
        'Уточнить бюджет',
        'Выяснить, кто принимает решение',
        'Назвать сроки запуска',
        'Договориться о следующем звонке',
      ],
      done: 3,
    },
  };
  const open = db.prepare(
    `SELECT t.id,t.owner_id,t.created_at FROM tasks t JOIN deals d ON d.id=t.deal_id JOIN stages s ON s.id=d.stage_id
     WHERE t.task_type=? AND t.completed_at IS NULL AND t.deleted_at IS NULL AND d.deleted_at IS NULL AND s.kind='active'
     ORDER BY t.id LIMIT ?`,
  );
  const insItem = db.prepare(
    'INSERT INTO task_checklist_items (task_id,text,sort_order,done_at,done_by,created_by,created_at) VALUES (?,?,?,?,?,?,?)',
  );
  db.transaction(() => {
    for (const [type, list] of Object.entries(lists))
      for (const task of open.all(type, type === 'Связаться' ? 2 : 1)) {
        const made = Math.max(parse(task.created_at), now - 3 * DAY);
        list.items.forEach((text, index) => {
          const done = index < list.done;
          const doneAt = done ? new Date(Math.min(now - MIN, made + (index + 1) * HOUR)).toISOString() : null;
          insItem.run(task.id, text, index + 1, doneAt, done ? task.owner_id : null, task.owner_id, sql(made));
          if (done) checked++;
        });
      }
  })();
})();
// время в CRM для «Отчёты → Журнал действий»: за последние 30 дней менеджер в системе вокруг своих действий
// (за несколько минут до и после), плюс иногда полчаса-час чтения без действий; ночью и в выходные — нет
let seen = 0;
(() => {
  const mark = db.prepare('INSERT OR IGNORE INTO user_presence (user_id,minute) VALUES (?,?)');
  const minute = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  const since = sql(now - 30 * DAY);
  const acts = db
    .prepare('SELECT user_id,created_at FROM activity WHERE user_id IS NOT NULL AND created_at>=? ORDER BY created_at')
    .all(since);
  const days = new Set();
  db.transaction(() => {
    for (const a of acts) {
      const t = parse(a.created_at);
      if (t > now) continue;
      for (let m = -int(3, 12); m <= int(1, 6); m++) seen += mark.run(a.user_id, minute(t + m * MIN)).changes;
      days.add(`${a.user_id}|${new Date(t + MSK).toISOString().slice(0, 10)}`);
    }
    for (const key of days) {
      if (!chance(0.6)) continue;
      const [user, day] = key.split('|');
      const start = Date.parse(day + 'T00:00:00Z') - MSK + int(10, 17) * HOUR + int(0, 59) * MIN;
      for (let m = 0, len = int(20, 70); m < len && start + m * MIN <= now; m++)
        if (chance(0.85)) seen += mark.run(Number(user), minute(start + m * MIN)).changes;
    }
  })();
})();
// имя и фамилия отдельно, как на боевой после scripts/split-contact-names.mjs
(() => {
  const put = db.prepare('UPDATE contacts SET first_name=?,last_name=? WHERE id=?');
  db.transaction(() => {
    for (const c of db.prepare("SELECT id,name FROM contacts WHERE last_name='' AND first_name=name").all()) {
      const s = splitName(c.name);
      if (s.sure && s.last) put.run(s.first, s.last, c.id);
    }
  })();
})();
console.log(
  `Демо оживлено: ${deals.length} сделок, добавлено ${added} событий и задач, ${seen} минут в CRM, ${checked} отмеченных пунктов чек-листов`,
);
