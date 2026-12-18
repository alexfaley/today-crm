// today CRM: что роли не видно в ответе. Единственное место скрытия
// полей: маршруты и модули выборки отдают строки через present / presentAll, своих условий не держат.
//   see.contactDetails — телефоны и почты контакта, компании и заявки, свои поля-мессенджеры (hiddenFields); в свободном
//     тексте (история, журнал, примечания, переписка, задачи) телефоны и почты заменяются словом «скрыто»;
//   see.files — вложения: списки пусты;
//   see.notes — примечания, переписка, история, поле «Примечание» контакта и компании и пункты чек-листа задачи пусты;
//   guest — гостю почты сотрудников не отдаются нигде (вид 'user').
// Адреса записи звонка и вложений у сервиса (вид 'communication') не отдаются никому, при любой видимости.
// Ключи ответа остаются (браузер не ломается), меняются значения. Полная видимость — тот же объект без копии:
// нынешние сотрудники получают ответ байт в байт как раньше, и список не копируется построчно.
// Неверная видимость (нет доступа, испорченный объект) — закрыто: скрыто всё, что скрывается.
import { visibilityOf, visValid } from './policy.js';
import { HIDDEN, MESSENGER_FIELD, maskDetails } from '../../src/contact-details.js';
import { parseJsonList } from '../../src/json.js';
import { threadKey } from '../comms/thread-key.js';
import { mailView } from '../comms/mail-view.js';

// почты и телефоны в тексте → «скрыто» (maskDetails): правило лежит в src/contact-details.js — его же берёт поисковый
// индекс (server/search-index.js, имя записи в строке без контактных данных)
export { maskDetails };

// --- свободный текст ---

// событие истории или журнала без контактных данных: правка поля-мессенджера — без значений (ник «@nick» и «t.me/nick»
// маской не ловятся), остальное — maskDetails. Формы записи: «Поле «Telegram»: — → @nick» (карточка) и «Поле «Telegram»
// через API («ключ»): — → @nick» (api-v4-write.js). Всё после первого двоеточия отбрасывается; «через API («ключ»)»
// остаётся, только если записано целиком (в имени ключа нет двоеточия)
const FIELD_EVENT = /^Поле «([^»]+)»([^:]*):/;
const BY_API = /^ через API \(«[^»]*»\)$/;
function maskEvent(text) {
  if (typeof text !== 'string') return text;
  const field = FIELD_EVENT.exec(text);
  if (field && MESSENGER_FIELD.test(field[1]))
    return `Поле «${field[1]}» изменено${BY_API.test(field[2]) ? field[2] : ''}`;
  return maskDetails(text);
}

// имя записи: контакт, заведённый без имени, называется телефоном или почтой (быстрая сделка, принятие заявки) —
// без контактных данных такое имя скрыто; обычные имена maskDetails не меняет
const NAME_KEYS = {
  entity: ['name', 'first_name', 'last_name', 'company_name'],
  // match_contact — связанный контакт, по которому сделка нашлась в поиске
  deal: ['contact_name', 'contact_names', 'company_name', 'match_contact'],
  // name — название задачи в списке корзины (t.title name, /api/trash/tasks)
  task: ['contact_name', 'deal_contact_name', 'company_name', 'deal_company_name', 'name'],
  // заявка без названия называется телефоном (форма, API), заявитель без имени — тоже
  lead: ['title', 'contact_name', 'company_name'],
  // название записи в журнале и в списке файлов: контакт без имени — его телефон или почта
  record: ['entity_name'],
};
function maskNames(out, keys) {
  for (const key of keys) if (has(out, key)) out[key] = maskDetails(out[key]);
}

// --- правила видимости, разобранные раз на объект видимости ---

