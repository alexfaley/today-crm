// today CRM: подключение звонков и переписки — проверка полей формы
// «Настройки → Интеграции» и признак кнопок «Позвонить» и «Написать» для /api/me. Маршруты — в
// server/integrations/admin-routes.js. Подключение — связка своего вебхука (действия из CRM уходят мостику) и общего
// ключа comms:write (мостик присылает звонки и сообщения, server/comms/api.js) с подписью для людей.
import { cleanText } from '../integrations/http.js';
import { isAllowedWebhookUrl, MAX_WEBHOOK_URL } from '../integrations/webhook-url.js';
import { parseJsonList } from '../../src/json.js';
import { isAddress } from './mail.js';
import { DAILY_JOIN, dailyBalance } from './limits.js';
import { MAY_USE_MESSENGER_SQL, NOT_GUEST_SQL, mayUseMailbox } from '../access/policy.js';

export const LINK_KINDS = ['telephony', 'messaging', 'mail'];
// событие вебхука подключения по виду: «Позвонить» — call.requested, «Написать» и письмо — message.send
// (server/comms/actions.js)
export const LINK_EVENT = { telephony: 'call.requested', messaging: 'message.send', mail: 'message.send' };
// у подключения почты один канал — сама почта
export const MAIL_CHANNELS = Object.freeze([Object.freeze({ code: 'email', title: 'Почта' })]);
export const MAX_NAME = 120;
export const MAX_CHANNELS = 10;
export const MAX_CHANNEL_TITLE = 40;
// код канала — латиница, цифры, _ и -: он уходит мостику в message.send и приходит обратно в событиях
export const CHANNEL_CODE = /^[a-z0-9_-]{1,32}$/;

// каналы подключения [{ code, title }]; строка, записанная раньше (тесты, ручная правка базы), — код без подписи
export const channelsOf = link =>
  parseJsonList(link.channels_json)
    .map(item => (typeof item === 'string' ? { code: item, title: item } : item))
    .filter(item => item && typeof item.code === 'string' && item.code)
    .map(item => ({
      code: item.code,
      title: typeof item.title === 'string' && item.title ? item.title : item.code,
      ...(item.status && typeof item.status_at === 'string' && { status: item.status, status_at: item.status_at }),
    }));

// Мост подтверждает связь каждые пять минут. После пропуска двух подтверждений
// не показываем давно остановившийся мост в сети. Старые мостики состояния не присылали.
export const visibleChannels = link =>
  channelsOf(link).map(channel =>
    channel.status === 'online' &&
    (!link.active || Date.now() - Date.parse(channel.status_at.replace(' ', 'T') + 'Z') >= 600000)
      ? { ...channel, status: 'offline' }
      : channel,
  );

// строка длиной 1..max после обрезки пробелов; длиннее — ошибка (cleanText обрезал бы молча)
const exactText = (value, max) => {
  const text = cleanText(value, max + 1);
  return text && text.length <= max ? text : null;
};

function channelsInput(value) {
  if (!Array.isArray(value) || value.length > MAX_CHANNELS) return null;
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return null;
    const code = typeof item.code === 'string' ? item.code.trim() : '';
    const title = exactText(item.title, MAX_CHANNEL_TITLE);
    if (!CHANNEL_CODE.test(code) || !title || seen.has(code)) return null;
    seen.add(code);
    out.push({ code, title });
  }
  return out;
}

// ящик подключения почты: адрес, общий или личный (сотрудник — включённый, не гость), заявка с незнакомого адреса
function mailInput(db, body, old, has) {
  const bad = error => ({ error });
  let mailbox = old?.mailbox ?? '';
  if (has('mailbox') || !old) {
    mailbox = cleanText(body.mailbox, 255).toLowerCase();
    if (!isAddress(mailbox)) return bad('Проверьте адрес ящика');
  }
  const personal = has('personal') ? body.personal : old ? !!old.mail_personal : false;
  const inbox = has('inbox_unknown') ? body.inbox_unknown : old ? !!old.mail_inbox : true;
  if (typeof personal !== 'boolean' || typeof inbox !== 'boolean') return bad('Проверьте галочки подключения');
  let owner = old?.mail_owner_id ?? null;
  if (has('owner_id')) owner = body.owner_id == null ? null : Number(body.owner_id);
  if (!personal) owner = null;
  else if (
    !Number.isSafeInteger(owner) ||
    !db
      .prepare(
        "SELECT 1 FROM users u WHERE u.id=? AND u.disabled_at IS NULL AND NOT EXISTS (SELECT 1 FROM roles r WHERE r.id=u.role_id AND r.kind='guest')",
      )
      .get(owner)
  )
    return bad('Выберите сотрудника, чей это ящик');
  return { value: { mailbox, mail_personal: personal, mail_owner_id: owner, mail_inbox: personal ? false : inbox } };
}

