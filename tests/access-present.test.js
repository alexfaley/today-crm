// Права: present — скрытие полей, которые роли не видно.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dropHiddenWith,
  maskDetails,
  presentAll,
  presentAllWith,
  presentOwnWith,
  presentPage,
  presentWith,
  searchNothing,
  searchTermsFor,
  searchTypesFor,
} from '../server/access/present.js';
import { INTEGRATION_ACCESS, INTEGRATION_VISIBILITY } from '../server/access/policy.js';
import { MESSENGER_FIELD } from '../src/contact-details.js';

const TG_FIELD = 7,
  OTHER_FIELD = 8;
const see = (contactDetails, files, notes) => Object.freeze({ contactDetails, files, notes });
const vis = (s, hiddenFields = []) =>
  Object.freeze({ me: 5, deals: 'all', team: '[]', pipes: null, base: true, see: s, hiddenFields });
const FULL = vis(see(true, true, true));
const NO_DETAILS = vis(see(false, true, true), [TG_FIELD]);
const NO_NOTES_FILES = vis(see(true, false, false));

const PHONE = '+7 999 000-77-33',
  MAIL = 'kanareyka@example.test';
const files = [{ id: 1, filename: 'договор.pdf', byte_size: 10, mime_type: 'application/pdf' }];
const row = {
  id: 1,
  name: 'Анна Канарейка',
  phone: PHONE,
  work_phone: '+7 999 000-11-22',
  email: MAIL,
  position: 'Директор',
  notes: 'Звонить по ' + PHONE,
  custom_values: { [TG_FIELD]: '@kanareyka', [OTHER_FIELD]: 'Москва' },
  custom_fields: [
    { id: TG_FIELD, name: 'Telegram', value: '@kanareyka' },
    { id: OTHER_FIELD, name: 'Город', value: 'Москва' },
  ],
  activity: [{ id: 1, event: 'Поле «Телефон»: — → ' + PHONE }],
  activity_total: 1,
  timeline_notes: [{ id: 2, body: 'Почта ' + MAIL }],
  attachments: files,
  deals: [{ id: 3, name: 'Сделка', company_phone: PHONE, company_email: MAIL, last_communication_text: 'звонок' }],
  tasks: [{ id: 4, title: 'Позвонить ' + PHONE, contact_phone: PHONE, attachments_json: '[1]', attachments: files }],
};
const deal = {
  id: 3,
  name: 'Сделка',
  company_phone: PHONE,
  company_email: MAIL,
  last_communication_kind: 'call',
  last_communication_text: 'Набрал ' + PHONE,
  contacts: [{ id: 1, name: 'Анна', phone: PHONE, work_phone: '', email: MAIL, custom_fields: row.custom_fields }],
  notes: [{ id: 1, body: 'Почта ' + MAIL, attachments_json: '[1]', attachments: files }],
  communications: [{ id: 2, subject: 'Тема ' + MAIL, body: 'Перезвонить ' + PHONE, attachments: files }],
  activity: [{ id: 5, event: 'Этап изменён: Новая → В работе' }],
  activity_total: 1,
  tasks: [{ id: 4, title: 'Позвонить', contact_phone: PHONE, attachments_json: '[1]', attachments: files }],
  attachments: files,
  custom_fields: [{ id: 99, name: 'Telegram сделки', value: 'не скрывается' }],
};

test('present: полная видимость — тот же объект', () => {
  assert.equal(presentWith(FULL, 'contact', row), row);
  assert.equal(presentWith(FULL, 'deal', deal), deal);
  assert.equal(presentWith(INTEGRATION_VISIBILITY, 'company', row), row);
  for (const kind of ['task', 'lead', 'activity', 'note', 'communication', 'journal', 'attachment'])
    assert.equal(presentWith(FULL, kind, row), row, kind);
  const rows = [row, row];
  assert.equal(presentAll({ access: INTEGRATION_ACCESS }, 'contact', rows), rows, 'список — тот же массив');
  // без доступа — закрыто: строки контактов остаются, но без телефонов; примечания выброшены
  assert.deepEqual(
    presentAll({}, 'contact', rows).map(r => r.phone),
    ['', ''],
  );
  assert.deepEqual(presentAll({}, 'note', deal.notes), []);
});

