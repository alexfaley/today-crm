#!/usr/bin/env node
// today CRM: звонки и переписка в публичном демо. Подключения «ДемоТел»
// (телефония) и «ДемоЧат» (WhatsApp и Telegram) заводятся прямо в базе: вебхук подписан на «Позвонить» и «Написать»
// (кнопки видны), адрес — пример, посылать на него некому: действия в демо отвечают «В демо звонки и отправка
// выключены». В сделках гостя — вымышленные звонки (входящие, исходящие, пропущенный с важной задачей «Перезвонить»,
// с итогом) и переписка с ответом на сообщение, фото и сообщением без доставки; во «Входящих» — три заявки: из звонка
// и из двух сообщений. Записи звонков — demo:<файл> из deploy/demo/recordings/ (scripts/make-demo-media.mjs), фото —
// deploy/demo/files/. Номера — вымышленные (495 010-хх-хх), ники — вымышленные. Только вымышленные данные.
// Каждой строке переписки пишется conv_key (server/comms/thread-key.js), иначе окно чата её не найдёт.
// Запускает public-demo.mjs после выбора сделок гостя; отдельно: node scripts/demo-comms.mjs <демо-база.db>
// Почта: seedDemoMail — ящик sales@demo-firma.ru (подключение «Почта») и вымышленные цепочки писем
// в тех же сделках: КП и ответ клиента с файлом, письмо с копией, письмо без доставки. Адреса — @kedr-demo.ru
// и подобные вымышленные; у контакта без почты она дописывается. Письма пишутся через saveMail (как от мостика).
import { randomBytes } from 'node:crypto';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CALLBACK_TITLE } from '../server/comms/api.js';
import { threadKey, useThreadSecret } from '../server/comms/thread-key.js';
import { mailInput, saveMail } from '../server/comms/mail.js';

const MIN = 60000;
const sql = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const sizeOf = name => statSync(new URL(`../deploy/demo/files/${name}`, import.meta.url)).size;

// звонок: [когда назад (мин), направление, статус, секунд, запись, итог]
const CALLS = {
  inAnswered: [
    [3100, 'incoming', 'answered', 252, 'demo-call-1.wav', 'Договорились о встрече в четверг, КП пришлю до обеда.'],
  ],
  outAnswered: [
    [2300, 'outgoing', 'answered', 168, 'demo-call-2.wav', 'Просили перезвонить после 15:00, ждут расчёт.'],
  ],
  missed: [[190, 'incoming', 'missed', 0, null, '']],
  long: [[4300, 'outgoing', 'answered', 425, 'demo-call-3.wav', '']],
  busy: [
    [2900, 'outgoing', 'busy', 0, null, ''],
    [2860, 'outgoing', 'answered', 91, 'demo-call-4.wav', 'Подтвердили адрес для договора.'],
  ],
  short: [[1500, 'incoming', 'answered', 91, 'demo-call-4.wav', '']],
  sum: [[5200, 'outgoing', 'answered', 320, 'demo-call-5.wav', 'Обсудили три филиала, посчитаю на каждый отдельно.']],
};

