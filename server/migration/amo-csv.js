// Переезд из выгрузки ОМА (CSV): третий источник «Переезда из другой CRM» рядом с ОМА по токену и Битрикс24.
// Зачем: у аккаунта с истёкшей подпиской ОМА отвечает на API ошибкой 402 и не даёт завести интеграцию, а выгрузка
// списка сделок («Сделки → список → ⋯ → Экспорт → CSV») работает и без оплаты (настоящая выгрузка —
// тысячи сделок, полтора десятка воронок, больше мегабайта).
//
// Файл разбирается в потоке переезда (server/migration-worker.js, режим 'csv') и раскладывается в те же папки
// воронок, что пишет выгрузка по API (amo-export.js): pipeline, leads, contacts, companies, notes, users, … (.json).
// Дальше работают общие план, склейка, перенос и сверка без изменений.
//   readAmoCsv(text)                       → модель: воронки с этапами и сделками, сотрудники, пропущенные строки
//   csvOverview(model, fileName)           → обзор для экрана (как fetchOverview у ОМА, source: 'amo_csv')
//   writeCsvPipeline(model, id, dir)       → папка воронки в формате выгрузки ОМА, итог (summary)
//   amoCsvJob({ file, name, pipelines })   → работа потока: обзор, и если заданы воронки — их папки
//
// Номера и карта переноса:
//   - сделка: номер ОМА из колонки «ID» — тот же ключ карты migration_map, что у переезда по API. Повторная загрузка
//     того же файла (и сделка, уже перенесённая по API) не создаёт копию;
//   - воронка и этап: номеров в файле нет, ключ — «amo-csv:<название воронки>» и название этапа строчными. Повторная
//     загрузка доливает в ту же воронку, недостающие этапы добавляются в конец (createPipeline, load-deals.js);
//   - контакт и компания: номер ОМА, если в файле есть его колонка («ID (контакт)»), иначе хеш имени, телефонов и
//     почт (компания — хеш названия). Совпадения с карточками CRM склеивает общее правило (match.js);
//   - сотрудник: хеш имени из «Ответственный» — почты в файле нет, поэтому учётку по нему не завести.
// Колонки ищутся без учёта регистра, пробелов, знака валюты и приписок «(контакт)», «(компания)», «(сделка)».
// Незнакомые колонки разбор не останавливают: их непустые значения идут в одно примечание сделки «Прочие поля из
// выгрузки ОМА», чтобы ничего не потерялось молча. Служебные колонки ОМА (кто и когда правил) не переносятся.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { csvRecords } from '../csv.js';
import { clean, lower } from '../import/sheet.js';
import { noteId } from './bitrix-records.js';
import { FILES_VERSION } from './amo-export.js';

// Предел файла выгрузки: в 16 раз больше пробной выгрузки (1675 сделок — 1,2 МБ), то есть порядка 25 000 сделок.
// Разбор держит весь файл в памяти потока переезда (предел кучи 256 МБ): замер — docs/dev/performance.md
export const CSV_MAX_BYTES = 20 * 1024 * 1024;
export const CSV_TOO_BIG =
  'Файл больше 20 МБ. Выгрузите сделки из ОМА частями, например по воронкам, и загрузите файлы по очереди: повторная загрузка дольёт новое в те же воронки';
export const CSV_SOURCE = 'amo_csv';
// адрес задания из файла: имя файла после приставки (в журнале действий видно, какой файл загружали)
export const CSV_ACCOUNT_PREFIX = 'amo-csv:';
export const isAmoCsv = url => typeof url === 'string' && url.startsWith(CSV_ACCOUNT_PREFIX);
// файл выгрузки в папке задания: стирается вместе с ней (конец, отмена, уборка через 24 часа)
export const csvFile = jobDirPath => path.join(jobDirPath, 'source.csv');