const rulesCache = new WeakMap();
const CLOSED = Object.freeze({ full: false, details: false, files: false, notes: false, fields: 'all', guest: true });
function rulesOf(vis) {
  if (!visValid(vis) || !vis.see || typeof vis.see !== 'object') return CLOSED;
  let rules = rulesCache.get(vis);
  if (rules) return rules;
  const see = vis.see;
  const details = see.contactDetails === true,
    files = see.files === true,
    notes = see.notes === true;
  // скрытые свои поля: неизвестен список — скрыты все свои поля контакта и компании
  const list = Array.isArray(vis.hiddenFields) ? vis.hiddenFields : null;
  const fields = list === null ? 'all' : list.length ? new Set(list.map(String)) : null;
  // гостю ответ всегда проходит разбор: почты сотрудников (вид 'user') убираются и при всех правах see
  const guest = vis.guest === true;
  rules = Object.freeze({
    full: details && files && notes && fields === null && !guest,
    details,
    files,
    notes,
    fields,
    guest,
  });
  rulesCache.set(vis, rules);
  return rules;
}

// --- по видам ---

// пункт чек-листа задачи — часть задачи из see.notes («примечания, задачи, история»): без него
// пунктов нет. Сами задачи без see.notes роль видит только назначенные ей (taskSqlFor) — с текстом, но без пунктов
const NOTE_KINDS = new Set(['activity', 'note', 'communication', 'journal', 'checklist']);
const mask = (rules, text) => (rules.details ? text : maskDetails(text));
const has = (row, key) => Object.hasOwn(row, key);

// вложения строки (примечание, переписка, задача): без see.files — пусто
function hideRowFiles(rules, out) {
  if (rules.files) return;
  if (has(out, 'attachments')) out.attachments = [];
  if (has(out, 'attachments_json')) out.attachments_json = '[]';
}

// адрес записи звонка и адреса вложений у сервиса (часто с токеном) браузеру не уходят ни при какой видимости (план
// «Звонки, переписка и почта»): вместо recording_url — has_recording, вместо external_files_json — список
// external_files [{ n, name, mime, size }], n — номер для GET /api/communications/:id/files/:n. Без see.files список
// пуст, без see.contact_details в имени файла телефоны и почты — «скрыто»
const textOf = value => (typeof value === 'string' ? value : '');
function commsAddresses(rules, out) {
  if (has(out, 'recording_url')) {
    out.has_recording = !!out.recording_url;
    delete out.recording_url;
  }
  if (has(out, 'external_files_json')) {
    const files = rules.files ? parseJsonList(out.external_files_json) : [];
    out.external_files = files.map((file, n) => ({
      n,
      name: mask(rules, textOf(file?.name)),
      mime: textOf(file?.mime),
      size: Number.isSafeInteger(file?.size) ? file.size : null,
    }));
    delete out.external_files_json;
  }
  // письмо: поля письма — mail { from, to, cc } с адресами { name, address }, без контактных данных адрес
  // «скрыто»; номера писем и цепочки (Message-ID с именами серверов) браузеру не нужны
  if (has(out, 'meta_json')) {
    out.mail = out.kind === 'email' ? mailView(out.meta_json, !rules.details, HIDDEN) : null;
    delete out.meta_json;
  }
  if (has(out, 'thread_key')) delete out.thread_key;
}

// ключ разговора у сообщения мессенджера (server/comms/thread-key.js): столбец conv_key строки), у строки без столбца — HMAC до того, как собеседник станет «скрыто», — два скрытых собеседника
// остаются двумя разговорами. Сам столбец наружу не уходит: ключ — только полем thread
const needsThread = row =>
  !!row &&
  (has(row, 'conv_key') ||
    (row.kind === 'message' && !has(row, 'thread') && row.integration_id != null && !!row.channel && !!row.peer));
// у письма подключения ключ разговора — ящик (вкладка «Почта» окна чата), он только в столбце
const convKinds = new Set(['message', 'email']);
function commsThread(out) {
  if (!needsThread(out)) return;
  const stored = has(out, 'conv_key');
  const key =
    !convKinds.has(out.kind) || out.integration_id == null || has(out, 'thread')
      ? null
      : stored
        ? out.conv_key
        : out.kind === 'message'
          ? threadKey(out.integration_id, out.channel, out.peer)
          : null;
  if (stored) delete out.conv_key;
  if (key) out.thread = key;
}