// адреса записи и вложений у сервиса не уходят и при полной видимости
test('present: переписка подключения — без адресов сервиса при любой видимости', () => {
  const call = {
    id: 9,
    body: '',
    peer: PHONE,
    recording_url: 'https://rec.example.com/1.mp3?token=t',
    external_files_json: JSON.stringify([
      { url: 'https://f.example.com/a?token=t', name: 'a.pdf', mime: 'x', size: 3 },
    ]),
    attachments: files,
  };
  const card = { ...deal, communications: [call] };
  for (const v of [FULL, NO_DETAILS, NO_NOTES_FILES, INTEGRATION_VISIBILITY]) {
    for (const out of [presentWith(v, 'communication', call), presentWith(v, 'deal', card).communications[0]]) {
      if (out == null) continue; // без see.notes переписки нет
      assert.ok(!('recording_url' in out) && !('external_files_json' in out), JSON.stringify(out));
      assert.equal(out.has_recording, true);
    }
    const page = presentPage(v, 'communication', { items: [call], total: 1 });
    assert.ok(!JSON.stringify(page).includes('token'));
  }
  assert.deepEqual(presentWith(FULL, 'communication', call).external_files, [
    { n: 0, name: 'a.pdf', mime: 'x', size: 3 },
  ]);
  assert.equal(presentWith(FULL, 'communication', call).peer, PHONE);
  assert.equal(presentWith(NO_DETAILS, 'communication', call).peer, 'скрыто');
  assert.equal(call.recording_url, 'https://rec.example.com/1.mp3?token=t', 'исходная строка не меняется');
});

test('present: без контактных данных — телефоны, почты, мессенджеры пусты, ключи на месте', () => {
  const out = presentWith(NO_DETAILS, 'contact', row);
  assert.notEqual(out, row);
  assert.deepEqual([out.phone, out.work_phone, out.email], ['', '', '']);
  assert.ok(!(TG_FIELD in out.custom_values));
  assert.equal(out.custom_values[OTHER_FIELD], 'Москва');
  assert.equal(out.name, row.name);
  assert.equal(out.position, 'Директор');
  assert.deepEqual(
    out.custom_fields.map(f => [f.id, f.value]),
    [
      [TG_FIELD, ''],
      [OTHER_FIELD, 'Москва'],
    ],
  );
  // в свободном тексте — «скрыто»; примечание контакта видно (see.notes есть)
  assert.equal(out.notes, 'Звонить по скрыто');
  assert.equal(out.activity[0].event, 'Поле «Телефон»: — → скрыто');
  assert.equal(out.timeline_notes[0].body, 'Почта скрыто');
  assert.deepEqual([out.deals[0].company_phone, out.deals[0].company_email], ['', '']);
  assert.deepEqual([out.tasks[0].contact_phone, out.tasks[0].title], ['', 'Позвонить скрыто']);
  assert.equal(row.phone, PHONE, 'исходная строка не меняется');
  // значения своих полей из SQL приходят строкой JSON (json_group_object)
  const listRow = presentWith(NO_DETAILS, 'company', {
    id: 2,
    phone: PHONE,
    custom_values: JSON.stringify(row.custom_values),
  });
  assert.deepEqual(JSON.parse(listRow.custom_values), { [OTHER_FIELD]: 'Москва' });
  assert.equal(listRow.phone, '');
  // сделка: телефон и почта компании, вложенные контакты, задачи, переписка
  const card = presentWith(NO_DETAILS, 'deal', deal);
  assert.deepEqual([card.company_phone, card.company_email], ['', '']);
  assert.deepEqual([card.contacts[0].phone, card.contacts[0].email], ['', '']);
  assert.equal(card.contacts[0].custom_fields[0].value, '');
  assert.equal(card.tasks[0].contact_phone, '');
  assert.equal(card.last_communication_text, 'Набрал скрыто');
  assert.equal(card.notes[0].body, 'Почта скрыто');
  assert.deepEqual(
    [card.communications[0].subject, card.communications[0].body],
    ['Тема скрыто', 'Перезвонить скрыто'],
  );
  assert.equal(card.custom_fields[0].value, 'не скрывается', 'свои поля сделки не скрываются');
  assert.deepEqual(card.attachments, deal.attachments);
  // заявка, задача, журнал
  // peer_key — ключ собеседника заявки из звонка (server/comms/resolve.js): в нём тот же телефон
  const lead = presentWith(NO_DETAILS, 'lead', {
    id: 1,
    phone: PHONE,
    email: MAIL,
    message: 'Мой номер ' + PHONE,
    peer_key: 'phone:79161234567',
  });
  assert.deepEqual([lead.phone, lead.email, lead.message, lead.peer_key], ['', '', 'Мой номер скрыто', '']);
  const task = presentWith(NO_DETAILS, 'task', {
    id: 1,
    title: 'Написать ' + MAIL,
    completion_result: PHONE,
    contact_phone: PHONE,
  });
  assert.deepEqual([task.title, task.completion_result, task.contact_phone], ['Написать скрыто', 'скрыто', '']);
  assert.equal(presentWith(NO_DETAILS, 'journal', { key: 'a1', event: 'Телефон ' + PHONE }).event, 'Телефон скрыто');
});