const PIPELINE_DEFAULT = 'Воронка ОМА';
const NAME_MAX = 100;
const NOTE_MAX = 10000;
const WON = new Set(['успешно реализовано', 'успешно', 'closed - won', 'closed won', 'won', 'successfully realized']);
const LOST = new Set(['закрыто и не реализовано', 'не реализовано', 'closed - lost', 'closed lost', 'lost']);
const UNSORTED = new Set(['неразобранное', 'incoming leads', 'unsorted']);

/** Ошибка разбора, понятная человеку: её текст уходит на экран как есть. */
export class AmoCsvError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AmoCsvError';
  }
}

// ── заголовки ──
// приписка сущности в конце названия колонки: «Рабочий телефон (контакт)», «Web (компания)»
const ENTITY_SUFFIX = /\s*\((контакт|контакта|контакты|компания|компании|сделка|сделки|contact|company|lead|deal)\)$/;
const ENTITY_OF = {
  контакт: 'contact',
  контакта: 'contact',
  контакты: 'contact',
  contact: 'contact',
  компания: 'company',
  компании: 'company',
  company: 'company',
  сделка: 'deal',
  сделки: 'deal',
  lead: 'deal',
  deal: 'deal',
};
/** Заголовок колонки → { key, entity }: строчными, без знака валюты, двоеточия, лишних пробелов и приписки сущности. */
export function headerKey(raw) {
  let key = lower(clean(raw))
    .replace(/[₽$€]/g, '')
    .replace(/[\s:*,.;]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  let entity = null;
  const m = ENTITY_SUFFIX.exec(key);
  if (m) {
    entity = ENTITY_OF[m[1]];
    key = key.slice(0, m.index).trim();
  }
  return { key, entity };
}

const list = (...names) => new Set(names);
// роли колонок по названию без приписки; entity — с какой припиской колонка берётся (null — без приписки).
// Порядок важен: первая подходящая роль выигрывает («Имя» без приписки — имя контакта, «Название» — сделки)
const ROLES = [
  { role: 'dealId', names: list('id', 'id сделки', 'номер сделки', 'lead id', 'deal id'), entity: ['deal', null] },
  {
    role: 'dealName',
    names: list('название сделки', 'название', 'сделка', 'имя сделки', 'lead name', 'lead title', 'deal name', 'name'),
    entity: ['deal', null],
  },
  { role: 'price', names: list('бюджет', 'бюджет сделки', 'сумма', 'budget', 'sale', 'price'), entity: ['deal', null] },
  {
    role: 'stage',
    names: list('этап сделки', 'этап', 'статус', 'статус сделки', 'stage', 'status', 'lead status'),
    entity: ['deal', null],
  },
  { role: 'pipeline', names: list('воронка', 'воронка сделки', 'pipeline'), entity: ['deal', null] },
  {
    role: 'owner',
    names: list('ответственный', 'ответственный за сделку', 'responsible', 'responsible user', 'lead owner'),
    entity: ['deal', null],
  },
  {
    role: 'created',
    names: list('дата создания', 'дата создания сделки', 'created', 'created at', 'date created'),
    entity: ['deal', null],
  },
  {
    role: 'updated',
    names: list('дата редактирования', 'дата изменения', 'updated at', 'modified'),
    entity: ['deal', null],
  },
  { role: 'tags', names: list('теги', 'теги сделки', 'tags', 'lead tags'), entity: ['deal', null] },
  { role: 'contactId', names: list('id', 'id контакта'), entity: ['contact'] },
  { role: 'contactId', names: list('id контакта', 'contact id'), entity: [null] },
  {
    role: 'contactName',
    names: list(
      'полное имя контакта',
      'основной контакт',
      'контакт',
      'имя контакта',
      'фио',
      'фио контакта',
      'contact',
      'contact name',
      'contact full name',
      'main contact',
      'full name',
    ),
    entity: ['contact', null],
  },
  { role: 'contactName', names: list('полное имя', 'имя', 'name', 'название'), entity: ['contact'] },
  { role: 'firstName', names: list('имя', 'first name'), entity: [null] },
  { role: 'lastName', names: list('фамилия', 'last name'), entity: ['contact', null] },
  { role: 'position', names: list('должность', 'position', 'job title'), entity: ['contact', null] },
  { role: 'contactOwner', names: list('ответственный за контакт', 'contact responsible'), entity: [null] },
  { role: 'contactOwner', names: list('ответственный'), entity: ['contact'] },
  { role: 'companyId', names: list('id', 'id компании'), entity: ['company'] },
  { role: 'companyId', names: list('id компании', 'company id'), entity: [null] },
  {
    role: 'company',
    names: list('компания', 'название компании', 'компания сделки', 'company', 'company name'),
    entity: ['deal', null],
  },
  { role: 'company', names: list('название', 'название компании', 'name', 'компания'), entity: ['company'] },
  { role: 'contactCompany', names: list('компания контакта', 'contact company'), entity: [null] },
  { role: 'contactCompany', names: list('компания'), entity: ['contact'] },
  { role: 'companyOwner', names: list('ответственный за компанию'), entity: [null] },
  { role: 'companyOwner', names: list('ответственный'), entity: ['company'] },
  { role: 'website', names: list('web', 'сайт', 'website', 'url'), entity: ['company', null] },
  { role: 'address', names: list('адрес', 'address'), entity: ['company', null] },
];
// телефоны и почты: «(компания)» — компании, без приписки и «(контакт)» — контакту
const PHONE =
  /^(рабочий |рабочий прямой |мобильный |домашний |другой |сотовый )?телефон( \d+)?$|^(work |work direct |mobile |home |other |direct )?phone( \d+)?$/;
const MOBILE = /мобильный|сотовый|mobile/;
const EMAIL =
  /^(рабочий |личный |другой )?(email|e-mail)( \d+)?$|^(рабочая |личная |другая )?почта( \d+)?$|^(work |personal |other )?(email|e-mail)( \d+)?$/;
const NOTE = /^(примечание|примечания|note|notes)( \d+)?$/;
// служебные колонки ОМА: кто правил, ближайшая задача — в CRM им места нет, в примечание их тоже не кладём
const SERVICE = new Set([
  'кем создана',
  'кем создан',
  'кем изменена',
  'кем изменен',
  'изменено',
  'изменена',
  'последнее изменение',
  'ближайшая задача',
  'дата ближайшей задачи',
  'закрыта',
  'сделка закрыта',
  'группа',
  'created by',
  'modified by',
  'updated by',
  'closest task',
]);

/** Колонки файла по ролям. → { roles: { role: [номер, …] }, phones: [{ at, mobile, company }], emails, notes, other } */
export function mapColumns(header) {
  const roles = {};
  const phones = [];
  const emails = [];
  const notes = [];
  const other = [];
  header.forEach((raw, at) => {
    const { key, entity } = headerKey(raw);
    if (!key) return;
    const hit = ROLES.find(r => r.names.has(key) && r.entity.includes(entity));
    if (hit) {
      (roles[hit.role] ??= []).push(at);
      return;
    }
    if (PHONE.test(key)) return void phones.push({ at, mobile: MOBILE.test(key), company: entity === 'company' });
    if (EMAIL.test(key)) return void emails.push({ at, company: entity === 'company' });
    if (NOTE.test(key) && entity !== 'contact' && entity !== 'company') return void notes.push(at);
    if (SERVICE.has(key)) return;
    other.push({ at, title: clean(raw) });
  });
  return { roles, phones, emails, notes, other };
}

// ── значения ──
// текст примечания: невидимые символы и апостроф-метка ОМА убираются, переводы строк остаются
const noteText = value =>
  String(value ?? '')
    .replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
    .replace(/^'(?=[+\d@(])/, '');
const cutText = (text, n) =>
  Array.from(String(text ?? ''))
    .slice(0, n)
    .join('');
// бюджет, как в загрузке CSV на доске: пробелы и знак валюты убираются, запятая — десятичная, округление до рубля
export function priceOf(text) {
  const raw = clean(text)
    .replace(/[\s₽$€]/g, '')
    .replace(',', '.');
  const n = Math.round(Number(raw || 0));
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}
// дата ОМА «17.12.2026 14:05:00» или «2026-12-17 14:05» (время московское, UTC+3) → unix-секунды, иначе null
export function unixOf(text) {
  const v = clean(text);
  const ru = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  const parts = ru ? [ru[3], ru[2], ru[1], ru[4], ru[5], ru[6]] : iso ? iso.slice(1) : null;
  if (!parts) return null;
  const [y, mo, d, h, mi, s] = parts.map(x => Number(x ?? 0));
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  return Math.floor(Date.UTC(y, mo - 1, d, h - 3, mi, s) / 1000);
}
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20);
// у контакта есть телефон или почта: по ним его и узнают, компания в ключ не идёт; без них тёзки из разных компаний
// остаются разными людьми
const hasKeys = (phones, emails) => phones.length > 0 || emails.length > 0;
// значения ячейки с несколькими телефонами или почтами: «+7 900 …, +7 901 …»
const splitValues = text =>
  String(text ?? '')
    .split(/[,;\n]+/)
    .map(clean)
    .filter(Boolean);

/** Байты файла → текст: UTF-8 (с меткой порядка байт или без), а не UTF-8 — Windows-1251 (старый Excel). */
export function decodeCsv(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1251').decode(bytes);
  }
}

