// Почтовый мостик today CRM (без внешних пакетов, Node.js 20+). Один мостик — один ящик и одно подключение «Почта»
// в CRM. Два дела:
// 1. Входящие: раз в POLL_SEC секунд мостик заходит в ящик по IMAP, берёт новые письма папки INBOX (по номеру UID,
//    без пометки «прочитано») и присылает их в CRM: POST /api/v1/messages с channel 'email', вложения — файлами
//    POST /api/v1/messages/:id/files. Направление письма решает папка, из которой мостик его взял: INBOX (IMAP_FOLDER)
//    — входящее, IMAP_SENT_FOLDER (письма, написанные в почтовой программе) — исходящее. Заголовок From подделать
//    может кто угодно, по нему направление не решается. Номер последнего обработанного письма каждой папки —
//    в STATE_FILE: после перезапуска мостик продолжает с него. Первый запуск берёт только письма, пришедшие после
//    него (старую почту не переносит). Длинное письмо уходит обрезанным по байтам (event.js).
//    Сбои (письма не терялись при смене ключа):
//    - 401, 403, 404 — беда подключения (ключ выпущен заново, подключение выключено, CRM_URL не тот), письмо тут
//      ни при чём: ящик встаёт на паузу с растущим ожиданием до PAUSE_MAX_SEC, громкая строка в журнале, lastUid
//      не двигается — после починки мостик продолжает с того же письма;
//    - другой 4xx (400, 409, 413 после обоих бюджетов, 422 …) — CRM не берёт само письмо: оно уходит в «мёртвые»
//      (сырой EML в DEAD_DIR) со следом в STATE_FILE (skipped, путь к файлу), иначе одно письмо остановило бы почту;
//    - 500 и другие 5xx, кроме 502–504, — счёт заходов на письмо; после MAIL_ATTEMPTS подряд — тоже в «мёртвые».
//      Сеть, 429 и 502–504 значат, что CRM недоступна или занята: письмо ждёт и заходов не тратит. Держит оно
//      почту ящика STUCK_WARN заходов подряд — громкая строка в журнале (UID, сколько заходов и минут), и так
//      каждые STUCK_WARN заходов: владелец увидит, что ящик стоит на одном письме;
//    - папка DEAD_DIR не пишется (права, полный диск) — громкая строка с путём, письмо остаётся в очереди.
//    Мёртвое письмо подаётся заново: node --env-file=.env server.js --resend <файл.eml> (README.md).
// 2. Исходящие: CRM присылает вебхук message.send (письмо из CRM), подписанный секретом подключения. Мостик проверяет
//    подпись, скачивает вложения по подписанным ссылкам (только с адреса CRM), отправляет письмо по SMTP, кладёт копию
//    в «Отправленные» (SENT_FOLDER, по желанию) и сообщает итог: PATCH /api/v1/messages/:id { status: 'sent' } или
//    'failed' с ошибкой.
// Пароль ящика живёт только здесь, в .env мостика; CRM его не видит. Настройка и запуск — README.md.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { connectImap } from './imap.js';
import { buildMessage, parseMessage } from './mime.js';
import { fitEvent, MAX_EVENT_BYTES } from './event.js';
import { sendMail } from './smtp.js';