// полная видимость: строка как есть (тот же объект), кроме переписки с адресами сервиса или без ключа разговора —
// своя строка или лента в карточке сделки
const hasAddresses = row =>
  !!row && (has(row, 'recording_url') || has(row, 'external_files_json') || has(row, 'meta_json'));
const commsToFix = row => hasAddresses(row) || needsThread(row);
function fullView(vis, kind, row, own) {
  if (kind === 'communication' && commsToFix(row)) {
    const out = own ? row : copyOf(row);
    commsThread(out);
    commsAddresses(rulesOf(vis), out);
    return out;
  }
  if (kind === 'deal' && Array.isArray(row.communications) && row.communications.some(commsToFix)) {
    const out = own ? row : copyOf(row);
    out.communications = presentAllWith(vis, 'communication', row.communications);
    return out;
  }
  return row;
}

// вложенный список строк одного вида (ключ остаётся)
function nested(rules, vis, out, key, kind) {
  if (Array.isArray(out[key])) out[key] = presentAllWith(vis, kind, out[key]);
}
// история записи: без see.notes и общее число — 0
function history(rules, vis, out) {
  nested(rules, vis, out, 'activity', 'activity');
  if (!rules.notes && has(out, 'activity_total')) out.activity_total = 0;
}

// свои поля: список карточки (custom_fields: [{ id, value }]), столбец списка (custom_values: {id: value} или JSON)
// и сравнение дублей (custom: {id: value})
const fieldHidden = (rules, id) => rules.fields === 'all' || (rules.fields !== null && rules.fields.has(String(id)));
function hideFields(rules, out) {
  if (rules.fields === null) return;
  if (Array.isArray(out.custom_fields))
    out.custom_fields = out.custom_fields.map(field =>
      field && fieldHidden(rules, field.id) ? { ...field, value: '' } : field,
    );
  if (out.custom && typeof out.custom === 'object' && !Array.isArray(out.custom))
    out.custom = Object.fromEntries(Object.entries(out.custom).filter(([id]) => !fieldHidden(rules, id)));
  if (has(out, 'custom_values')) {
    const raw = out.custom_values,
      text = typeof raw === 'string';
    let values = raw;
    if (text) {
      try {
        values = JSON.parse(raw);
      } catch {
        values = {};
      }
    }
    if (values && typeof values === 'object') {
      const kept = Object.fromEntries(Object.entries(values).filter(([id]) => !fieldHidden(rules, id)));
      out.custom_values = text ? JSON.stringify(kept) : kept;
    }
  }
}

// контакт и компания: телефоны, почта, мессенджеры, поле «Примечание», вложенные списки карточки
function entity(rules, vis, out) {
  if (!rules.details) {
    for (const key of ['phone', 'work_phone', 'email', 'email2', 'email3']) if (has(out, key)) out[key] = '';
    maskNames(out, NAME_KEYS.entity);
  }
  if (!rules.notes && has(out, 'notes')) out.notes = '';
  // значки окна чата на карточке контакта: новые и сделки переписки — часть переписки
  if (!rules.notes && has(out, 'comms_chat')) out.comms_chat = null;
  if (!rules.details && rules.notes && typeof out.notes === 'string') out.notes = maskDetails(out.notes);
  hideFields(rules, out);
  nested(rules, vis, out, 'contacts', 'contact');
  nested(rules, vis, out, 'deals', 'deal');
  nested(rules, vis, out, 'tasks', 'task');
  history(rules, vis, out);
  nested(rules, vis, out, 'timeline_notes', 'note');
  nested(rules, vis, out, 'attachments', 'attachment');
}