// переписка: [когда назад от конца (мин), направление, текст, дополнения]; ref — номер сообщения, на которое отвечают;
// seen: false — входящее ждёт ответа; status — у исходящего
const THREADS = {
  schedule: {
    channel: 'whatsapp',
    end: 40,
    items: [
      [95, 'in', 'Здравствуйте! Видели ваше предложение, можно уточнить по срокам запуска?'],
      [90, 'out', 'Добрый день! Запуск занимает две недели с момента подписания договора.', { status: 'read' }],
      [70, 'in', 'Хорошо. А счёт на оплату можете прислать?'],
      [60, 'out', 'Да, отправил на почту. Проверьте, пожалуйста, и дайте знать.', { status: 'read' }],
      [0, 'in', 'Получили, спасибо. Оплатим завтра.', { seen: false }],
    ],
  },
  photo: {
    channel: 'telegram',
    end: 130,
    items: [
      [60, 'out', 'Добрый день! Отправляю расчёт на три филиала.', { status: 'delivered' }],
      [45, 'in', 'Вот наш текущий прайс для сравнения.', { file: ['demo-photo-1.png', 'Прайс.png'] }],
      [35, 'out', 'Спасибо, посмотрю и вернусь с ответом сегодня.', { status: 'read', ref: 1 }],
      [0, 'in', 'Ждём. И уточните, есть ли скидка при оплате за год?', { seen: false, ref: 2 }],
    ],
  },
  failed: {
    channel: 'whatsapp',
    end: 300,
    items: [
      [40, 'in', 'Добрый день, нужна консультация по тарифам.'],
      [30, 'out', 'Здравствуйте! Подготовлю варианты и пришлю в течение часа.', { status: 'read' }],
      [
        0,
        'out',
        'Отправляю презентацию и расчёт, посмотрите, пожалуйста.',
        {
          status: 'failed',
          error: 'Сервис не принял сообщение. Повторите отправку.',
        },
      ],
    ],
  },
  short: {
    channel: 'telegram',
    end: 75,
    items: [
      [20, 'in', 'Подскажите, когда можно созвониться по договору?'],
      [10, 'out', 'Завтра в 11:00 удобно?', { status: 'read' }],
      [0, 'in', 'Да, подходит. Жду звонка.', { seen: false }],
    ],
  },
  firstOut: {
    channel: 'whatsapp',
    end: 520,
    items: [[0, 'out', 'Здравствуйте! Напоминаю про встречу в четверг в 15:00. Всё в силе?', { status: 'delivered' }]],
  },
  shop: {
    channel: 'telegram',
    end: 1800,
    items: [
      [
        50,
        'out',
        'Добрый день! Прикладываю фото витрины, как договаривались.',
        { status: 'read', file: ['demo-photo-2.png', 'Витрина.png'] },
      ],
      [0, 'in', 'Отлично, то что нужно. Согласуем с директором и ответим.'],
    ],
  },
};

// по сделкам гостя: [звонки, переписка]
const PLAN = [
  ['inAnswered', 'schedule'],
  ['outAnswered', 'photo'],
  ['missed', 'short'],
  ['busy', 'failed'],
  ['long', 'firstOut'],
  ['short', 'shop'],
  ['sum', null],
  [null, 'schedule'],
  ['inAnswered', 'short'],
  ['outAnswered', null],
  ['missed', 'photo'],
  [null, 'shop'],
];

const handleOf = (name, index) =>
  `@demo_${['ivan', 'olga', 'maxim', 'elena', 'artem', 'nina', 'pavel', 'vera'][index % 8]}_${index + 1}`;

