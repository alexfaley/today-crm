// today CRM: API для мостика.
// Мостик к сервису телефонии или мессенджеров присылает звонки и сообщения ключом подключения (область comms:write):
// - POST /api/v1/calls — звонок; повтор того же external_id обновляет статус, длительность, запись и автора;
// - POST /api/v1/messages — входящее или исходящее сообщение; повтор external_id — та же запись (у исходящего
//   поднимается статус);
// - PATCH /api/v1/messages/:id — статус сообщения, отправленного из CRM через это подключение: sent < delivered <
//   read, статус не понижается; failed — с текстом ошибки (error_text), только пока сообщение не доставлено;
//   необязательный external_id — номер сообщения у сервиса, если его ещё нет.
// Ключ знает своё подключение через integration_links.api_key_id; ключ без подключения и выключенное подключение — 403.
// Адреса записи и вложений — как адреса вебхуков (isAllowedMediaUrl): только https, без логина, не локальные.
// Вложения сообщений — ссылки сервиса в external_files_json; файлы CRM (attachments_json) этим маршрутом не пишутся.
// Почта (channel 'email') — server/comms/mail.js, вложения писем — POST /api/v1/messages/:id/files
// (server/comms/mail-files.js); тело события до 64 КБ, у ключа подключения своё ведро частоты
// (30 разом, 10 в секунду — server/rate-limit.js, server/index.js). Каждая новая запись и смена статуса — событие
// ждущим запросам (server/comms/live.js).
// Пропущенный входящий звонок, привязанный к сделке, ставит ответственному важную задачу «Перезвонить»; второй
// пропущенный, пока она открыта, новую не ставит; галочка подключения missed_task = 0 выключает это совсем
import { cleanText, fail, positiveId } from '../integrations/http.js';
import { isAllowedMediaUrl } from '../integrations/webhook-url.js';
import { keyRule } from '../access/route-access.js';
import { keyFeedsComms } from '../access/policy.js';
import { parseJsonList } from '../../src/json.js';
import { findManager, resolveTarget } from './resolve.js';
import { collectComms } from './live.js';
import { threadKey } from './thread-key.js';
import { CommsError } from './errors.js';
import { mailInput, saveMail } from './mail.js';
import { channelsOf } from './links.js';
import { registerMailFiles } from './mail-files.js';
import { scheduleAutoReply } from './autoreply.js';

export { CommsError };

// предел тела событий мостика; разбор тела с этим пределом — server/index.js
export const COMMS_BODY_LIMIT = '64kb';
export const COMMS_BODY_PATH = /^\/api\/v1\/(calls|messages|channel-status)(\/|$)/;

export const CALLBACK_TITLE = 'Перезвонить: пропущенный звонок';
const CALLBACK_TYPE = 'Связаться';
const CALL_STATUSES = new Set(['answered', 'missed', 'busy', 'failed']);
const OUTGOING_STATUSES = new Set(['pending', 'sent', 'delivered', 'read', 'failed']);
const PATCH_STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);
// порядок статусов отправленного: поздний «доставлено» после «прочитано» не понижает; после сбоя удачный повтор
// отправки поднимает статус снова
const RANK = { pending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };
const MAX_ATTACHMENTS = 20;
const CHANNEL = /^[a-z0-9_.-]{1,32}$/;

const errorText = value => cleanText(value, 1000) || null;

// подключение ключа; что личному ключу подключения нет, решает keyFeedsComms (server/access/policy.js)
export const LINK_SQL = `SELECT * FROM integration_links WHERE api_key_id=@key ORDER BY id LIMIT 1`;
// событие подключения по номеру сервиса — уникальный индекс idx_deal_communications_external
export const EXISTING_SQL = `SELECT id,kind,direction,status,deal_id,inbox_lead_id,chat_id FROM deal_communications
  WHERE integration_id=@link AND external_id=@external`;
// открытая задача «Перезвонить» сделки — индекс idx_tasks_deal (deal_id, completed_at)
export const OPEN_CALLBACK_SQL = `SELECT id FROM tasks
  WHERE deal_id=@deal AND completed_at IS NULL AND deleted_at IS NULL AND title=@title LIMIT 1`;
// отправленное из CRM сообщение этого подключения
export const OWN_MESSAGE_SQL = `SELECT id,kind,status,external_id,deal_id,inbox_lead_id,chat_id FROM deal_communications
  WHERE id=@id AND integration_id=@link AND kind IN ('message','email') AND direction='outgoing'`;

const bad = message => {
  throw new CommsError(400, message);
};