const KINDS = {
  // вложение: без see.files строки нет (presentWith); в списке «Файлы» — название записи
  attachment(rules, _vis, out) {
    if (!rules.details) maskNames(out, NAME_KEYS.record);
  },
  // сделка: карточка (GET /api/deals/:id) и строка списка или доски (dealSelect)
  deal(rules, vis, out) {
    if (!rules.details) {
      for (const key of ['company_phone', 'company_email']) if (has(out, key)) out[key] = '';
      maskNames(out, NAME_KEYS.deal);
    }
    // последняя переписка в строке списка — часть переписки (see.notes)
    if (has(out, 'last_communication_text'))
      out.last_communication_text = rules.notes ? mask(rules, out.last_communication_text) : '';
    if (!rules.notes && has(out, 'last_communication_kind')) out.last_communication_kind = null;
    // новые входящие на карточке воронки (окно чата) — тоже часть переписки
    if (!rules.notes && has(out, 'comms_unseen')) out.comms_unseen = null;
    nested(rules, vis, out, 'contacts', 'contact');
    nested(rules, vis, out, 'notes', 'note');
    nested(rules, vis, out, 'communications', 'communication');
    history(rules, vis, out);
    nested(rules, vis, out, 'tasks', 'task');
    nested(rules, vis, out, 'attachments', 'attachment');
  },
  contact: entity,
  company: entity,
  // задача: какие задачи видны, решает политика (taskSqlFor); здесь — телефон контакта и текст
  task(rules, _vis, out) {
    if (!rules.details) {
      if (has(out, 'contact_phone')) out.contact_phone = '';
      for (const key of ['title', 'completion_result']) if (has(out, key)) out[key] = maskDetails(out[key]);
      maskNames(out, NAME_KEYS.task);
    }
    // счётчик чек-листа «2/5» — тоже часть пунктов: без see.notes 0 из 0
    if (!rules.notes) for (const key of ['checklist_total', 'checklist_done']) if (has(out, key)) out[key] = 0;
    hideRowFiles(rules, out);
  },
  // пункт чек-листа: без see.notes строки нет (NOTE_KINDS), без see.contact_details — телефоны и почты в тексте
  checklist(rules, _vis, out) {
    if (!rules.details && has(out, 'text')) out.text = maskDetails(out.text);
  },
  // заявка «Входящих»: телефон и почта, ключ собеседника заявки из звонка (peer_key: тот же телефон или имя
  // в мессенджере), текст сообщения, имена-телефоны
  lead(rules, _vis, out) {
    if (rules.details) return;
    for (const key of ['phone', 'email', 'peer_key']) if (has(out, key)) out[key] = '';
    if (has(out, 'message')) out.message = maskDetails(out.message);
    maskNames(out, NAME_KEYS.lead);
  },
  activity(rules, _vis, out) {
    if (!rules.details && has(out, 'event')) out.event = maskEvent(out.event);
  },
  journal(rules, _vis, out) {
    if (rules.details) return;
    if (has(out, 'event')) out.event = maskEvent(out.event);
    maskNames(out, NAME_KEYS.record);
  },
  note(rules, _vis, out) {
    if (has(out, 'body')) out.body = mask(rules, out.body);
    hideRowFiles(rules, out);
  },
  // звонок, письмо, сообщение: собеседник (peer — телефон или имя в мессенджере) и текст ошибки отправки — как
  // контактные данные; ключ разговора — commsThread, до скрытия собеседника; адреса сервиса — commsAddresses
  communication(rules, _vis, out) {
    commsThread(out);
    for (const key of ['subject', 'body', 'error_text', 'thread_subject'])
      if (has(out, key)) out[key] = mask(rules, out[key]);
    if (!rules.details && has(out, 'peer') && out.peer) out.peer = HIDDEN;
    hideRowFiles(rules, out);
    commsAddresses(rules, out);
  },
  // сотрудник в ответе (справочник, ответственный, автор): гостю — без почты, ключа email нет
  user(rules, _vis, out) {
    if (rules.guest) delete out.email;
  },
};

// копия строки. Строки better-sqlite3 копируются перебором ключей втрое быстрее, чем { ...row } (~0,6 мкс против
// ~2 мкс на строку задачи: 3 000 строк списка — 2 мс вместо 6)
const copyOf = row => {
  const out = {};
  for (const key in row) if (key !== '__proto__') out[key] = row[key];
  return out;
};