export function seedDemoComms(db) {
  const managers = db
    .prepare("SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE r.kind='staff' ORDER BY u.id")
    .pluck()
    .all();
  const pipeline = db.prepare("SELECT id FROM pipelines WHERE name='ДЕМО: ВХОДЯЩИЕ ЗАЯВКИ'").pluck().get();
  const deals = db
    .prepare(
      `SELECT d.id,d.owner_id,d.contact_id,c.name contact_name,c.phone contact_phone
       FROM deals d JOIN stages s ON s.id=d.stage_id JOIN contacts c ON c.id=d.contact_id
       WHERE d.deleted_at IS NULL AND s.kind='active' AND c.phone<>'' ORDER BY d.updated_at DESC,d.id DESC LIMIT ?`,
    )
    .all(PLAN.length);
  const now = Date.now();

  const endpoint = db.prepare('INSERT INTO webhook_endpoints (name,url,secret,events_json,active) VALUES (?,?,?,?,1)');
  const makeLink = db.prepare(
    'INSERT INTO integration_links (name,kind,channels_json,pipeline_id,missed_task,webhook_endpoint_id,active) VALUES (?,?,?,?,1,?,1)',
  );
  const add = (name, kind, event, channels) =>
    Number(
      makeLink.run(
        name,
        kind,
        JSON.stringify(channels),
        pipeline ?? null,
        endpoint.run(
          name,
          'https://bridge.example.com/' + kind,
          randomBytes(24).toString('hex'),
          JSON.stringify([event]),
        ).lastInsertRowid,
      ).lastInsertRowid,
    );
  const phoneLink = add('ДемоТел', 'telephony', 'call.requested', []);
  const chatLink = add('ДемоЧат', 'messaging', 'message.send', [
    { code: 'whatsapp', title: 'WhatsApp' },
    { code: 'telegram', title: 'Telegram' },
  ]);
  const links = { phone: phoneLink, chat: chatLink };

  const insert = db.prepare(`INSERT INTO deal_communications
    (deal_id,inbox_lead_id,user_id,kind,direction,subject,body,created_at,source,integration_id,external_id,channel,peer,
     conv_key,contact_id,status,duration_sec,recording_url,reply_to_id,external_files_json,seen_at,error_text)
    VALUES (@deal_id,@inbox_lead_id,@user_id,@kind,@direction,'',@body,@created_at,'integration',@integration_id,
     @external_id,@channel,@peer,@conv_key,@contact_id,@status,@duration_sec,@recording_url,@reply_to_id,
     @external_files_json,@seen_at,@error_text)`);
  let counter = 0;
  const put = row =>
    Number(
      insert.run({
        deal_id: null,
        inbox_lead_id: null,
        user_id: null,
        channel: null,
        conv_key: null,
        contact_id: null,
        status: null,
        duration_sec: null,
        recording_url: null,
        reply_to_id: null,
        external_files_json: '[]',
        seen_at: null,
        error_text: null,
        body: '',
        ...row,
        external_id: `demo-${++counter}`,
      }).lastInsertRowid,
    );
  const channelPeer = db.prepare(
    'INSERT OR IGNORE INTO channel_peers (integration_id,channel,peer,contact_id) VALUES (?,?,?,?)',
  );
  const task = db.prepare(
    'INSERT INTO tasks (title,task_type,due_at,duration_minutes,all_day,deal_id,owner_id,created_by,important) VALUES (?,?,?,?,?,?,?,?,1)',
  );
  const event = db.prepare('INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,?,?)');

  // звонок или сообщение в сделку (deal) или заявку (lead)
  const call = ({ deal, lead, owner, contact, peer }, [ago, direction, status, seconds, recording, summary]) =>
    put({
      deal_id: deal ?? null,
      inbox_lead_id: lead ?? null,
      user_id: direction === 'outgoing' || status === 'answered' ? owner : null,
      kind: 'call',
      direction,
      body: summary,
      created_at: sql(now - ago * MIN),
      integration_id: phoneLink,
      peer,
      contact_id: contact ?? null,
      status,
      duration_sec: seconds,
      recording_url: recording ? `demo:${recording}` : null,
      seen_at: status === 'missed' ? null : sql(now - ago * MIN + MIN),
    });
  const talk = ({ deal, lead, owner, contact, peer, channel }, spec) => {
    const ids = [];
    for (const [index, [back, dir, text, extra = {}]] of spec.items.entries()) {
      const at = now - (spec.end + back) * MIN;
      const incoming = dir === 'in';
      const file = extra.file
        ? [{ url: `demo:${extra.file[0]}`, name: extra.file[1], mime: 'image/png', size: sizeOf(extra.file[0]) }]
        : [];
      ids[index + 1] = put({
        deal_id: deal ?? null,
        inbox_lead_id: lead ?? null,
        user_id: incoming ? null : owner,
        kind: 'message',
        direction: incoming ? 'incoming' : 'outgoing',
        body: text,
        created_at: sql(at),
        integration_id: chatLink,
        channel,
        peer,
        conv_key: threadKey(chatLink, channel, peer),
        contact_id: contact ?? null,
        status: incoming ? null : extra.status || 'read',
        reply_to_id: extra.ref ? ids[extra.ref] : null,
        external_files_json: JSON.stringify(file),
        seen_at: incoming && extra.seen === false ? null : sql(at + MIN),
        error_text: extra.error || null,
      });
    }
  };

  db.transaction(() => {
    deals.forEach((deal, index) => {
      const [callKey, threadKey_] = PLAN[index];
      const owner = deal.owner_id || managers[index % managers.length];
      const ctx = { deal: deal.id, owner, contact: deal.contact_id };
      if (callKey) {
        for (const spec of CALLS[callKey]) {
          call({ ...ctx, peer: deal.contact_phone }, spec);
          if (spec[2] === 'missed') {
            task.run(
              CALLBACK_TITLE,
              'Связаться',
              new Date(now - spec[0] * MIN).toISOString(),
              0,
              0,
              deal.id,
              owner,
              null,
            );
            const name = db.prepare('SELECT name FROM users WHERE id=?').pluck().get(owner) || '';
            event.run(
              deal.id,
              null,
              `Поставлена важная задача «${CALLBACK_TITLE}» — ${name}`,
              sql(now - spec[0] * MIN),
            );
          }
        }
      }
      if (threadKey_) {
        const spec = THREADS[threadKey_];
        const telegram = spec.channel === 'telegram';
        const peer = telegram ? handleOf(deal.contact_name, index) : deal.contact_phone;
        if (telegram) channelPeer.run(chatLink, 'telegram', peer, deal.contact_id);
        talk({ ...ctx, peer, channel: spec.channel }, spec);
      }
    });

    // заявки во «Входящих»: из звонка и двух сообщений (собеседники неизвестны, контакта нет)
    if (pipeline) {
      const lead = db.prepare(
        `INSERT INTO inbox_leads (pipeline_id,title,phone,source,peer_key,created_at) VALUES (?,?,?,?,?,?)`,
      );
      const make = (title, phone, source, peerKey, ago) =>
        Number(lead.run(pipeline, title, phone, source, peerKey, sql(now - ago * MIN)).lastInsertRowid);
      const owner = managers[0];

      const byCall = make('Звонок: +7 495 010-21-47', '+7 495 010-21-47', 'ДемоТел', 'phone:74950102147', 55);
      call({ lead: byCall, owner, peer: '+74950102147' }, [55, 'incoming', 'answered', 48, 'demo-call-4.wav', '']);

      const byChat = make('Сообщение: +7 495 010-33-18', '+7 495 010-33-18', 'ДемоЧат', 'phone:74950103318', 30);
      talk(
        { lead: byChat, owner, peer: '+74950103318', channel: 'whatsapp' },
        {
          end: 30,
          items: [
            [4, 'in', 'Здравствуйте! Хотим заказать сайт для сети кофеен, четыре точки.', { seen: false }],
            [0, 'in', 'Сколько это стоит и когда можно начать?', { seen: false }],
          ],
        },
      );

      const handle = '@demo_cafe_anna';
      const byTelegram = make(`Сообщение: ${handle}`, '', 'ДемоЧат', `${chatLink}:telegram:${handle}`, 12);
      talk(
        { lead: byTelegram, owner, peer: handle, channel: 'telegram' },
        {
          end: 12,
          items: [
            [
              0,
              'in',
              'Добрый день! Нашла вас по рекомендации, нужна настройка рекламы. Можно созвониться сегодня?',
              { seen: false },
            ],
          ],
        },
      );
    }
  })();
  return { links, deals, managers, pipeline };
}

