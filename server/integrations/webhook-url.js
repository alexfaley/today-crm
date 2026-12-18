// today CRM: куда можно слать вебхуки. Только https на публичный адрес: локальные и служебные сети закрыты, чтобы
// вебхук нельзя было направить внутрь сервера или его сети (SSRF). Свои внутренние адреса (n8n в той же сети)
// администратор разрешает списком TODAY_CRM_WEBHOOK_ALLOWED_HOSTS, все — TODAY_CRM_ALLOW_LOCAL_WEBHOOKS=1.
// Те же правила у всех исходящих запросов CRM по адресу со стороны: вебхуки, запись звонка и вложения сервиса
// (server/comms/recording.js) — адрес проверяется, имя резолвится перед каждым запросом, соединение идёт ровно
// на проверенный адрес (pinnedLookup). У записи и вложений свой список разрешённых внутренних имён
// (mediaHostAllowed): список вебхуков их не открывает — иначе держатель ключа мостика читал бы внутренние адреса
// через поток записи.
import dns from 'node:dns';
import { isIP } from 'node:net';
import { setting, settingOn } from '../env.js';

export const MAX_WEBHOOK_URL = 2048;
// предел ожидания ответа на исходящий запрос
export const OUTBOUND_TIMEOUT_MS = 5000;

const inList = (name, hostname) =>
  (setting(name) || '').split(',').some(host => host.trim().toLowerCase() === hostname.toLowerCase());

export const hostAllowedLocally = hostname =>
  settingOn('ALLOW_LOCAL_WEBHOOKS') || inList('WEBHOOK_ALLOWED_HOSTS', hostname);

// запись звонка и вложения сервиса: TODAY_CRM_COMMS_MEDIA_ALLOWED_HOSTS — только для тестов (сервис теста на
// 127.0.0.1); на боевом не задаётся, по умолчанию пусто: только https на публичный адрес
export const mediaHostAllowed = hostname => inList('COMMS_MEDIA_ALLOWED_HOSTS', hostname);

// закрытые диапазоны IPv4: [первые октеты, длина маски] — частные сети (RFC 1918), сеть операторов (RFC 6598),
// служебные и документационные (RFC 5736, 5737, 7526, 2544), локальные адреса, петля, групповые и зарезервированные
const BLOCKED_V4 = [
  [[0], 8],
  [[10], 8],
  [[127], 8],
  [[100, 64], 10],
  [[169, 254], 16],
  [[172, 16], 12],
  [[192, 0], 16],
  [[192, 88, 99], 24],
  [[192, 168], 16],
  [[198, 18], 15],
  [[198, 51, 100], 24],
  [[203, 0, 113], 24],
  [[224], 3],
];
const toNumber = octets => octets.reduce((sum, part) => sum * 256 + part, 0);
const inRange = (value, [start, bits]) => {
  const base = toNumber([...start, 0, 0, 0].slice(0, 4));
  return value >= base && value < base + 2 ** (32 - bits);
};

export function isPublicIPv4(address) {
  if (isIP(address) !== 4) return false;
  const value = toNumber(address.split('.').map(Number));
  return !BLOCKED_V4.some(range => inRange(value, range));
}

// адрес годится: allowed(hostname) — список внутренних имён, которым можно http и частный адрес
export function isAllowedOutboundUrl(raw, allowed) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const local = allowed(url.hostname);
  const protocols = local ? ['https:', 'http:'] : ['https:'];
  if (!protocols.includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) return false;
  if (url.hostname.includes(':')) return false; // IPv6 не принимаем: проверить, что он публичный, сложнее
  if (!local && /(^|\.)localhost$/i.test(url.hostname)) return false;
  if (!local && isIP(url.hostname) === 4 && !isPublicIPv4(url.hostname)) return false;
  return raw.length <= MAX_WEBHOOK_URL;
}
export const isAllowedWebhookUrl = raw => isAllowedOutboundUrl(raw, hostAllowedLocally);
export const isAllowedMediaUrl = raw => isAllowedOutboundUrl(raw, mediaHostAllowed);

// адрес проверяется ещё раз перед запросом: имя могло начать указывать на внутренний адрес после сохранения.
// dns.promises.lookup — во время вызова (тест подменяет его). allowed — список внутренних имён (по умолчанию вебхуков).
// Ответ — проверенный IPv4
export async function resolvePublicAddress(url, allowed = hostAllowedLocally) {
  const found = await dns.promises.lookup(url.hostname, { all: true, family: 4 });
  const local = allowed(url.hostname);
  if (!found.length || (!local && found.some(item => !isPublicIPv4(item.address))))
    throw new Error('Адрес должен вести на публичный IPv4-адрес или разрешённый хост');
  return found[0].address;
}

// lookup для http.request: соединение только с проверенным адресом, без второго обращения к DNS. Node с
// autoSelectFamily просит список (all: true) — отвечаем в нужной форме
export const pinnedLookup = address => (_host, options, callback) =>
  options?.all ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4);