function shape(vis, kind, row, own) {
  if (!Object.hasOwn(KINDS, kind)) throw new Error('Неизвестный вид записи: ' + kind);
  const rules = rulesOf(vis);
  if (!row || typeof row !== 'object') return row;
  if (rules.full) return fullView(vis, kind, row, own);
  if (NOTE_KINDS.has(kind) && !rules.notes) return null;
  // вложение: при see.files скрывать нечего, кроме имени-телефона записи (список «Файлы»)
  if (kind === 'attachment' && (!rules.files || rules.details)) return rules.files ? row : null;
  const out = own ? row : copyOf(row);
  KINDS[kind](rules, vis, out);
  return out;
}

// строка вида kind без того, что роли не видно. null — строку целиком не показывать (примечание без see.notes,
// вложение без see.files). Полная видимость — тот же объект
export const presentWith = (vis, kind, row) => shape(vis, kind, row, false);

// то же для строки, которую вызывающий больше нигде не держит (выгрузка CSV: строка из базы уходит в файл и
// забывается): правится на месте, без копии. Копия — половина цены present: 200 000 строк сделок — 125 мс вместо 60
export const presentOwnWith = (vis, kind, row) => shape(vis, kind, row, true);

// список строк: полная видимость — тот же массив; null выброшены. Чистая, как presentWith: её зовут потоки поиска
// и отчётов («Мой день», журнал) с видимостью, полученной готовой
export function presentAllWith(vis, kind, rows) {
  // переписку с адресами сервиса разбираем и при полной видимости (commsAddresses)
  if (rulesOf(vis).full && (kind !== 'communication' || !rows.some(hasAddresses))) return rows;
  const out = [];
  for (const row of rows) {
    const shown = presentWith(vis, kind, row);
    if (shown !== null) out.push(shown);
  }
  return out;
}

export const present = (req, kind, row) => presentWith(visibilityOf(req), kind, row);
export const presentAll = (req, kind, rows) => presentAllWith(visibilityOf(req), kind, rows);

// страница { items, total } (история …/activity): строки вида скрыты целиком — пусто и общее число 0
export function presentPage(vis, kind, page) {
  const rules = rulesOf(vis);
  // переписка с адресами сервиса — и при полной видимости (commsAddresses)
  if (rules.full && (kind !== 'communication' || !page.items.some(hasAddresses))) return page;
  if ((NOTE_KINDS.has(kind) && !rules.notes) || (kind === 'attachment' && !rules.files)) return { items: [], total: 0 };
  return { items: presentAllWith(vis, kind, page.items), total: page.total };
}

// --- правка ---

// правка пунктов чек-листа задачи и постановка задачи с пунктами: только тем, кто пункты видит (see.notes). Иначе
// роль писала бы вслепую в то, чего ей не показывают: новый пункт — 403, пункт по номеру — как несуществующий (404)
export const mayWriteChecklist = req => rulesOf(visibilityOf(req)).notes;

const HIDDEN_KEYS = {
  contact: ['phone', 'work_phone', 'email', 'email2', 'email3'],
  company: ['phone', 'work_phone', 'email', 'email2', 'email3'],
};
const PARTS = ['first_name', 'last_name'];
// копия тела правки контакта или компании без скрытых от роли полей: прежние значения в базе остаются.
// old — запись до правки: имя, которое роль получила как «скрыто» (имя-телефон), и вернулось в теле тем же «скрыто»,
// не записывается. Если имя прислали частями и одну часть выбросили, она берётся из записи: иначе пустая часть
// стёрла бы имя. Полная видимость — то же тело
export function dropHiddenWith(vis, kind, body, old = null) {
  if (!Object.hasOwn(HIDDEN_KEYS, kind)) throw new Error('Неизвестный вид записи: ' + kind);
  const rules = rulesOf(vis);
  if (rules.full || !body || typeof body !== 'object') return body;
  const out = { ...body };
  if (!rules.details) {
    for (const key of HIDDEN_KEYS[kind]) delete out[key];
    if (old && typeof old === 'object') {
      const dropped = [];
      for (const key of ['name', ...PARTS]) {
        const shown = maskDetails(old[key]);
        if (Object.hasOwn(out, key) && shown !== old[key] && out[key] === shown) {
          delete out[key];
          dropped.push(key);
        }
      }
      if (PARTS.some(key => Object.hasOwn(out, key)))
        for (const key of PARTS) if (dropped.includes(key)) out[key] = old[key];
    }
  }
  if (!rules.notes) delete out.notes;
  return out;
}
export const dropHidden = (req, kind, body, old) => dropHiddenWith(visibilityOf(req), kind, body, old);