// Фон для остальных сделок (тестовая переписка и звонки примерно в 60% сделок, где-то больше, где-то
// меньше). Сделки выбираются случайно, но одинаково при каждой сборке (свой генератор с постоянным зерном): к 12
// сделкам гостя добирается до 60% всех сделок. Объём разный: один звонок или пара сообщений, обычная переписка,
// длинная цепочка. Всё прошлое: прочитано, пропущенные без задач, чтобы не засорять задачи и воронку; новое
// входящее — у малой доли открытых сделок. Записи — те же нейтральные файлы, телефоны — контактов демо,
// ники Telegram — вымышленные.
const GREET_IN = [
  'Добрый день! Пишу по вашему предложению.',
  'Здравствуйте! Нам передали ваш контакт.',
  'Добрый день, это по поводу заявки с сайта.',
  'Здравствуйте! Хотели уточнить пару моментов.',
  'Добрый вечер! Есть минута?',
];
const ASK_IN = [
  'Сколько займёт запуск?',
  'Можно счёт на юрлицо?',
  'Есть ли скидка при оплате за год?',
  'Пришлите, пожалуйста, договор на согласование.',
  'Когда сможете приехать на встречу?',
  'А доставка в область тоже есть?',
  'Какие документы нужны с нашей стороны?',
  'Можно разбить оплату на две части?',
  'Что входит в базовый пакет?',
  'Подскажите сроки по второму этапу.',
  'Нужна ещё одна точка, это сильно поменяет цену?',
  'Директор спрашивает про гарантию, что ответить?',
];
const ANSWER_OUT = [
  'Добрый день! Да, конечно, сейчас пришлю.',
  'Запуск — около двух недель после оплаты.',
  'Счёт отправил на почту, проверьте, пожалуйста.',
  'Скидка 10% при оплате за год, могу пересчитать.',
  'Договор во вложении к письму, жду правок.',
  'Могу приехать в четверг после обеда, удобно?',
  'Доставка по области есть, срок плюс один день.',
  'Нужны реквизиты и контакт бухгалтера, остальное подготовим сами.',
  'Да, можно 50 на 50: аванс и остаток после запуска.',
  'Уточню у коллег и вернусь сегодня до вечера.',
  'Пересчитаю с новой точкой и пришлю.',
  'Гарантия год, всё прописано в договоре, пункт 6.',
];
const AFTER_IN = [
  'Спасибо, получили.',
  'Отлично, так подходит.',
  'Хорошо, обсудим внутри и ответим.',
  'Договорились.',
  'Понял, жду.',
  'Супер, спасибо за оперативность!',
  'Ок, тогда до четверга.',
  'Посмотрели, есть пара вопросов, позвоню.',
];
const FOLLOW_OUT = [
  'Добрый день! Удалось посмотреть предложение?',
  'Напоминаю про встречу завтра в 11:00.',
  'Есть новости по согласованию?',
  'Отправил обновлённый расчёт, посмотрите.',
  'Счёт оплачен, спасибо! Начинаем.',
];
const CALL_NOTES = [
  'Договорились о встрече на следующей неделе.',
  'Клиент ждёт расчёт до пятницы.',
  'Попросили перезвонить после обеда.',
  'Обсудили сроки, отправлю КП.',
  'Уточнили адрес доставки.',
  'Директор в отпуске, вернёмся к вопросу через неделю.',
  '',
  '',
  '',
];
const RECORDINGS = ['demo-call-1.wav', 'demo-call-2.wav', 'demo-call-3.wav', 'demo-call-4.wav', 'demo-call-5.wav'];
const HANDLES = ['ivan', 'olga', 'maxim', 'elena', 'artem', 'nina', 'pavel', 'vera', 'denis', 'irina', 'oleg', 'yana'];