test('present: без see.notes и see.files — примечания, история, вложения убраны', () => {
  const card = presentWith(NO_NOTES_FILES, 'deal', deal);
  assert.deepEqual(card.notes, []);
  assert.deepEqual(card.communications, []);
  assert.deepEqual(card.activity, []);
  assert.equal(card.activity_total, 0);
  assert.deepEqual(card.attachments, []);
  assert.deepEqual([card.last_communication_kind, card.last_communication_text], [null, '']);
  assert.equal(card.tasks.length, 1, 'задачи отбирает политика');
  assert.deepEqual([card.tasks[0].attachments, card.tasks[0].attachments_json], [[], '[]']);
  assert.equal(card.company_phone, PHONE, 'контактные данные видны');
  const contact = presentWith(NO_NOTES_FILES, 'contact', row);
  assert.equal(contact.notes, '');
  assert.deepEqual(
    [contact.activity, contact.activity_total, contact.timeline_notes, contact.attachments],
    [[], 0, [], []],
  );
  assert.equal(contact.phone, PHONE);
  for (const kind of ['note', 'communication', 'activity', 'journal', 'attachment'])
    assert.equal(presentWith(NO_NOTES_FILES, kind, { id: 1, body: 'x', event: 'x' }), null, kind);
  assert.equal(presentWith(vis(see(true, true, false)), 'attachment', files[0]), files[0]);
  assert.equal(presentWith(vis(see(true, false, true)), 'note', deal.notes[0]).attachments.length, 0);
  // страница истории: без see.notes — пусто и общее число 0
  assert.deepEqual(presentPage(NO_NOTES_FILES, 'activity', { items: deal.activity, total: 7 }), {
    items: [],
    total: 0,
  });
  const page = { items: deal.activity, total: 7 };
  assert.equal(presentPage(FULL, 'activity', page), page);
});

test('present: неверная видимость — скрыто всё, что скрывается', () => {
  for (const bad of [null, undefined, {}, { see: { contactDetails: true, files: true, notes: true } }, vis(null)]) {
    const out = presentWith(bad, 'contact', row);
    assert.notEqual(out, row);
    assert.deepEqual([out.phone, out.email, out.notes], ['', '', '']);
    assert.deepEqual(out.custom_values, {}, 'свои поля без списка скрытых — все пусты');
    assert.ok(out.custom_fields.every(f => f.value === ''));
    assert.deepEqual([out.activity, out.attachments, out.timeline_notes], [[], [], []]);
    assert.equal(presentWith(bad, 'note', deal.notes[0]), null);
    assert.equal(presentWith(bad, 'attachment', files[0]), null);
  }
  // hiddenFields не список при полном see — тоже закрыто
  const broken = presentWith(vis(see(true, true, true), null), 'contact', row);
  assert.deepEqual(broken.custom_values, {});
  assert.throws(() => presentWith(FULL, 'неизвестное', row), /вид/);
});