// свободный текст, который роль без see.contactDetails получила с «скрыто» вместо телефонов и почт (поле «Примечание»
// контакта и компании, название и результат задачи, пункт чек-листа), при правке не должен затереть скрытое:
// - вернулся тот же показанный текст (с точностью до пробелов по краям) — правки нет, остаётся прежний;
// - текст изменён, но слово «скрыто» в нём осталось — отказ (409 HIDDEN_TEXT_ERROR): склеить правку со скрытым
//   нельзя, а записать как есть — значит молча стереть номер;
// - в тексте «скрыто» больше нет — роль переписала текст целиком и убрала скрытое сама, видя, что убирает: пишется.
// В прежнем тексте нечего скрывать или роль видит контактные данные — пишется присланное. → { ok, text }
export const HIDDEN_TEXT_ERROR = 'В тексте есть скрытые контактные данные — правка недоступна';
export function keepHiddenTextWith(vis, oldText, newText) {
  if (rulesOf(vis).details || typeof oldText !== 'string' || typeof newText !== 'string')
    return { ok: true, text: newText };
  const shown = maskDetails(oldText);
  if (shown === oldText) return { ok: true, text: newText };
  if (newText.trim() === shown.trim()) return { ok: true, text: oldText };
  if (newText.includes(HIDDEN)) return { ok: false, text: oldText };
  return { ok: true, text: newText };
}
export const keepHiddenText = (req, oldText, newText) => keepHiddenTextWith(visibilityOf(req), oldText, newText);

// --- дубли ---

const NO_KEYS = Object.freeze([]),
  DETAIL_KEYS = Object.freeze(['phone', 'email']);
// ключи сравнения дублей, которые роли не видны: без see.contactDetails записи не сводятся в группу и не предлагаются
// похожими по телефону и почте — иначе группа подтверждала бы, что у двух записей один (скрытый) номер
export const hiddenDuplicateKeys = req => (rulesOf(visibilityOf(req)).details ? NO_KEYS : DETAIL_KEYS);

// правка своего поля контакта или компании (PUT …/values): false — пропустить, прежнее значение остаётся.
// Скрытое от роли поле с непустым значением не перезаписывается; пустое — заполняется (так браузер ставит свои поля
// сразу после создания записи: создание принимается). Ответ при скрытом поле — без значения (fieldHiddenFor)
export function mayWriteField(req, fieldId, previous) {
  const rules = rulesOf(visibilityOf(req));
  if (rules.full || !fieldHidden(rules, fieldId)) return true;
  return previous === '' || previous == null;
}
export const fieldHiddenFor = (req, fieldId) => {
  const rules = rulesOf(visibilityOf(req));
  return !rules.full && fieldHidden(rules, fieldId);
};

// --- поиск ---

// поисковый запрос без телефонов и почт: без see.contactDetails выброшено каждое слово
// с цифрой (любой \p{N}), с «@», «_» или «%» и слово из одних знаков. Поиск достраивает слово сам (знаки по краям
// и внутри, цифры телефона, раскладка «ю»→«.», опечатки; LIKE) — по слову с цифрой он нашёл бы часть номера, поэтому
// цифры у такой роли не ищутся совсем («2026», «т773», «2-й» тоже). Номер сделки ищет deal-query отдельно, по исходному
// запросу. Запрос, от которого ничего не осталось, ничего не находит (searchNothing): пустой запрос значил бы «всё»
const HIDDEN_WORD = /[\p{N}@_%]/u,
  NO_TEXT = /^[^\p{L}\p{N}]*$/u;