// постоянное зерно: демо при каждой пересборке одинаковое
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedDemoBulk(db, { links, deals: curated, managers }, share = 0.6) {
  const rnd = seeded(20261207);
  const pick = list => list[Math.floor(rnd() * list.length)];
  const between = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const all = db
    .prepare(
      `SELECT d.id,d.owner_id,d.contact_id,d.created_at,d.updated_at,s.kind stage_kind,c.phone contact_phone
       FROM deals d JOIN stages s ON s.id=d.stage_id JOIN contacts c ON c.id=d.contact_id
       WHERE d.deleted_at IS NULL ORDER BY d.id`,
    )
    .all();
  const total = db.prepare('SELECT count(*) FROM deals WHERE deleted_at IS NULL').pluck().get();
  const taken = new Set(curated.map(d => d.id));
  const pool = all.filter(d => !taken.has(d.id));
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const chosen = pool.slice(0, Math.max(0, Math.round(total * share) - taken.size));

  const insert = db.prepare(`INSERT INTO deal_communications
    (deal_id,user_id,kind,direction,subject,body,created_at,source,integration_id,external_id,channel,peer,conv_key,
     contact_id,status,duration_sec,recording_url,external_files_json,seen_at)
    VALUES (?,?,?,?,'',?,?,'integration',?,?,?,?,?,?,?,?,?,'[]',?)`);
  const channelPeer = db.prepare(
    'INSERT OR IGNORE INTO channel_peers (integration_id,channel,peer,contact_id) VALUES (?,?,?,?)',
  );
  const now = Date.now();
  const time = s => Date.parse(String(s).replace(' ', 'T') + (String(s).endsWith('Z') ? '' : 'Z'));
  let serial = 0,
    rows = 0;

  db.transaction(() => {
    chosen.forEach((deal, index) => {
      const owner = deal.owner_id || managers[index % managers.length];
      const open = deal.stage_kind === 'active';
      // окно событий: от создания сделки до последнего изменения (у открытой — до сейчас), не больше 60 дней
      const end = Math.min(now - 5 * MIN, open ? now : time(deal.updated_at) || now);
      const start = Math.max(time(deal.created_at) || end - 30 * 24 * 60 * MIN, end - 60 * 24 * 60 * MIN);
      const span = Math.max(end - start, 60 * MIN);
      const at = part => sql(start + span * part);
      const r = rnd();
      // объём: 30% — коротко, 40% — обычно, 20% — много, 10% — длинная цепочка
      const [calls, messages] =
        r < 0.3
          ? [between(0, 1), between(0, 2)]
          : r < 0.7
            ? [between(1, 2), between(3, 6)]
            : r < 0.9
              ? [between(2, 4), between(7, 14)]
              : [between(3, 5), between(20, 36)];
      const phone = deal.contact_phone || '';
      const events = [];
      if (phone)
        for (let k = 0; k < (messages ? calls : Math.max(calls, 1)); k++) events.push({ kind: 'call', when: rnd() });
      const telegram = !phone || rnd() < 0.4;
      const channel = telegram ? 'telegram' : 'whatsapp';
      const peer = telegram ? `@demo_${pick(HANDLES)}_${deal.id}` : phone;
      if (messages) {
        const first = rnd() * 0.5;
        for (let k = 0; k < messages; k++) events.push({ kind: 'message', when: first + ((1 - first) * k) / messages });
      }
      if (!events.length) return;
      events.sort((a, b) => a.when - b.when);
      if (messages && telegram) channelPeer.run(links.chat, 'telegram', peer, deal.contact_id);
      const conv = messages ? threadKey(links.chat, channel, peer) : null;
      const lastIndex = events.length - 1;
      let incoming = rnd() < 0.7,
        said = 0;
      events.forEach((ev, k) => {
        const when = at(ev.when);
        serial++;
        if (ev.kind === 'call') {
          const status = rnd() < 0.18 ? 'missed' : rnd() < 0.08 ? 'busy' : 'answered';
          const out = rnd() < 0.55;
          const seconds = status === 'answered' ? between(25, 540) : 0;
          insert.run(
            deal.id,
            out || status === 'answered' ? owner : null,
            'call',
            status === 'missed' ? 'incoming' : out ? 'outgoing' : 'incoming',
            status === 'answered' ? pick(CALL_NOTES) : '',
            when,
            links.phone,
            `demo-bulk-${serial}`,
            null,
            phone,
            null,
            deal.contact_id,
            status,
            seconds,
            status === 'answered' ? `demo:${pick(RECORDINGS)}` : null,
            when,
          );
        } else {
          // разговор: входящий вопрос — ответ менеджера — реакция клиента, иногда менеджер пишет первым
          let body;
          if (incoming)
            body = said === 0 ? pick(GREET_IN) + ' ' + pick(ASK_IN) : rnd() < 0.5 ? pick(ASK_IN) : pick(AFTER_IN);
          else body = said === 0 || rnd() < 0.2 ? pick(FOLLOW_OUT) : pick(ANSWER_OUT);
          // новое входящее без ответа — у 8% открытых сделок, только последнее сообщение
          const unseen = incoming && open && k === lastIndex && rnd() < 0.08;
          insert.run(
            deal.id,
            incoming ? null : owner,
            'message',
            incoming ? 'incoming' : 'outgoing',
            body,
            when,
            links.chat,
            `demo-bulk-${serial}`,
            channel,
            peer,
            conv,
            deal.contact_id,
            incoming ? null : rnd() < 0.85 ? 'read' : 'delivered',
            null,
            null,
            unseen ? null : when,
          );
          said++;
          if (rnd() < 0.75) incoming = !incoming;
        }
        rows++;
      });
    });
  })();
  return { deals: chosen.length + taken.size, total, rows };
}