test('maskDetails: телефоны и почты скрыты, даты и суммы — нет', () => {
  assert.equal(maskDetails('Звонил +7 999 000-77-33, kanareyka@example.test'), 'Звонил скрыто, скрыто');
  assert.equal(maskDetails('8(999)0007733'), 'скрыто');
  assert.equal(maskDetails('Счёт 2026 на 15 000 ₽ в 12:30'), 'Счёт 2026 на 15 000 ₽ в 12:30');
  assert.equal(maskDetails('Срок: 2026-12-03 10:00'), 'Срок: 2026-12-03 10:00');
  const money = `Поле «Бюджет»: ${new Intl.NumberFormat('ru-RU').format(1500000)} ₽ → ${new Intl.NumberFormat('ru-RU').format(25000000)} ₽`;
  assert.equal(maskDetails(money), money, 'сумма в истории бюджета');
  assert.equal(maskDetails('Звоните 89990007733\nили 8 999 000 11 22'), 'Звоните скрыто\nили скрыто');
  assert.equal(maskDetails(''), '');
  assert.equal(maskDetails(null), null);
  assert.equal(maskDetails(42), 42);
});

test('dropHidden: скрытые поля из тела правки убраны, остальное — как было', () => {
  const body = { name: 'Новое', phone: '', work_phone: '+7 1', email: 'x@y.z', notes: '', position: 'П' };
  assert.equal(dropHiddenWith(FULL, 'contact', body), body);
  assert.deepEqual(dropHiddenWith(NO_DETAILS, 'contact', body), { name: 'Новое', notes: '', position: 'П' });
  assert.deepEqual(dropHiddenWith(NO_NOTES_FILES, 'company', body), {
    name: 'Новое',
    phone: '',
    work_phone: '+7 1',
    email: 'x@y.z',
    position: 'П',
  });
  assert.deepEqual(dropHiddenWith(null, 'contact', body), { name: 'Новое', position: 'П' });
  assert.equal(body.phone, '', 'тело запроса не меняется');
});

test('searchTermsFor: без контактных данных слова-телефоны и слова-почты выброшены', () => {
  assert.equal(searchTermsFor(FULL, 'Анна +7 999 000-77-33'), 'Анна +7 999 000-77-33');
  assert.equal(searchTermsFor(NO_DETAILS, 'Анна +7 999 000-77-33 anna@example.test'), 'Анна');
  assert.equal(searchTermsFor(NO_DETAILS, '0007733'), '');
  // решение 13: слова только из цифр и знаков телефона — любой длины, слова с 4 цифрами подряд — выброшены
  assert.equal(searchTermsFor(NO_DETAILS, 'Сделка 2026 на 12'), 'Сделка на');
  assert.equal(searchTermsFor(NO_DETAILS, 'Канарейка 7733 т7733 (999) +7 -'), 'Канарейка');
  assert.equal(searchTermsFor(NO_DETAILS, 'Анна т773 ООО-1 Ромашка'), 'Анна Ромашка');
  // как слово видят движки поиска: знаки внутри, по краям, «_» и «%» для LIKE (раунд 2)
  for (const probe of [
    '77_33',
    '77/33',
    '77:33',
    '7,7,3,3',
    '77—33',
    '77-33,',
    'т77-33',
    'т(77)33',
    'a7.733',
    '%7733',
    '-',
  ])
    assert.equal(searchTermsFor(NO_DETAILS, `Анна ${probe}`), 'Анна', probe);
  // решение 15: любое слово с цифрой (раскладка «ю»→«.» и прочее), полная видимость — запрос как есть
  for (const probe of ['77ю33', '7б7б3б3', '77ж33', 'ж007', '99ю90 00ю77', '2-й', 'т773', '٣'])
    assert.equal(searchTermsFor(NO_DETAILS, `Анна ${probe} Эко-Ферма`), 'Анна Эко-Ферма', probe);
  assert.equal(searchTermsFor(FULL, 'Анна 77ю33 т773'), 'Анна 77ю33 т773');
  // номер по частям: каждое слово короче 5 цифр, но поиск склеил бы цифры в телефон
  assert.equal(searchTermsFor(NO_DETAILS, '999 000 77 33'), '');
  assert.equal(searchTermsFor(null, 'kanareyka@example.test Канарейка'), 'Канарейка');
});