const bodyOf = req => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const sqlTime = date => date.toISOString().slice(0, 19).replace('T', ' ');

// ISO 8601 только с явным поясом: время без пояса сервер прочёл бы по своему часовому поясу
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
// часы мостика могут спешить; дальше этого запаса событие из будущего — ошибка мостика
const FUTURE_SLACK_MS = 10 * 60 * 1000;

// время события: unix-секунды или ISO 8601 с поясом; нет — сейчас
function eventTime(value, field) {
  if (value == null || value === '') return null;
  const text = typeof value === 'string' ? value.trim() : '';
  let ms = NaN;
  if (typeof value === 'number' || /^\d+$/.test(text)) ms = Number(value) * 1000;
  else if (ISO_WITH_ZONE.test(text)) ms = Date.parse(text);
  else bad(`${field}: unix-секунды или ISO 8601 с поясом (Z или +03:00)`);
  const date = new Date(ms);
  if (!Number.isFinite(ms) || date.getUTCFullYear() < 2000) bad(`Неверное время ${field}`);
  if (ms > Date.now() + FUTURE_SLACK_MS) bad(`${field} в будущем: проверьте часы мостика`);
  return sqlTime(date);
}

function externalId(value) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : cleanText(value, 256);
  if (!text || text.length > 255) bad('Укажите external_id (до 255 знаков)');
  return text;
}

function direction(value) {
  if (value !== 'incoming' && value !== 'outgoing') bad('direction — incoming или outgoing');
  return value;
}

// адрес записи или вложения: как адрес вебхука, но список внутренних имён вебхуков не действует (свой — для тестов)
function safeUrl(value, what) {
  if (typeof value !== 'string' || !isAllowedMediaUrl(value.trim()))
    bad(`${what}: только https на публичный адрес, без логина`);
  return value.trim();
}

const optionalCount = (value, what) => {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) bad(`${what} — целое число от 0`);
  return value;
};

// звонок из тела запроса
export function callInput(body) {
  const dir = direction(body.direction);
  const status = body.status == null || body.status === '' ? null : body.status;
  if (status !== null && !CALL_STATUSES.has(status)) bad('status звонка — answered, missed, busy или failed');
  return {
    kind: 'call',
    external_id: externalId(body.external_id),
    direction: dir,
    channel: null,
    peer: cleanText(dir === 'incoming' ? body.from : body.to, 255),
    status,
    created_at: eventTime(body.started_at, 'started_at'),
    duration_sec: optionalCount(body.duration_sec, 'duration_sec'),
    recording_url:
      body.recording_url == null || body.recording_url === '' ? null : safeUrl(body.recording_url, 'recording_url'),
    manager: body.manager,
    deal_id: body.deal_id ?? null,
    contact_id: body.contact_id ?? null,
    body: '',
  };
}

// вложения сообщения: ссылки сервиса { url, name, mime, size }
function externalFiles(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) bad(`attachments — список до ${MAX_ATTACHMENTS} ссылок`);
  return value.map(item => {
    if (!item || typeof item !== 'object') bad('Вложение — { url, name, mime, size }');
    return {
      url: safeUrl(item.url, 'Адрес вложения'),
      name: cleanText(item.name, 255),
      mime: cleanText(item.mime, 127),
      size: optionalCount(item.size, 'size'),
    };
  });
}

// каналы подключения: коды строками или { code }
export const linkChannels = link =>
  parseJsonList(link.channels_json)
    .map(item => (typeof item === 'string' ? item : item?.code))
    .filter(Boolean);

// сообщение из тела запроса
export function messageInput(link, body) {
  const channel = typeof body.channel === 'string' ? body.channel.trim() : '';
  if (!CHANNEL.test(channel)) bad('Укажите channel');
  if (link.kind === 'mail' || channel === 'email') bad('Канала нет в подключении');
  if (!linkChannels(link).includes(channel)) bad('Канала нет в подключении');
  const dir = direction(body.direction);
  let status = null;
  if (dir === 'outgoing') {
    status = body.status == null || body.status === '' ? 'sent' : body.status;
    if (!OUTGOING_STATUSES.has(status)) bad('status — pending, sent, delivered, read или failed');
  }
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (body.text != null && typeof body.text !== 'string') bad('text — строка');
  const files = externalFiles(body.attachments);
  if (!text && !files.length) bad('Пустое сообщение');
  const replyTo =
    body.reply_to == null || body.reply_to === ''
      ? null
      : typeof body.reply_to === 'number'
        ? String(body.reply_to)
        : cleanText(body.reply_to, 255) || null;
  return {
    kind: 'message',
    external_id: externalId(body.external_id),
    direction: dir,
    channel,
    peer: cleanText(body.peer, 255),
    // имя собеседника у сервиса (необязательно): им называется заявка незнакомого собеседника
    peer_name: cleanText(body.peer_name, 120),
    status,
    created_at: eventTime(body.sent_at, 'sent_at'),
    // Импорт старой переписки не должен помечать её новой или писать клиенту от имени CRM.
    history: body.history === true,
    duration_sec: null,
    recording_url: null,
    manager: body.manager,
    deal_id: body.deal_id ?? null,
    contact_id: body.contact_id ?? null,
    body: text,
    external_files: files,
    reply_to: replyTo,
    error_text: status === 'failed' ? errorText(body.error) : null,
  };
}