// письма: [когда назад (мин), направление, тема, текст, дополнения]; {client} и {owner} в тексте — имена контакта
// и ответственного; cc — копия, file — файл письма [имя, текст],
// seen: false — входящее ждёт ответа, status — у исходящего
const MAILBOX = 'sales@demo-firma.ru';
const MAIL_THREADS = [
  {
    domain: 'kedr-demo.ru',
    colleague: ['Олег Кузнецов', 'oleg'],
    items: [
      [
        2900,
        'out',
        'КП на обслуживание сайта, декабрь',
        '{client}, добрый день!\n\nВысылаю коммерческое предложение по нашему разговору: два варианта, с поддержкой и без.\n\n{owner}',
        { file: ['КП_декабрь.pdf', 'KP (demo)'] },
      ],
      [
        35,
        'in',
        'Re: КП на обслуживание сайта, декабрь',
        '{owner}, директор согласовал второй вариант. Можно начать с 15 декабря? Реквизиты во вложении.\n\n> {client}, добрый день!\n> Высылаю коммерческое предложение по нашему разговору.',
        { cc: true, seen: false, file: ['Реквизиты.txt', 'ООО «Демо-Кедр», ИНН 0000000000 (вымышленные реквизиты)'] },
      ],
    ],
  },
  {
    domain: 'sever-demo.ru',
    items: [
      [
        1500,
        'in',
        'Вопрос по договору',
        'Добрый день! Пришлите, пожалуйста, проект договора, юристы хотят посмотреть до пятницы.',
      ],
      [
        1400,
        'out',
        'Re: Вопрос по договору',
        'Добрый день! Проект договора во вложении, жду правок.\n\n> Добрый день! Пришлите, пожалуйста, проект договора.',
        { file: ['Договор_проект.pdf', 'Proekt dogovora (demo)'] },
      ],
      [
        300,
        'out',
        'Счёт на оплату',
        'Счёт на первый месяц во вложении.',
        { status: 'failed', error: 'ящик получателя переполнен', file: ['Счёт_декабрь.pdf', 'Schet (demo)'] },
      ],
    ],
  },
];