test('MESSENGER_FIELD: те же имена, что у кнопки «Написать»', () => {
  for (const name of ['Telegram', 'телеграм', 'TG', 'WhatsApp', 'Whats App', 'ватсап', 'Вотсап'])
    assert.ok(MESSENGER_FIELD.test(name), name);
  for (const name of ['Город', 'tags', 'Сайт']) assert.ok(!MESSENGER_FIELD.test(name), name);
});

test('present: история поля-мессенджера без значения, имя-телефон — «скрыто»', () => {
  const tg = { id: 1, event: 'Поле «Telegram»: — → @kanareyka' };
  assert.equal(presentWith(NO_DETAILS, 'activity', tg).event, 'Поле «Telegram» изменено');
  assert.equal(
    presentWith(NO_DETAILS, 'journal', { key: 'e1', event: 'Поле «WhatsApp»: t.me/x → wa.me/y' }).event,
    'Поле «WhatsApp» изменено',
  );
  assert.equal(
    presentWith(NO_DETAILS, 'activity', { event: 'Поле «Мобильный телефон»: — → ' + PHONE }).event,
    'Поле «Мобильный телефон»: — → скрыто',
  );
  assert.equal(
    presentWith(NO_DETAILS, 'activity', { event: 'Поле «Город»: — → Москва' }).event,
    'Поле «Город»: — → Москва',
  );
  // запись через API v4 (api-v4-write.js): между «» и двоеточием — кем записано
  assert.equal(
    presentWith(NO_DETAILS, 'activity', { event: 'Поле «Telegram» через API («Скрипт»): — → @kanareyka' }).event,
    'Поле «Telegram» изменено через API («Скрипт»)',
  );
  // двоеточие в имени ключа: значение всё равно не выдаётся, хвост «через API» без значения отброшен
  assert.equal(
    presentWith(NO_DETAILS, 'journal', { event: 'Поле «WhatsApp» через API («a:b»): — → @kanareyka' }).event,
    'Поле «WhatsApp» изменено',
  );
  assert.equal(
    presentWith(vis(see(true, true, true), [TG_FIELD]), 'activity', tg).event,
    tg.event,
    'с правом — как есть',
  );
  // имена: контакт, названный телефоном или почтой
  const named = presentWith(NO_DETAILS, 'contact', { ...row, name: PHONE, first_name: MAIL, last_name: 'Анна' });
  assert.deepEqual([named.name, named.first_name, named.last_name], ['скрыто', 'скрыто', 'Анна']);
  const dealRow = presentWith(NO_DETAILS, 'deal', {
    id: 1,
    contact_name: PHONE,
    contact_names: 'Анна ' + PHONE,
    company_name: 'ООО Ромашка',
  });
  assert.deepEqual(
    [dealRow.contact_name, dealRow.contact_names, dealRow.company_name],
    ['скрыто', 'Анна скрыто', 'ООО Ромашка'],
  );
  const taskRow = presentWith(NO_DETAILS, 'task', { id: 1, contact_name: MAIL, deal_contact_name: PHONE });
  assert.deepEqual([taskRow.contact_name, taskRow.deal_contact_name], ['скрыто', 'скрыто']);
  assert.equal(presentWith(NO_NOTES_FILES, 'contact', { name: PHONE }).name, PHONE, 'с контактными данными — как есть');
});

test('dropHidden: «скрыто» вместо имени-телефона не записывается', () => {
  const old = { name: PHONE, first_name: PHONE, last_name: '' };
  assert.deepEqual(dropHiddenWith(NO_DETAILS, 'contact', { name: 'скрыто', position: 'П' }, old), { position: 'П' });
  // имя частями: выброшенная часть берётся из записи, иначе пустая стёрла бы имя
  assert.deepEqual(dropHiddenWith(NO_DETAILS, 'contact', { first_name: 'скрыто', last_name: 'Новая' }, old), {
    first_name: PHONE,
    last_name: 'Новая',
  });
  assert.deepEqual(dropHiddenWith(NO_DETAILS, 'contact', { first_name: 'скрыто', last_name: '' }, old), {
    first_name: PHONE,
    last_name: '',
  });
  // новое имя и обычное прежнее имя — как прислали
  assert.deepEqual(dropHiddenWith(NO_DETAILS, 'contact', { first_name: 'Ольга' }, old), { first_name: 'Ольга' });
  assert.deepEqual(dropHiddenWith(NO_DETAILS, 'company', { name: 'скрыто' }, { name: 'ООО Ромашка' }), {
    name: 'скрыто',
  });
  assert.deepEqual(dropHiddenWith(NO_NOTES_FILES, 'contact', { name: 'скрыто' }, old), { name: 'скрыто' });
});