// поля подключения из тела запроса. old — прежняя строка при правке: не переданное поле остаётся прежним, вид не
// меняется. Ответ: { value: { name, kind, channels, url, pipeline_id, missed_task, active, mailbox, mail_personal,
// mail_owner_id, mail_inbox } } или { error }
export function linkInput(db, body, old = null) {
  const has = key => Object.hasOwn(body, key) && body[key] !== undefined;
  const bad = error => ({ error });
  const kind = old ? old.kind : body.kind;
  if (!LINK_KINDS.includes(kind)) return bad('Выберите вид: телефония, переписка или почта');
  if (old && has('kind') && body.kind !== old.kind) return bad('Вид подключения не меняется');
  const name = has('name') || !old ? exactText(body.name, MAX_NAME) : old.name;
  if (!name) return bad(`Укажите название до ${MAX_NAME} знаков`);
  let channels = old ? channelsOf(old) : [];
  if (kind === 'mail') channels = [...MAIL_CHANNELS];
  else if (has('channels') || !old) {
    channels = channelsInput(body.channels ?? []);
    if (!channels) return bad('Проверьте каналы: код — латиница и цифры, подпись до 40 знаков, без повторов');
  }
  if (kind === 'telephony' && channels.length) return bad('У телефонии каналов нет');
  if (kind === 'messaging' && !channels.length) return bad('Добавьте хотя бы один канал');
  let dailyLimit = old?.daily_limit ?? null;
  let senders;
  if (kind === 'messaging') {
    // Только мост меняет состояние, настройки могут изменить название и набор каналов.
    if (old && has('channels')) {
      const previous = channelsOf(old);
      channels = channels.map(item => ({ ...previous.find(c => c.code === item.code), ...item }));
    }
    if (has('daily_limit')) {
      dailyLimit = body.daily_limit === '' ? null : body.daily_limit;
      if (dailyLimit !== null && (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1))
        return bad('Дневной лимит должен быть положительным целым числом');
    }
    if (has('sender_ids')) {
      senders = body.sender_ids;
      if (
        !Array.isArray(senders) ||
        !senders.every(id => Number.isSafeInteger(id) && id > 0) ||
        db
          .prepare(
            `SELECT count(*) FROM users u WHERE u.id IN (SELECT value FROM json_each(?))
          AND u.disabled_at IS NULL AND ${NOT_GUEST_SQL}`,
          )
          .pluck()
          .get(JSON.stringify(senders)) !== senders.length
      )
        return bad('Выберите сотрудников без повторов');
    }
  }
  let url = old?.url ?? '';
  if (has('url') || !old) {
    url = cleanText(body.url, MAX_WEBHOOK_URL + 1);
    if (!isAllowedWebhookUrl(url)) return bad('Проверьте адрес мостика: нужен https на публичный адрес');
  }
  let pipelineId = old ? old.pipeline_id : null;
  if (has('pipeline_id') || !old) {
    pipelineId = Number(body.pipeline_id);
    const live =
      Number.isSafeInteger(pipelineId) &&
      db.prepare('SELECT 1 FROM pipelines WHERE id=? AND archived_at IS NULL').get(pipelineId);
    if (!live) return bad('Выберите рабочую воронку для заявок');
  }
  const flag = (key, fallback) => (has(key) ? body[key] : fallback);
  const missedTask = flag('missed_task', old ? !!old.missed_task : true),
    active = flag('active', old ? !!old.active : true);
  if (typeof missedTask !== 'boolean' || typeof active !== 'boolean') return bad('Проверьте галочки подключения');
  const mail =
    kind === 'mail'
      ? mailInput(db, body, old, has)
      : { value: { mailbox: null, mail_personal: false, mail_owner_id: null, mail_inbox: true } };
  if (mail.error) return mail;
  return {
    value: {
      name,
      kind,
      channels,
      url,
      pipeline_id: pipelineId,
      missed_task: missedTask,
      active,
      daily_limit: dailyLimit,
      sender_ids: senders,
      ...mail.value,
    },
  };
}

// кнопки «Позвонить» и «Написать» для /api/me: активные подключения, у которых вебхук включён и подписан на событие
// своего вида — те же условия, что у действий (LINKS_SQL в server/comms/actions.js), иначе кнопка ответила бы 409.
// Подключений единицы: один запрос, каналы склеиваются по коду, первым остаётся канал старшего подключения
const BUTTONS_SQL = `SELECT l.id,l.name,l.kind,l.channels_json,l.mailbox,l.mail_personal,l.mail_owner_id,
    l.active,l.daily_limit,d.sent
  FROM integration_links l
  JOIN webhook_endpoints w ON w.id=l.webhook_endpoint_id AND w.active=1
  ${DAILY_JOIN}
  WHERE l.active=1 AND (l.kind<>'messaging' OR ${MAY_USE_MESSENGER_SQL}) AND EXISTS (SELECT 1 FROM json_each(w.events_json)
    WHERE value=CASE l.kind WHEN 'telephony' THEN 'call.requested' ELSE 'message.send' END)
  ORDER BY l.id`;
// к CRM подключён мессенджер (хотя бы раз): в меню появляется раздел «Диалоги» (/api/me → chats). Подключений единицы
export const hasMessengers = db =>
  !!db.prepare("SELECT EXISTS(SELECT 1 FROM integration_links WHERE kind='messaging')").pluck().get();
export const NO_COMMS = Object.freeze({ call: false, channels: Object.freeze([]), mail: Object.freeze([]) });

// mail — ящики, с которых сотрудник userId может отправить письмо (общие и свой личный, mayUseMailbox): { id, name,
// mailbox }; первый — ящик нового письма по умолчанию
export function commsButtons(db, userId = null) {
  let call = false;
  const channels = new Map();
  const mail = [];
  for (const link of db.prepare(BUTTONS_SQL).all({ user: userId })) {
    if (link.kind === 'telephony') call = true;
    else if (link.kind === 'mail') {
      if (mayUseMailbox(userId, link)) mail.push({ id: link.id, name: link.name, mailbox: link.mailbox || '' });
    } else
      for (const channel of visibleChannels(link))
        if (!channels.has(channel.code)) channels.set(channel.code, { ...channel, ...dailyBalance(link) });
  }
  return { call, channels: [...channels.values()], mail };
}