// адрес контакта без почты: вымышленный ящик компании
const slug = index => ['office', 'info', 'zakaz', 'mail'][index % 4];
const firstName = name => String(name || '').split(/\s+/)[0];
// маленький настоящий PDF: файл открывается в браузере
const pdf = title =>
  Buffer.from(
    `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n` +
      `3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 120]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n` +
      `4 0 obj<</Length 44>>stream\nBT /F1 14 Tf 20 60 Td (${title.replace(/[^\x20-\x7e]/g, '')}) Tj ET\nendstream endobj\n` +
      `5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`,
  );

export function seedDemoMail(db, { deals, managers, pipeline }) {
  const endpoint = Number(
    db
      .prepare('INSERT INTO webhook_endpoints (name,url,secret,events_json,active) VALUES (?,?,?,?,1)')
      .run(
        'Почта отдела продаж',
        'https://bridge.example.com/mail',
        randomBytes(24).toString('hex'),
        '["message.send"]',
      ).lastInsertRowid,
  );
  const linkId = Number(
    db
      .prepare(
        `INSERT INTO integration_links (name,kind,channels_json,pipeline_id,missed_task,webhook_endpoint_id,active,mailbox,
           mail_personal,mail_inbox) VALUES (?,'mail',?,?,0,?,1,?,0,1)`,
      )
      .run(
        'Почта отдела продаж',
        JSON.stringify([{ code: 'email', title: 'Почта' }]),
        pipeline ?? null,
        endpoint,
        MAILBOX,
      ).lastInsertRowid,
  );
  const link = db.prepare('SELECT * FROM integration_links WHERE id=?').get(linkId);
  const uploads = process.env.UPLOAD_DIR || '';
  const attach = db.prepare(
    `INSERT INTO attachments (entity_type,entity_id,user_id,filename,mime_type,byte_size,stored_name,created_at)
     VALUES ('deal',?,NULL,?,?,?,?,?)`,
  );
  const now = Date.now();
  let seq = 0;
  const used = [];
  db.transaction(() => {
    MAIL_THREADS.forEach((spec, index) => {
      const deal = deals[index];
      if (!deal) return;
      const contact = db.prepare('SELECT id,name,email FROM contacts WHERE id=?').get(deal.contact_id);
      let address = String(contact?.email || '').toLowerCase();
      if (!address) {
        address = `${slug(index)}@${spec.domain}`;
        db.prepare('UPDATE contacts SET email=? WHERE id=?').run(address, deal.contact_id);
      }
      const owner =
        db
          .prepare('SELECT name FROM users WHERE id=?')
          .pluck()
          .get(deal.owner_id || managers[0]) || '';
      const client = `${contact?.name || ''} <${address}>`;
      const colleague = spec.colleague ? `${spec.colleague[0]} <${spec.colleague[1]}@${spec.domain}>` : null;
      const ids = [];
      for (const [back, dir, subject, text, extra = {}] of spec.items) {
        const incoming = dir === 'in';
        const id = `demo-${++seq}.${now.toString(36)}@${incoming ? spec.domain : 'demo-firma.ru'}`;
        const saved = saveMail(
          db,
          link,
          mailInput(link, {
            channel: 'email',
            direction: incoming ? 'incoming' : 'outgoing',
            message_id: id,
            from: incoming ? client : `${owner} <${MAILBOX}>`,
            to: incoming ? [MAILBOX] : [client],
            cc: extra.cc && colleague ? [colleague] : [],
            subject,
            text: text.replaceAll('{client}', firstName(contact?.name)).replaceAll('{owner}', firstName(owner)),
            sent_at: Math.floor((now - back * MIN) / 1000),
            in_reply_to: ids.at(-1) || null,
            references: ids,
            deal_id: deal.id,
            manager: incoming ? undefined : deal.owner_id || managers[0],
            ...(incoming ? {} : { status: extra.status || 'sent', error: extra.error }),
          }),
        );
        ids.push(id);
        if (!saved.id) continue;
        if (incoming && extra.seen !== false)
          db.prepare('UPDATE deal_communications SET seen_at=? WHERE id=?').run(sql(now - back * MIN + MIN), saved.id);
        if (extra.file && uploads && saved.deal_id) {
          const [name, title] = extra.file;
          const data = name.endsWith('.pdf') ? pdf(title) : Buffer.from(title + '\n', 'utf8');
          const stored = randomBytes(16).toString('hex');
          writeFileSync(join(uploads, stored), data, { mode: 0o600 });
          const file = Number(
            attach.run(
              saved.deal_id,
              name,
              name.endsWith('.pdf') ? 'application/pdf' : 'text/plain',
              data.length,
              stored,
              sql(now - back * MIN),
            ).lastInsertRowid,
          );
          db.prepare(
            "UPDATE deal_communications SET attachments_json=json_insert(attachments_json,'$[#]',CAST(? AS INTEGER)) WHERE id=?",
          ).run(file, saved.id);
        }
      }
      used.push(deal.id);
    });
  })();
  return { link: linkId, deals: used };
}

// отдельный запуск: база демо без сервера
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const path = process.argv[2];
  if (!path) {
    console.error('Укажите демо-базу: node scripts/demo-comms.mjs demo.db');
    process.exit(1);
  }
  const { createDb } = await import('../server/db.js');
  const db = createDb(path);
  useThreadSecret(db);
  const seeded = seedDemoComms(db);
  const mail = seedDemoMail(db, seeded);
  console.log(
    `Демо: звонки и переписка в ${seeded.deals.length} сделках, три заявки во «Входящих», письма в ${mail.deals.length}`,
  );
}