test('present: заявка, журнал, файл, сравнение дублей; список по готовой видимости', () => {
  const lead = { id: 1, title: 'Заявка ' + PHONE, contact_name: PHONE, company_name: 'ООО', phone: PHONE, email: MAIL };
  assert.deepEqual(presentWith(NO_DETAILS, 'lead', lead), {
    ...lead,
    title: 'Заявка скрыто',
    contact_name: 'скрыто',
    phone: '',
    email: '',
  });
  const entry = { key: 'e1', entity_name: PHONE, event: 'Поле «Telegram»: — → @kanareyka' };
  assert.deepEqual(presentWith(NO_DETAILS, 'journal', entry), {
    ...entry,
    entity_name: 'скрыто',
    event: 'Поле «Telegram» изменено',
  });
  const file = { id: 3, filename: 'договор.pdf', entity_name: PHONE };
  assert.deepEqual(presentWith(NO_DETAILS, 'attachment', file), { ...file, entity_name: 'скрыто' });
  assert.equal(presentWith(NO_NOTES_FILES, 'attachment', file), null);
  assert.equal(presentWith(FULL, 'attachment', file), file);
  // карточка сравнения дублей: свои поля объектом custom
  const twin = { id: 4, name: 'Анна', phone: PHONE, custom: { [TG_FIELD]: '@kanareyka', [OTHER_FIELD]: 'Москва' } };
  assert.deepEqual(presentWith(NO_DETAILS, 'contact', twin).custom, { [OTHER_FIELD]: 'Москва' });
  // match_contact строки поиска — имя-телефон скрыто
  assert.equal(presentWith(NO_DETAILS, 'deal', { id: 5, match_contact: PHONE }).match_contact, 'скрыто');
  // список по готовой видимости (потоки поиска и отчётов): полная — тот же массив, без контактов — копии
  const rows = [lead];
  assert.equal(presentAllWith(FULL, 'lead', rows), rows);
  assert.equal(presentAllWith(NO_DETAILS, 'lead', rows)[0].phone, '');
  assert.equal(presentAllWith(structuredClone(NO_DETAILS), 'lead', rows)[0].phone, '', 'копия видимости потока');
});

test('presentOwnWith: строка правится на месте тем же правилом, полная видимость — без правок', () => {
  const own = { id: 9, name: PHONE, phone: PHONE, email: MAIL, notes: 'Почта ' + MAIL };
  const copy = presentWith(NO_DETAILS, 'contact', { ...own });
  assert.equal(presentOwnWith(NO_DETAILS, 'contact', own), own);
  assert.deepEqual(own, copy);
  const full = { id: 9, phone: PHONE };
  assert.equal(presentOwnWith(FULL, 'contact', full), full);
  assert.equal(full.phone, PHONE);
});

test('searchNothing: запрос только из телефонов и почт ничего не находит, пустой запрос — не поиск', () => {
  for (const q of [PHONE, MAIL, '79990007733', `${PHONE} ${MAIL}`, '7733', '2026', 'т7733'])
    assert.equal(searchNothing(q, searchTermsFor(NO_DETAILS, q)), true, q);
  for (const q of ['', '  ', 'Анна', `Анна ${PHONE}`, 'Анна 2026'])
    assert.equal(searchNothing(q, searchTermsFor(NO_DETAILS, q)), false, q);
  assert.equal(searchNothing(PHONE, searchTermsFor(FULL, PHONE)), false);
});