// важная задача «Перезвонить» ответственному сделки на сейчас; открытая такая уже есть — новой нет
function callbackTask(db, dealId, managerId, event) {
  if (db.prepare(OPEN_CALLBACK_SQL).get({ deal: dealId, title: CALLBACK_TITLE })) return;
  const deal = db.prepare('SELECT owner_id FROM deals WHERE id=? AND deleted_at IS NULL').get(dealId);
  const owner = (deal && findManager(db, deal.owner_id)) ?? managerId;
  if (!deal || !owner) return;
  db.prepare(
    'INSERT INTO tasks (title,task_type,due_at,duration_minutes,all_day,deal_id,owner_id,created_by,important) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(CALLBACK_TITLE, CALLBACK_TYPE, new Date().toISOString(), 0, 0, dealId, owner, null, 1);
  const name = db.prepare('SELECT name FROM users WHERE id=?').pluck().get(owner) || '';
  event?.(dealId, null, `Поставлена важная задача «${CALLBACK_TITLE}» — ${name}`);
}

const INSERT_SQL = `INSERT INTO deal_communications
  (deal_id,inbox_lead_id,chat_id,user_id,kind,direction,subject,body,created_at,source,integration_id,external_id,channel,peer,
   conv_key,contact_id,status,duration_sec,recording_url,reply_to_id,external_files_json,seen_at,error_text)
  VALUES (@deal_id,@inbox_lead_id,@chat_id,@user_id,@kind,@direction,'',@body,@created_at,'integration',@integration_id,
   @external_id,@channel,@peer,@conv_key,@contact_id,@status,@duration_sec,@recording_url,@reply_to_id,
   @external_files_json,@seen_at,@error_text)`;
const UPDATE_CALL_SQL = `UPDATE deal_communications SET status=COALESCE(@status,status),
  duration_sec=COALESCE(@duration_sec,duration_sec), recording_url=COALESCE(@recording_url,recording_url),
  user_id=COALESCE(user_id,@user_id) WHERE id=@id`;

// запись события подключения: привязка, строка ленты и задача «Перезвонить» — одной транзакцией (заявка из
// resolveTarget не остаётся пустой при ошибке). input — callInput или messageInput. Повтор external_id подключения
// обновляет звонок; у исходящего сообщения поднимает статус (как PATCH), входящее не меняется. Ответ: { id, deal_id,
// inbox_lead_id, created }
export function saveCommunication(db, link, input, { event } = {}) {
  // события ждущим запросам (server/comms/live.js) — после транзакции: откаченная запись события не даёт
  const live = collectComms();
  const saved = db.transaction(() => {
    const userId = findManager(db, input.manager);
    const missedNow = status => input.kind === 'call' && input.direction === 'incoming' && status === 'missed';
    const existing = db.prepare(EXISTING_SQL).get({ link: link.id, external: input.external_id });
    if (existing) {
      if (existing.kind !== input.kind) throw new CommsError(409, 'external_id уже занят событием другого вида');
      const changed = () =>
        live.collect({
          what: 'status',
          communication_id: existing.id,
          deal_id: existing.deal_id,
          inbox_lead_id: existing.inbox_lead_id,
          ...(existing.chat_id && { chat_id: existing.chat_id }),
        });
      if (input.kind === 'call') {
        db.prepare(UPDATE_CALL_SQL).run({
          id: existing.id,
          status: input.status,
          duration_sec: input.duration_sec,
          recording_url: input.recording_url,
          user_id: userId,
        });
        // задача — когда звонок стал пропущенным; повтор «пропущен» её не ставит
        if (
          link.missed_task &&
          existing.deal_id &&
          existing.direction === 'incoming' &&
          existing.status !== 'missed' &&
          input.status === 'missed'
        )
          callbackTask(db, existing.deal_id, userId, event);
        changed();
      } else if (
        existing.direction === 'outgoing' &&
        input.direction === 'outgoing' &&
        raiseStatus(db, existing, input.status, input.error_text) !== existing.status
      )
        changed();
      return {
        id: existing.id,
        deal_id: existing.deal_id,
        inbox_lead_id: existing.inbox_lead_id,
        ...(existing.chat_id && { chat_id: existing.chat_id }),
        created: false,
      };
    }
    const target = resolveTarget(db, {
      link,
      peer: input.peer,
      channel: input.channel,
      dealId: input.deal_id,
      contactId: input.contact_id,
      peerName: input.peer_name,
    });
    const createdAt = input.created_at || sqlTime(new Date());
    const replyTo = input.reply_to
      ? (db.prepare(EXISTING_SQL).get({ link: link.id, external: input.reply_to })?.id ?? null)
      : null;
    // новое — только входящее сообщение; звонки и исходящие сразу просмотрены
    const unseen = !input.history && input.kind === 'message' && input.direction === 'incoming';
    const id = Number(
      db.prepare(INSERT_SQL).run({
        deal_id: target.dealId,
        inbox_lead_id: target.inboxLeadId,
        chat_id: target.chatId ?? null,
        user_id: userId,
        kind: input.kind,
        direction: input.direction,
        body: input.body,
        created_at: createdAt,
        integration_id: link.id,
        external_id: input.external_id,
        channel: input.channel,
        peer: input.peer || null,
        // ключ разговора окна чата (server/comms/thread-key.js): заявка «Входящих» уносит его в сделку при принятии
        conv_key: threadKey(link.id, input.channel, input.peer),
        contact_id: target.contactId,
        status: input.status,
        duration_sec: input.duration_sec,
        recording_url: input.recording_url,
        reply_to_id: replyTo,
        external_files_json: JSON.stringify(input.external_files || []),
        seen_at: unseen ? null : createdAt,
        error_text: input.error_text ?? null,
      }).lastInsertRowid,
    );
    if (link.missed_task && target.dealId && missedNow(input.status)) callbackTask(db, target.dealId, userId, event);
    // ждущим запросам окна чата и плашек: событие уходит им после этой транзакции
    live.collect({
      what: 'new',
      communication_id: id,
      deal_id: target.dealId,
      inbox_lead_id: target.inboxLeadId,
      chat_id: target.chatId,
    });
    return {
      id,
      deal_id: target.dealId,
      inbox_lead_id: target.inboxLeadId,
      ...(target.chatId && { chat_id: target.chatId }),
      created: true,
    };
  })();
  live.publish();
  if (saved.created && !input.history) scheduleAutoReply(db, link, input, saved.id);
  return saved;
}

// статус отправленного: поднимать ли current до next
const raises = (current, next) =>
  next === 'failed'
    ? current == null || ['pending', 'sent', 'failed'].includes(current)
    : RANK[next] > RANK[current ?? 'pending'];

// поднять статус исходящего сообщения; текст ошибки — только у failed. Ответ — статус после правки
function raiseStatus(db, message, next, error) {
  if (!next || !raises(message.status, next)) return message.status;
  db.prepare('UPDATE deal_communications SET status=?,error_text=? WHERE id=?').run(
    next,
    next === 'failed' ? error : null,
    message.id,
  );
  return next;
}

// номер события подключения (integration_id, external_id) занят: уникальный индекс idx_deal_communications_external
// сработал раньше проверки (её строки не увидели: базу пишут и загрузчики tools/import) — тот же 409, что у проверки,
// а не 500
export const DUPLICATE_EXTERNAL = 'external_id уже занят другим событием подключения';
export const duplicateExternal = error =>
  error?.code === 'SQLITE_CONSTRAINT_UNIQUE' && /deal_communications\.external_id/.test(String(error.message));

// ошибка проверки или привязки (status у ошибки) — ответ мостику; остальное — общему обработчику ошибок
const answer = (res, run) => {
  try {
    return run();
  } catch (error) {
    if (error?.status >= 400 && error.status < 500) return fail(res, error.status, error.message);
    if (duplicateExternal(error)) return fail(res, 409, DUPLICATE_EXTERNAL);
    throw error;
  }
};

export function registerCommsApi(app, db, { requireKey, event }) {
  // личный ключ сотрудника проходит правило (прав сверх входа не нужно), но подключения у него нет — 403 ниже
  const rule = keyRule({ rights: [] });
  const linkOf = (req, res, next) => {
    const link = keyFeedsComms(req.apiKey) ? db.prepare(LINK_SQL).get({ key: req.apiKey.id }) : null;
    if (!link) return fail(res, 403, 'Ключ не привязан к подключению');
    if (!link.active) return fail(res, 403, 'Подключение выключено');
    req.commsLink = link;
    next();
  };
  const reply = (res, saved) =>
    res
      .status(saved.created ? 201 : 200)
      .json(
        saved.chat_id
          ? { id: saved.id, chat_id: saved.chat_id }
          : saved.deal_id
            ? { id: saved.id, deal_id: saved.deal_id }
            : { id: saved.id, inbox_lead_id: saved.inbox_lead_id },
      );

  app.post('/api/v1/channel-status', requireKey('comms:write'), rule, linkOf, (req, res) =>
    answer(res, () => {
      const { channel, status } = bodyOf(req);
      const link = req.commsLink;
      const channels = channelsOf(link);
      const item = channels.find(c => c.code === channel);
      if (link.kind !== 'messaging' || !item) bad('Канала нет в подключении');
      if (!['online', 'offline', 'reauth'].includes(status)) bad('Проверьте состояние канала');
      // Время ставит CRM. Тексты ошибок и сведения о собеседниках не сохраняем.
      item.status = status;
      item.status_at = sqlTime(new Date());
      db.prepare('UPDATE integration_links SET channels_json=? WHERE id=?').run(JSON.stringify(channels), link.id);
      res.json({ channel, status, status_at: item.status_at });
    }),
  );

  app.post('/api/v1/calls', requireKey('comms:write'), rule, linkOf, (req, res) =>
    answer(res, () => reply(res, saveCommunication(db, req.commsLink, callInput(bodyOf(req)), { event }))),
  );

  app.post('/api/v1/messages', requireKey('comms:write'), rule, linkOf, (req, res) =>
    answer(res, () => {
      const body = bodyOf(req);
      // письмо — только в подключении почты, подключение почты принимает только письма
      if (body.channel === 'email' || req.commsLink.kind === 'mail') {
        if (body.channel !== 'email' || req.commsLink.kind !== 'mail') bad('Канала нет в подключении');
        const saved = saveMail(db, req.commsLink, mailInput(req.commsLink, body));
        if (saved.ignored) return res.status(202).json({ ignored: saved.ignored });
        return reply(res, saved);
      }
      return reply(res, saveCommunication(db, req.commsLink, messageInput(req.commsLink, body), { event }));
    }),
  );

  // вложения письма файлами (server/comms/mail-files.js)
  registerMailFiles(app, { requireKey, rule, linkOf });

  // статус и (необязательно) номер сообщения у сервиса: external_id записывается, только пока его нет, — по нему
  // потом находятся reply_to и повтор POST; номер, занятый другой записью подключения, — 409
  app.patch('/api/v1/messages/:id', requireKey('comms:write'), rule, linkOf, (req, res) =>
    answer(res, () => {
      const body = bodyOf(req);
      const hasStatus = body.status != null;
      const hasExternal = body.external_id != null;
      if ((hasStatus && !PATCH_STATUSES.has(body.status)) || (!hasStatus && !hasExternal))
        bad('status — sent, delivered, read или failed');
      const external = hasExternal ? externalId(body.external_id) : null;
      const id = positiveId(req.params.id);
      const link = req.commsLink.id;
      const live = collectComms();
      const result = db.transaction(() => {
        const message = id && db.prepare(OWN_MESSAGE_SQL).get({ id, link });
        if (!message) return null;
        // у почты нет «доставлено» и «прочитано»: только отправлено или ошибка
        if (message.kind === 'email' && hasStatus && body.status !== 'sent' && body.status !== 'failed')
          bad('status письма — sent или failed');
        if (external && message.external_id == null) {
          if (db.prepare(EXISTING_SQL).get({ link, external })) throw new CommsError(409, DUPLICATE_EXTERNAL);
          db.prepare('UPDATE deal_communications SET external_id=? WHERE id=?').run(external, id);
        }
        const status = raiseStatus(db, message, hasStatus ? body.status : null, errorText(body.error));
        if (status !== message.status)
          live.collect({
            what: 'status',
            communication_id: id,
            deal_id: message.deal_id,
            inbox_lead_id: message.inbox_lead_id,
            chat_id: message.chat_id,
          });
        return { id, status };
      })();
      live.publish();
      if (!result) return fail(res, 404, 'Сообщение не найдено');
      res.json(result);
    }),
  );
}