export function searchTermsFor(vis, q) {
  if (typeof q !== 'string') return q;
  if (rulesOf(vis).details) return q;
  return q
    .split(/\s+/)
    .filter(word => word && !HIDDEN_WORD.test(word) && !NO_TEXT.test(word))
    .join(' ');
}

// столбцы, по которым ищет поиск по самой строке (contains_search «Входящих»): без see.contactDetails телефон
// и почта не ищутся — часть почты или номера подтверждала бы скрытое значение
const DETAIL_COLUMNS = {
  lead: ['phone', 'email'],
  contact: ['phone', 'work_phone', 'email', 'email2', 'email3'],
  company: ['phone', 'work_phone', 'email', 'email2', 'email3'],
};
export function searchColumnsFor(req, kind, columns) {
  if (!Object.hasOwn(DETAIL_COLUMNS, kind)) throw new Error('Неизвестный вид записи: ' + kind);
  if (rulesOf(visibilityOf(req)).details) return columns;
  return columns.filter(column => !DETAIL_COLUMNS[kind].includes(column));
}
export const searchTerms = (req, q) => searchTermsFor(visibilityOf(req), q);

// типы строк указателя поиска (server/search-index.js), по которым ищет роль: строка данных записи
// (телефоны, почты, ники мессенджеров) — только с see.contactDetails, примечания и переписка — только с see.notes.
// Иначе начало почты («kanareyka» из kanareyka@…) находило бы запись, и роль подбирала бы скрытый адрес.
// texts: false — без длинных текстов (описание сделки, примечания, переписка): их ищет только строка «Поиск и фильтр»
// доски сделок (server/deal-query.js), общий поиск и списки контактов и компаний — нет. Вид 'task' — поиск задач:
// текст задачи и строки сделок, контактов, компаний без длинных текстов (server/task-query.js сверяет находки
// с названием)
const SEARCH_TYPES = {
  contact: { own: ['contact'], details: ['contact_details'], notes: ['contact_notes'] },
  company: { own: ['company'], details: ['company_details'], notes: ['company_notes'] },
  deal: { own: ['deal'], texts: ['deal_text'], notes: ['note', 'communication'] },
};
export function searchTypesFor(vis, kind, { texts = true } = {}) {
  if (kind === 'task')
    return ['task', ...['deal', 'contact', 'company'].flatMap(of => searchTypesFor(vis, of, { texts: false }))];
  if (!Object.hasOwn(SEARCH_TYPES, kind)) throw new Error('Неизвестный вид поиска: ' + kind);
  const types = SEARCH_TYPES[kind],
    rules = rulesOf(vis);
  return [
    ...types.own,
    ...(rules.details ? (types.details ?? []) : []),
    ...(texts ? (types.texts ?? []) : []),
    ...(texts && rules.notes ? (types.notes ?? []) : []),
  ];
}
export const searchTypes = (req, kind, options) => searchTypesFor(visibilityOf(req), kind, options);
// имя контакта или компании в проверке по самой строке (words_match в entity-query, task-query): без
// see.contactDetails — как его видит роль (имя-почта и имя-телефон — «скрыто», maskNames), иначе часть почты в имени
// находила бы запись. column — выражение SQL из кода модуля, не из запроса
// Вызов функции — только у имён с цифрой или «@»: у обычных названий проверка остаётся на стороне SQLite
export const maskedNameSql = (vis, column) =>
  rulesOf(vis).details
    ? column
    : `(CASE WHEN ${column} GLOB '*[0-9@]*' THEN mask_details(${column}) ELSE ${column} END)`;
export const searchNameSql = (req, column) => maskedNameSql(visibilityOf(req), column);

// запрос был, но из него выброшено всё (только телефоны и почты) — выдача пуста
export const searchNothing = (asked, terms) =>
  typeof asked === 'string' && asked.trim() !== '' && (typeof terms !== 'string' || terms.trim() === '');