/** Текст выгрузки → модель. Ошибка разбора, понятная человеку, — AmoCsvError. */
export function readAmoCsv(text) {
  // строки по одной: вся таблица в памяти не копится (замер — docs/dev/performance.md)
  const records = csvRecords(text);
  const next = () => {
    try {
      return records.next();
    } catch (error) {
      throw new AmoCsvError(`Файл не похож на CSV: ${error.message}`);
    }
  };
  const head = next();
  if (head.done) throw new AmoCsvError('Файл пустой');
  const cols = mapColumns(head.value);
  const one = role => cols.roles[role]?.[0] ?? -1;
  if (one('dealId') < 0)
    throw new AmoCsvError(
      'В файле нет колонки «ID» с номером сделки. Выгрузите сделки из ОМА заново: «Сделки → список → ⋯ → Экспорт → CSV»',
    );
  if (one('dealName') < 0) throw new AmoCsvError('В файле нет колонки «Название сделки»');
  const at = (row, i) => (i < 0 ? '' : clean(row[i]));
  const first = (row, role) => {
    for (const i of cols.roles[role] ?? []) {
      const v = at(row, i);
      if (v) return v;
    }
    return '';
  };

  const pipelines = new Map(); // ключ воронки → { key, name, stages: Map, deals: [] }
  const users = new Map(); // имя строчными → { id, name, email }
  const seenIds = new Set();
  const skipped = { noId: 0, duplicateId: 0 };
  const userOf = name => {
    const v = cutText(clean(name), 120);
    if (!v) return null;
    const k = lower(v);
    if (!users.has(k)) users.set(k, { id: `csv-user-${hash('user', k)}`, name: v, email: '' });
    return users.get(k).id;
  };
  const companyKey = name => `csv-company-${hash('company', lower(name))}`;

  let rows = 0;
  for (let r = next(); !r.done; r = next()) {
    const row = r.value;
    rows++;
    const idText = at(row, one('dealId')).replace(/^#/, '');
    if (!/^\d{1,18}$/.test(idText) || /^0+$/.test(idText)) {
      skipped.noId++;
      continue;
    }
    const dealId = String(BigInt(idText));
    if (seenIds.has(dealId)) {
      skipped.duplicateId++;
      continue;
    }
    seenIds.add(dealId);

    const pipeName = cutText(first(row, 'pipeline') || PIPELINE_DEFAULT, NAME_MAX);
    const pipeKey = lower(pipeName);
    if (!pipelines.has(pipeKey)) pipelines.set(pipeKey, { key: pipeKey, name: pipeName, stages: new Map(), deals: [] });
    const pipe = pipelines.get(pipeKey);
    const stageName = cutText(first(row, 'stage'), NAME_MAX);
    const stageKey = stageName ? lower(stageName) : null;
    if (stageKey && !pipe.stages.has(stageKey)) pipe.stages.set(stageKey, { id: stageKey, name: stageName });

    const created = unixOf(first(row, 'created'));
    const updated = unixOf(first(row, 'updated')) ?? created;
    const owner = userOf(first(row, 'owner'));

    // компании сделки и контакта: номер ОМА из колонки (только у компании сделки), иначе хеш названия
    const companyName = cutText(first(row, 'company'), 255);
    const contactCompanyName = cutText(first(row, 'contactCompany'), 255) || companyName;
    const dealCompanyName = companyName || contactCompanyName;
    const companyIdText = first(row, 'companyId');
    const dealCompanyId = !dealCompanyName
      ? null
      : companyName && /^\d{1,18}$/.test(companyIdText)
        ? companyIdText
        : companyKey(dealCompanyName);
    const contactCompanyId = !contactCompanyName
      ? null
      : lower(contactCompanyName) === lower(dealCompanyName)
        ? dealCompanyId
        : companyKey(contactCompanyName);
    const companyPhones = cols.phones.filter(p => p.company).flatMap(p => splitValues(row[p.at]));
    const companyEmails = cols.emails.filter(e => e.company).flatMap(e => splitValues(row[e.at]));
    const website = first(row, 'website');
    const address = first(row, 'address');
    const companies = [];
    if (dealCompanyId)
      companies.push({
        id: dealCompanyId,
        name: dealCompanyName,
        responsible_user_id: userOf(first(row, 'companyOwner')) ?? owner,
        created_at: created,
        custom_fields_values: [
          ...(companyPhones.length ? [{ field_code: 'PHONE', values: companyPhones.map(value => ({ value })) }] : []),
          ...(companyEmails.length ? [{ field_code: 'EMAIL', values: companyEmails.map(value => ({ value })) }] : []),
          ...(website ? [{ field_code: 'WEB', values: [{ value: website }] }] : []),
          ...(address ? [{ field_code: 'ADDRESS', values: [{ value: address }] }] : []),
        ],
      });
    if (contactCompanyId && contactCompanyId !== dealCompanyId)
      companies.push({
        id: contactCompanyId,
        name: contactCompanyName,
        responsible_user_id: owner,
        created_at: created,
        custom_fields_values: [],
      });

    // контакт: имя, телефоны (мобильные отмечены MOB: им достаётся поле «Мобильный»), почты, должность
    const phones = cols.phones
      .filter(p => !p.company)
      .flatMap(p => splitValues(row[p.at]).map(value => ({ value, enum_code: p.mobile ? 'MOB' : 'WORK' })));
    const emails = cols.emails.filter(e => !e.company).flatMap(e => splitValues(row[e.at]).map(value => ({ value })));
    const position = first(row, 'position');
    const contactName = cutText(
      first(row, 'contactName') || [first(row, 'firstName'), first(row, 'lastName')].filter(Boolean).join(' '),
      255,
    );
    let contact = null;
    if (contactName || phones.length || emails.length) {
      const contactIdText = first(row, 'contactId');
      const id = /^\d{1,18}$/.test(contactIdText)
        ? contactIdText
        : `csv-contact-${hash(
            'contact',
            lower(contactName),
            phones.map(p => p.value.replace(/\D/g, '')).sort(),
            emails.map(e => lower(e.value)).sort(),
            hasKeys(phones, emails) ? '' : lower(contactCompanyName),
          )}`;
      contact = {
        id,
        name: contactName,
        responsible_user_id: userOf(first(row, 'contactOwner')) ?? owner,
        created_at: created,
        custom_fields_values: [
          ...(phones.length ? [{ field_code: 'PHONE', values: phones }] : []),
          ...(emails.length ? [{ field_code: 'EMAIL', values: emails }] : []),
          ...(position ? [{ field_code: 'POSITION', values: [{ value: position }] }] : []),
        ],
        _embedded: { companies: contactCompanyId ? [{ id: contactCompanyId }] : [] },
      };
    }

    // примечания: колонки «Примечание…» — каждая своим, незнакомые колонки — одним «Прочие поля из выгрузки ОМА».
    // Номер примечания — хеш номера сделки и колонки: повторная загрузка его узнаёт по карте и второй раз не пишет
    const notes = [];
    for (const i of cols.notes) {
      const text = cutText(noteText(row[i]), NOTE_MAX);
      if (text) notes.push({ id: noteId('amo-csv', dealId, 'note', i), text });
    }
    const rest = cols.other
      .map(({ at: i, title }) => [title, noteText(row[i])])
      .filter(([, v]) => v)
      .map(([title, v]) => `${title}: ${v}`);
    if (rest.length)
      notes.push({
        id: noteId('amo-csv', dealId, 'other'),
        text: cutText(`Прочие поля из выгрузки ОМА\n${rest.join('\n')}`, NOTE_MAX),
      });

    const tags = splitValues(first(row, 'tags')).map(name => ({ name: cutText(name, 100) }));
    pipe.deals.push({
      lead: {
        id: dealId,
        name: cutText(at(row, one('dealName')), 255) || `Сделка ${dealId}`,
        price: priceOf(first(row, 'price')),
        status_id: stageKey,
        responsible_user_id: owner,
        created_at: created,
        updated_at: updated,
        custom_fields_values: [],
        _embedded: {
          tags,
          contacts: contact ? [{ id: contact.id, is_main: true }] : [],
          companies: dealCompanyId ? [{ id: dealCompanyId }] : [],
        },
      },
      contact,
      companies,
      notes,
    });
  }
  if (!rows) throw new AmoCsvError('В файле нет строк со сделками: нужен заголовок и хотя бы одна строка');
  if (!pipelines.size)
    throw new AmoCsvError(
      skipped.noId
        ? `Ни у одной строки нет номера сделки в колонке «ID» (строк без номера: ${skipped.noId})`
        : 'В файле нет сделок',
    );
  // воронки по порядку первого появления, номера 1, 2, … — только для экрана и папок задания
  const ordered = [...pipelines.values()].map((p, i) => ({ ...p, id: i + 1 }));
  return { pipelines: ordered, users: [...users.values()], skipped };
}

// этапы воронки: «Неразобранное» первым, рабочие по порядку появления, затем «успешно» и «закрыто». Закрывающих
// этапов нет в файле — заводятся пустыми, как у новой воронки CRM: в воронке CRM они нужны всегда
function stagesOf(pipe) {
  const all = [...pipe.stages.values()].map(s => ({
    ...s,
    kind: WON.has(s.id) ? 'won' : LOST.has(s.id) ? 'lost' : 'active',
  }));
  const rank = s => (UNSORTED.has(s.id) ? 0 : s.kind === 'active' ? 1 : s.kind === 'won' ? 2 : 3);
  const out = all
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i)
    .map(({ s }) => s);
  if (!out.some(s => s.kind === 'active')) out.unshift({ id: 'новая', name: 'Новая', kind: 'active' });
  if (!out.some(s => s.kind === 'won'))
    out.push({ id: 'успешно реализовано', name: 'Успешно реализовано', kind: 'won' });
  if (!out.some(s => s.kind === 'lost'))
    out.push({ id: 'закрыто и не реализовано', name: 'Закрыто и не реализовано', kind: 'lost' });
  const colors = { won: '#a9ddb1', lost: '#e5e7eb', active: '#dce7fb' };
  return out.map((s, i) => ({ id: s.id, name: s.name, sort: i + 1, kind: s.kind, color: colors[s.kind] }));
}