const env = process.env;
const required = ['CRM_URL', 'CRM_KEY', 'WEBHOOK_SECRET', 'MAILBOX', 'IMAP_HOST', 'IMAP_USER', 'IMAP_PASSWORD'];
const missing = required.filter(name => !env[name]);
if (missing.length) {
  console.error(`Задайте ${missing.join(', ')} (см. .env.example)`);
  process.exit(1);
}
const CRM = env.CRM_URL.replace(/\/+$/, '');
const MAILBOX = env.MAILBOX.trim().toLowerCase();
const PORT = Number(env.PORT ?? 8788);
const POLL_SEC = Math.max(1, Number(env.POLL_SEC) || 60);
const STATE_FILE = env.STATE_FILE || new URL('./state.json', import.meta.url).pathname;
// «мёртвые» письма: CRM их не берёт, сырой EML лежит здесь, пока его не подадут заново (--resend)
const DEAD_DIR = env.DEAD_DIR || join(dirname(STATE_FILE), 'dead');
// адреса, с которых мостик скачивает файлы писем из CRM: CRM_URL и «Публичный адрес CRM», если мостик ходит в CRM
// по внутреннему адресу (ссылки на файлы CRM строит от публичного)
const FILE_ORIGINS = new Set([CRM, env.CRM_PUBLIC_URL].filter(Boolean).map(url => new URL(url).origin));
const IMAP = {
  host: env.IMAP_HOST,
  port: Number(env.IMAP_PORT || 993),
  security: env.IMAP_SECURITY || 'tls',
  user: env.IMAP_USER,
  password: env.IMAP_PASSWORD,
  folder: env.IMAP_FOLDER || 'INBOX',
};
const SMTP = {
  host: env.SMTP_HOST || env.IMAP_HOST,
  port: Number(env.SMTP_PORT || 465),
  security: env.SMTP_SECURITY || 'tls',
  user: env.SMTP_USER || env.IMAP_USER,
  password: env.SMTP_PASSWORD || env.IMAP_PASSWORD,
};
const SENT_FOLDER = env.SENT_FOLDER || '';
// папки, которые мостик читает, и направление их писем
const FOLDERS = [
  { name: IMAP.folder, direction: 'incoming' },
  ...(env.IMAP_SENT_FOLDER ? [{ name: env.IMAP_SENT_FOLDER, direction: 'outgoing' }] : []),
];

const MAX_SIGNATURE_AGE_SEC = 300;
const MAX_WEBHOOK_BYTES = 1024 * 1024;
const MAX_MESSAGE_BYTES = 40 * 1024 * 1024; // письмо больше — пропускаем с записью в журнал
const MAX_FILE_BYTES = 15 * 1024 * 1024; // предел файла CRM
const MAX_TEXT = 60_000; // предел текста письма в CRM в знаках; тело события ещё и до 64 КБ байтов — event.js
const CRM_ATTEMPTS = Math.max(1, Number(env.CRM_ATTEMPTS) || 5); // попыток одного запроса к CRM за заход
const MAIL_ATTEMPTS = Math.max(1, Number(env.MAIL_ATTEMPTS) || 20); // заходов на письмо, на котором CRM падает
// пауза ящика, когда CRM не пускает мостик (401, 403, 404): POLL_SEC, дальше вдвое, но не больше PAUSE_MAX_SEC
const PAUSE_MAX_SEC = Math.max(POLL_SEC, Number(env.PAUSE_MAX_SEC) || 300);
// письмо, которое ждёт без счёта (сеть, 429, 502–504): громкая строка каждые STUCK_WARN заходов на одном UID
const STUCK_WARN = Math.max(1, Number(env.STUCK_WARN) || 20);
// ответы, после которых виновато подключение, а не письмо
const LINK_DOWN = new Set([401, 403, 404]);
const SKIPPED_KEEP = 200; // следов пропущенных писем в STATE_FILE

// --- CRM ---

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
class CrmError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
// запрос по ключу подключения: 429 и 503 — ждём Retry-After и повторяем, сбой сети и 5xx — с растущей паузой
async function crm(method, path, { json, file } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let reply;
    try {
      reply = await fetch(`${CRM}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${env.CRM_KEY}`,
          ...(file
            ? {
                'Content-Type': 'application/octet-stream',
                'X-File-Name': encodeURIComponent(file.name),
                'X-File-Type': file.mime,
              }
            : { 'Content-Type': 'application/json' }),
        },
        body: file ? file.data : JSON.stringify(json),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      if (attempt >= CRM_ATTEMPTS) throw error;
      await wait(500 * 2 ** attempt);
      continue;
    }
    if (reply.ok) {
      linkUp();
      return { status: reply.status, body: await reply.json() };
    }
    const retryable = reply.status === 429 || reply.status >= 500;
    if (!retryable || attempt >= CRM_ATTEMPTS)
      throw new CrmError(
        `CRM ответила ${reply.status} на ${method} ${path}: ${(await reply.text()).slice(0, 300)}`,
        reply.status,
      );
    await wait((Number(reply.headers.get('retry-after')) || 2 ** attempt) * 1000);
  }
}

// --- входящие ---