test('present: пункт чек-листа — без see.notes строки нет и счётчик задачи 0 из 0, без контактных данных — «скрыто»', () => {
  const item = { id: 1, text: 'Позвонить ' + PHONE + ', почта ' + MAIL, done_at: null, done_by_name: 'Маша' };
  assert.equal(presentWith(FULL, 'checklist', item), item);
  assert.equal(presentWith(NO_NOTES_FILES, 'checklist', item), null);
  assert.equal(presentWith(vis(see(true, true, false)), 'checklist', item), null);
  assert.deepEqual(presentWith(NO_DETAILS, 'checklist', item), { ...item, text: 'Позвонить скрыто, почта скрыто' });
  assert.deepEqual(presentAllWith(NO_NOTES_FILES, 'checklist', [item, item]), []);
  const task = { id: 4, title: 'КП', checklist_total: 5, checklist_done: 2 };
  assert.deepEqual(
    [
      presentWith(NO_NOTES_FILES, 'task', task).checklist_total,
      presentWith(NO_NOTES_FILES, 'task', task).checklist_done,
    ],
    [0, 0],
  );
  assert.equal(presentWith(NO_DETAILS, 'task', task).checklist_total, 5);
  assert.equal(presentWith(null, 'checklist', item), null, 'неверная видимость — закрыто');
});

test("present: вид 'user' — гостю без почты, сотрудникам как есть", () => {
  const person = { id: 3, name: 'Коллега', email: 'kollega@example.test' };
  const guestVis = (s, hiddenFields = []) => Object.freeze({ ...vis(s, hiddenFields), guest: true });
  // сотрудник: полная видимость — тот же объект, неполная — та же почта
  assert.equal(presentWith(FULL, 'user', person), person);
  assert.deepEqual(presentWith(NO_DETAILS, 'user', person), person);
  // гость: ключа email нет и при всех правах see; исходная строка не тронута
  for (const v of [guestVis(see(true, true, true)), guestVis(see(false, false, false), [TG_FIELD])]) {
    assert.deepEqual(presentWith(v, 'user', person), { id: 3, name: 'Коллега' });
    assert.deepEqual(presentAllWith(v, 'user', [person]), [{ id: 3, name: 'Коллега' }]);
  }
  assert.equal(person.email, 'kollega@example.test');
  // гостю с полными see ответ проходит разбор, но сделка остаётся прежней
  const deal = { id: 1, name: 'Сделка', contact_name: 'Анна', company_phone: PHONE };
  assert.deepEqual(presentWith(guestVis(see(true, true, true)), 'deal', deal), deal);
  // неверная видимость — закрыто: почты нет
  assert.deepEqual(presentWith(null, 'user', person), { id: 3, name: 'Коллега' });
});

test('searchTypesFor: строки данных — с see.contact_details, примечания и переписка — с see.notes', () => {
  assert.deepEqual(searchTypesFor(FULL, 'contact'), ['contact', 'contact_details', 'contact_notes']);
  assert.deepEqual(searchTypesFor(FULL, 'company'), ['company', 'company_details', 'company_notes']);
  assert.deepEqual(searchTypesFor(FULL, 'deal'), ['deal', 'deal_text', 'note', 'communication']);
  assert.deepEqual(searchTypesFor(NO_DETAILS, 'contact'), ['contact', 'contact_notes']);
  assert.deepEqual(searchTypesFor(NO_DETAILS, 'company'), ['company', 'company_notes']);
  assert.deepEqual(searchTypesFor(NO_NOTES_FILES, 'contact'), ['contact', 'contact_details']);
  assert.deepEqual(searchTypesFor(NO_NOTES_FILES, 'deal'), ['deal', 'deal_text']);
  // без длинных текстов (общий поиск, списки контактов и компаний)
  assert.deepEqual(searchTypesFor(FULL, 'contact', { texts: false }), ['contact', 'contact_details']);
  assert.deepEqual(searchTypesFor(FULL, 'deal', { texts: false }), ['deal']);
  assert.deepEqual(searchTypesFor(FULL, 'task'), [
    'task',
    'deal',
    'contact',
    'contact_details',
    'company',
    'company_details',
  ]);
  assert.deepEqual(searchTypesFor(NO_DETAILS, 'task'), ['task', 'deal', 'contact', 'company']);
  // неверная видимость — только строки записи
  assert.deepEqual(searchTypesFor(null, 'contact'), ['contact']);
  assert.deepEqual(searchTypesFor(null, 'deal'), ['deal', 'deal_text']);
  assert.throws(() => searchTypesFor(FULL, 'lead'), /Неизвестный вид поиска/);
});