/** Обзор для экрана: воронки с числом сделок, сотрудники, пропущенные строки. */
export function csvOverview(model, fileName) {
  return {
    source: CSV_SOURCE,
    account: { name: fileName },
    pipelines: model.pipelines.map(p => ({ id: p.id, name: p.name, archived: false, deals: p.deals.length })),
    users: model.users,
    deals: model.pipelines.reduce((sum, p) => sum + p.deals.length, 0),
    skipped: model.skipped,
  };
}

const writeJson = (dir, name, data) => {
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
};
// контакт или компания в нескольких сделках — одна запись, первая встреченная
const uniqueBy = items => {
  const out = new Map();
  for (const x of items) if (!out.has(x.id)) out.set(x.id, x);
  return [...out.values()];
};

/** Папка воронки в формате выгрузки ОМА (amo-export.js): её читают план, перенос и сверка. → summary */
export function writeCsvPipeline(model, pipelineId, dir) {
  const pipe = model.pipelines.find(p => p.id === Number(pipelineId));
  if (!pipe) throw new AmoCsvError(`Воронки #${pipelineId} нет в файле`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const leads = pipe.deals.map(d => d.lead);
  const contacts = uniqueBy(pipe.deals.flatMap(d => (d.contact ? [d.contact] : [])));
  const companies = uniqueBy(pipe.deals.flatMap(d => d.companies));
  const notes = {
    leads: pipe.deals.flatMap(d =>
      d.notes.map(n => ({
        id: n.id,
        entity_id: d.lead.id,
        note_type: 'common',
        created_at: d.lead.created_at,
        created_by: null,
        params: { text: n.text },
      })),
    ),
    contacts: [],
    companies: [],
  };
  const owners = new Set([...leads, ...contacts, ...companies].map(x => x.responsible_user_id).filter(Boolean));
  writeJson(dir, 'account', { task_types: [], drive_url: null });
  writeJson(
    dir,
    'users',
    model.users.filter(u => owners.has(u.id)),
  );
  writeJson(dir, 'custom_fields', { leads: [], contacts: [], companies: [] });
  writeJson(dir, 'pipeline', {
    id: `${CSV_ACCOUNT_PREFIX}${pipe.key}`,
    name: pipe.name,
    _embedded: { statuses: stagesOf(pipe) },
  });
  writeJson(dir, 'leads', leads);
  writeJson(dir, 'contacts', contacts);
  writeJson(dir, 'companies', companies);
  writeJson(dir, 'notes', notes);
  writeJson(dir, 'tasks', []);
  writeJson(dir, 'events', []);
  writeJson(dir, 'files_failed', []);
  writeJson(dir, 'files_retry', []);
  const summary = {
    pipeline_id: pipe.id,
    source: CSV_SOURCE,
    exported_at: new Date().toISOString().slice(0, 19),
    leads: leads.length,
    contacts: contacts.length,
    companies: companies.length,
    notes: { leads: notes.leads.length, contacts: 0, companies: 0 },
    tasks: 0,
    events: 0,
    files: 0,
    files_failed: 0,
    files_retry: 0,
    files_soft: 0,
    files_version: FILES_VERSION,
    custom_fields: { leads: 0, contacts: 0, companies: 0 },
  };
  writeJson(dir, 'summary', summary);
  return summary;
}

/** Работа потока: файл → обзор; заданы воронки [{ id, key, dir }] — ещё и их папки. → { overview, summaries? } */
export function amoCsvJob({ file, name = 'выгрузка.csv', pipelines = null }) {
  if (fs.statSync(file).size > CSV_MAX_BYTES) throw new AmoCsvError(CSV_TOO_BIG);
  const model = readAmoCsv(decodeCsv(fs.readFileSync(file)));
  const overview = csvOverview(model, name);
  if (!pipelines) return { overview };
  const summaries = {};
  for (const p of pipelines) summaries[p.key] = writeCsvPipeline(model, p.id, p.dir);
  return { overview, summaries };
}