// { folders: { имя папки: { uidValidity, lastUid, failed?: { uid, count }, held?: { uid, count, since } } },
//   skipped: [след письма] }; failed — заходы с 500, held — заходы без счёта (сеть, 429, 502–504)
// прежний вид { uidValidity, lastUid } — папка входящих
function readState() {
  let state;
  try {
    state = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    state = {};
  }
  if (!state || typeof state !== 'object') state = {};
  if (!state.folders || typeof state.folders !== 'object') {
    state.folders = Number.isSafeInteger(state.lastUid)
      ? { [IMAP.folder]: { uidValidity: state.uidValidity, lastUid: state.lastUid } }
      : {};
  }
  return { folders: state.folders, skipped: Array.isArray(state.skipped) ? state.skipped : [] };
}
function saveState(state) {
  const tmp = STATE_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, STATE_FILE);
}

// только нужные CRM заголовки: по ним она отсеивает рассылки и автоответы
const FILTER_HEADERS = ['list-id', 'list-unsubscribe', 'auto-submitted', 'precedence', 'x-autoreply', 'x-autorespond'];
const filterHeaders = headers =>
  Object.fromEntries(
    FILTER_HEADERS.filter(name => headers.has(name)).map(name => [name, headers.get(name)[0].slice(0, 500)]),
  );

// письмо, которое CRM не берёт: строка в журнал, сырой EML в DEAD_DIR и след в STATE_FILE (последние SKIPPED_KEEP)
class Skipped extends Error {
  constructor(messageId, reason) {
    super(reason);
    this.messageId = messageId;
  }
}
function keepTrace(state, entry) {
  state.skipped.push({ ...entry, at: new Date().toISOString() });
  if (state.skipped.length > SKIPPED_KEEP) state.skipped.splice(0, state.skipped.length - SKIPPED_KEEP);
}
// имя файла мёртвого письма: направление первым — по нему --resend знает, как подать письмо заново
const deadName = (direction, folder, uidValidity, uid) =>
  `${direction}-${String(folder).replace(/[^\w.-]+/g, '_')}-${uidValidity ?? 0}-${uid}.eml`;
// письмо — в «мёртвые»; не легло на диск — ошибка: письмо остаётся в очереди, терять его нельзя
function bury(state, folder, mark, uid, raw, messageId, reason) {
  const file = join(DEAD_DIR, deadName(folder.direction, folder.name, mark.uidValidity, uid));
  try {
    mkdirSync(DEAD_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(file, raw, { mode: 0o600 });
  } catch (error) {
    console.error(
      `!!! ПАПКА МЁРТВЫХ ПИСЕМ НЕ ПИШЕТСЯ: ${DEAD_DIR} (${error.code || error.message}). Письмо ` +
        `${messageId || 'без Message-ID'} (UID ${uid}) CRM не приняла (${reason}); оно остаётся в очереди, ` +
        'почта ящика стоит, пока папка не станет доступна для записи (права, место на диске, DEAD_DIR)',
    );
    throw Object.assign(error, { logged: true });
  }
  console.error(`Письмо ${messageId || 'без Message-ID'} (UID ${uid}) не принято CRM: ${reason}. Сохранено в ${file}`);
  keepTrace(state, { folder: folder.name, uid, message_id: messageId, reason: reason.slice(0, 500), file });
}

// CRM не пускает мостик: виноваты ключ, подключение или адрес, письма ждут. Пауза растёт, пока CRM не примет запрос
const pause = { count: 0, until: 0 };
const isLinkDown = error => LINK_DOWN.has(error?.status);
function linkDown(error) {
  pause.count += 1;
  const sec = Math.min(PAUSE_MAX_SEC, POLL_SEC * 2 ** (pause.count - 1));
  pause.until = Date.now() + sec * 1000;
  console.error(
    `!!! CRM НЕ ПРИНИМАЕТ МОСТИК (${error.status}): ключ CRM_KEY выпущен заново, подключение выключено или CRM_URL ` +
      `неверный. Почта ящика стоит, письма не пропускаются; следующая попытка через ${sec} с. ${error.message}`,
  );
}
function linkUp() {
  if (pause.count) console.log('CRM снова принимает мостик: почта ящика пошла');
  pause.count = 0;
  pause.until = 0;
}

// письмо из ящика → CRM; direction — по папке, где мостик его взял. Ответ — номер записи в CRM, null (рассылка,
// автоответ, человек не из CRM), Skipped (CRM письмо не берёт) или ошибка (повторить позже)
async function deliverMail(raw, direction) {
  const mail = parseMessage(raw);
  if (!mail.messageId) throw new Skipped('', 'письмо без Message-ID');
  const full = {
    channel: 'email',
    direction,
    message_id: mail.messageId,
    from: mail.from,
    to: mail.to.slice(0, 50),
    cc: mail.cc.slice(0, 50),
    subject: mail.subject.slice(0, 255),
    text: mail.text.slice(0, MAX_TEXT),
    // HTML нужен CRM только без текстовой части: она соберёт из него текст сама
    ...(mail.text.trim() ? {} : { html: mail.html.slice(0, MAX_TEXT) }),
    in_reply_to: mail.inReplyTo || null,
    references: mail.references.slice(-20),
    headers: filterHeaders(mail.headers),
    ...(mail.date ? { sent_at: Math.floor(Math.min(mail.date.getTime(), Date.now()) / 1000) } : {}),
  };
  // тело события до 64 КБ байтов: длинный текст режется по байтам; 413 всё же пришёл — ещё раз с половиной бюджета
  let saved;
  for (const budget of [MAX_EVENT_BYTES, MAX_EVENT_BYTES / 2]) {
    const event = fitEvent(full, budget);
    if (!event) throw new Skipped(mail.messageId, 'заголовки письма больше предела CRM');
    try {
      saved = await crm('POST', '/api/v1/messages', { json: event });
      break;
    } catch (error) {
      if (error.status === 413 && budget === MAX_EVENT_BYTES) continue;
      // 401, 403, 404 — беда подключения: письмо ждёт, ящик на паузе
      if (isLinkDown(error)) throw error;
      // письмо CRM не принимает (другой 4xx) — повтор не поможет
      if (error.status >= 400 && error.status < 500 && error.status !== 429)
        throw new Skipped(mail.messageId, error.message);
      throw Object.assign(error, { messageId: mail.messageId });
    }
  }
  if (saved.status === 202) return null; // рассылка, автоответ или человек не из CRM
  const { id, deal_id: dealId } = saved.body;
  if (!dealId || !mail.attachments.length) return id;
  for (const file of mail.attachments.slice(0, 20)) {
    if (file.data.length > MAX_FILE_BYTES || !file.data.length) {
      console.warn(`Файл «${file.name}» письма ${mail.messageId} больше 15 МБ или пустой — остался в ящике`);
      continue;
    }
    try {
      await crm('POST', `/api/v1/messages/${id}/files`, { file });
    } catch (error) {
      // 404 у файла — письмо пропало из CRM (сделку удалили): это про письмо, ключ тут ни при чём
      if (error.status === 401 || error.status === 403) throw error;
      if (error.status >= 400 && error.status < 500 && error.status !== 429)
        console.warn(`Файл «${file.name}» не принят: ${error.message}`);
      else throw Object.assign(error, { messageId: mail.messageId });
    }
  }
  return id;
}

// сбой на письме: CRM не берёт его (Skipped) — сразу в «мёртвые»; CRM ответила 500 (или другой 5xx, кроме 502–504:
// CRM недоступна или занята, это переждать) — счёт заходов в STATE_FILE, после MAIL_ATTEMPTS тоже в «мёртвые». Сеть,
// 429 и беда подключения (401, 403, 404) не считаются: почта ждёт, пока CRM не вернётся. true — письмо ушло
// в «мёртвые», false — повторить в следующий заход
function skipAfter(state, folder, mark, uid, raw, error) {
  if (isLinkDown(error)) return false;
  const messageId = error.messageId || '';
  if (error instanceof Skipped) {
    bury(state, folder, mark, uid, raw, messageId, error.message);
    return true;
  }
  const counted = error.status >= 500 && ![502, 503, 504].includes(error.status);
  if (!counted) {
    held(state, folder, mark, uid, messageId, error);
    return false;
  }
  const count = (mark.failed?.uid === uid ? mark.failed.count : 0) + 1;
  if (count >= MAIL_ATTEMPTS) {
    bury(state, folder, mark, uid, raw, messageId, `после ${count} заходов: ${error.message}`);
    return true;
  }
  mark.failed = { uid, count };
  saveState(state);
  return false;
}

// письмо ждёт без счёта (CRM недоступна, занята или отвечает 502–504 именно на нём): заходы и время в STATE_FILE
function held(state, folder, mark, uid, messageId, error) {
  const same = mark.held?.uid === uid;
  const count = (same ? mark.held.count : 0) + 1;
  const since = same ? mark.held.since : new Date().toISOString();
  mark.held = { uid, count, since };
  saveState(state);
  if (count % STUCK_WARN) return;
  const minutes = Math.round((Date.now() - Date.parse(since)) / 60_000);
  console.error(
    `!!! ПИСЬМО ДЕРЖИТ ПОЧТУ ЯЩИКА: ${messageId || 'без Message-ID'} (папка ${folder.name}, UID ${uid}) — ` +
      `${count} заходов подряд за ${minutes} мин, CRM не отвечает на него (${error.status || 'сеть'}: ` +
      `${error.message}). Письма после него ждут; проверьте журнал CRM`,
  );
}

let polling = false;
async function poll() {
  if (polling || Date.now() < pause.until) return;
  polling = true;
  let imap = null;
  try {
    imap = await connectImap(IMAP);
    await imap.login(IMAP.user, IMAP.password);
    const state = readState();
    for (const folder of FOLDERS) {
      const box = await imap.select(folder.name);
      let mark = state.folders[folder.name];
      // другой UIDVALIDITY — папка пересоздана, номера писем другие: начинаем с текущего конца
      if (!mark || mark.uidValidity !== box.uidValidity || !Number.isSafeInteger(mark.lastUid)) {
        const start = (folder.direction === 'incoming' && Number(env.START_UID)) || box.uidNext || 1;
        mark = state.folders[folder.name] = { uidValidity: box.uidValidity, lastUid: start - 1 };
        saveState(state);
      }
      for (const uid of await imap.uidsFrom(mark.lastUid + 1)) {
        const size = await imap.size(uid);
        if (size != null && size > MAX_MESSAGE_BYTES) {
          console.warn(`Письмо ${uid} больше 40 МБ — пропущено, осталось в ящике`);
          keepTrace(state, { folder: folder.name, uid, message_id: '', reason: 'больше 40 МБ' });
        } else {
          const raw = await imap.fetchRaw(uid);
          try {
            if (raw) await deliverMail(raw, folder.direction);
          } catch (error) {
            if (!skipAfter(state, folder, mark, uid, raw, error)) throw error;
          }
        }
        mark.lastUid = uid;
        delete mark.failed;
        delete mark.held;
        saveState(state);
      }
    }
  } catch (error) {
    if (isLinkDown(error)) linkDown(error);
    else if (!error.logged) console.error('Проверка ящика:', error.message);
  } finally {
    polling = false;
    if (imap) await imap.logout();
  }
}

// подать мёртвые письма заново: node --env-file=.env server.js --resend <файл.eml> …; направление — из имени файла
// (incoming-… или outgoing-…), иначе входящее. Принятое CRM письмо переименовывается в <файл>.sent
async function resend(files) {
  let failed = 0;
  for (const file of files) {
    const direction = basename(file).startsWith('outgoing-') ? 'outgoing' : 'incoming';
    try {
      const id = await deliverMail(readFileSync(file), direction);
      renameSync(file, file + '.sent');
      console.log(
        `${file}: ${id ? `принято CRM, запись ${id}` : 'CRM его не сохраняет (рассылка или человек не из CRM)'}`,
      );
    } catch (error) {
      failed += 1;
      console.error(`${file}: не принято — ${error.message}`);
    }
  }
  return failed;
}

// --- исходящие ---

function isSigned(headers, rawBody) {
  const sentAt = Number(headers['x-today-crm-timestamp']);
  if (!Number.isFinite(sentAt) || Math.abs(Date.now() / 1000 - sentAt) > MAX_SIGNATURE_AGE_SEC) return false;
  const digest = createHmac('sha256', env.WEBHOOK_SECRET).update(`${sentAt}.${rawBody}`).digest('hex');
  const want = Buffer.from(`sha256=${digest}`);
  const have = Buffer.from(String(headers['x-today-crm-signature'] ?? ''));
  return have.length === want.length && timingSafeEqual(have, want);
}

// файл письма по подписанной ссылке CRM (живёт час). Только с адреса CRM (FILE_ORIGINS): событие подписано, но ссылка
// на чужой адрес заставила бы мостик ходить куда угодно из своей сети и слать скачанное клиенту
async function download(file) {
  let origin = null;
  try {
    origin = new URL(String(file.url)).origin;
  } catch {
    // неверный адрес — отказ ниже
  }
  if (!FILE_ORIGINS.has(origin)) {
    console.error(`Файл «${file.name ?? 'без имени'}»: ссылка не на адрес CRM (${origin ?? 'неверный адрес'}) — отказ`);
    throw new Error(`файл «${file.name ?? 'без имени'}» не с адреса CRM`);
  }
  const reply = await fetch(file.url, { signal: AbortSignal.timeout(60_000), redirect: 'error' });
  if (!reply.ok) throw new Error(`файл «${file.name ?? 'без имени'}» не скачался (HTTP ${reply.status})`);
  const data = Buffer.from(await reply.arrayBuffer());
  if (data.length > MAX_FILE_BYTES) throw new Error(`файл «${file.name ?? 'без имени'}» больше 15 МБ`);
  return { name: file.name || 'файл', mime: file.mime || 'application/octet-stream', data };
}

const report = (id, body) =>
  crm('PATCH', `/api/v1/messages/${id}`, { json: body }).catch(error =>
    console.error(`Статус письма ${id}:`, error.message),
  );

const sending = new Set();
async function onMessageSend(data) {
  if (data.channel !== 'email' || sending.has(data.id)) return;
  sending.add(data.id);
  try {
    if (String(data.from || '').toLowerCase() !== MAILBOX) throw new Error(`письмо не с этого ящика (${MAILBOX})`);
    const attachments = [];
    for (const file of data.attachments ?? []) attachments.push(await download(file));
    const raw = buildMessage({
      from: MAILBOX,
      fromName: data.from_name || '',
      to: data.to ?? [],
      cc: data.cc ?? [],
      subject: data.subject || '',
      text: data.text || '',
      messageId: data.message_id,
      inReplyTo: data.in_reply_to,
      references: data.references ?? [],
      attachments,
    });
    await sendMail({ ...SMTP, from: MAILBOX, to: [...(data.to ?? []), ...(data.cc ?? [])], raw });
    // копия в «Отправленные»: не получилось — письмо всё равно ушло
    if (SENT_FOLDER)
      try {
        const imap = await connectImap(IMAP);
        try {
          await imap.login(IMAP.user, IMAP.password);
          await imap.append(SENT_FOLDER, raw);
        } finally {
          await imap.logout();
        }
      } catch (error) {
        console.warn('Копия в «Отправленные» не легла:', error.message);
      }
    await report(data.id, { status: 'sent' });
  } catch (error) {
    await report(data.id, { status: 'failed', error: error.message.slice(0, 500) });
  } finally {
    sending.delete(data.id);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_WEBHOOK_BYTES) {
        reject(Object.assign(new Error('тело больше предела'), { status: 413 }));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const reply = (res, status, text) => res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(text);
const seenDeliveries = new Set();

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return reply(res, 200, 'ok');
  if (req.method !== 'POST' || req.url !== '/webhook') return reply(res, 404, 'not found');
  let raw;
  try {
    raw = await readBody(req);
  } catch (error) {
    return reply(res, error.status ?? 400, 'bad request');
  }
  if (!isSigned(req.headers, raw)) return reply(res, 401, 'bad signature');
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return reply(res, 400, 'bad json');
  }
  const delivery = req.headers['x-today-crm-delivery'];
  if (delivery && seenDeliveries.has(delivery)) return reply(res, 200, 'duplicate');
  if (delivery) {
    seenDeliveries.add(delivery);
    if (seenDeliveries.size > 5000) seenDeliveries.delete(seenDeliveries.values().next().value);
  }
  reply(res, 200, 'accepted');
  if (event.type === 'message.send')
    onMessageSend(event.data ?? {}).catch(error => console.error('Письмо из CRM:', error.message));
});

const resendAt = process.argv.indexOf('--resend');
if (resendAt >= 0) {
  const files = process.argv.slice(resendAt + 1);
  if (!files.length) {
    console.error('Укажите файлы: node --env-file=.env server.js --resend dead/<файл>.eml …');
    process.exit(1);
  }
  process.exitCode = (await resend(files)) ? 1 : 0;
} else
  server.listen(PORT, env.HOST || '0.0.0.0', () => {
    console.log(`bridge mail listening on port ${server.address().port}`);
    poll();
    setInterval(poll, POLL_SEC * 1000).unref();
  });
