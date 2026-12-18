// today CRM: окно «Пригласить гостя» и список приглашений — выбор срока доступа, тело запроса
// POST /api/invites, подписи срока и статуса, полная ссылка приглашения. Срок разбирает и проверяет сервер
// (server/access/guest-access.js); здесь только то, что окно шлёт и показывает.
import { t, intlLocale } from './i18n.js';
import { appPath } from './app-base.js';

// выбор «Срок доступа»: ключ → подпись (переводится при показе). «Дата» открывает поле даты
// «Бессрочно» — своя строка: «Без срока» у задач переводится как срок выполнения (en «No due date»)
export const ACCESS_CHOICES = [
  ['forever', 'Бессрочно'],
  ['7', '7 дней'],
  ['14', '14 дней'],
  ['30', '30 дней'],
  ['90', '90 дней'],
  ['date', 'Дата'],
];
const DAYS = [7, 14, 30, 90];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// выбор окна → тело срока для сервера: { days } | { until } | { forever: true }; не выбрано или нет даты — null
export function accessBody(choice, date) {
  if (choice === 'forever') return { forever: true };
  if (choice === 'date') return typeof date === 'string' && DATE_RE.test(date) ? { until: date } : null;
  const days = Number(choice);
  return DAYS.includes(days) && String(days) === choice ? { days } : null;
}

// самая ранняя дата поля «Дата»: завтра по Москве (сервер не примет срок «до сегодня»). 'ГГГГ-ММ-ДД'
const MSK_OFFSET_MS = 3 * 3600 * 1000;
export const minAccessDate = (nowMs = Date.now()) =>
  new Date(nowMs + MSK_OFFSET_MS + 24 * 3600 * 1000).toISOString().slice(0, 10);

// срок приглашения в списке: «14 дней», «Бессрочно», «до 15 декабря 2026 г.»
export function accessLabel(access) {
  if (access?.forever === true) return t('Бессрочно');
  if (DAYS.includes(access?.days)) return t(`${access.days} дней`);
  if (typeof access?.until === 'string' && DATE_RE.test(access.until)) {
    const date = new Intl.DateTimeFormat(intlLocale(), {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(Date.parse(access.until + 'T00:00:00Z'));
    return t('до {0}', { 0: date });
  }
  return '—';
}

// подсказка под ссылкой: до какого времени она действует — expires_at из ответа POST /api/invites (секунды unix).
// Неделя или раньше, если доступ «до даты» кончается раньше; время московское, как срок доступа гостя
export function linkLifeText(expiresAt, nowMs = Date.now()) {
  if (!Number.isFinite(expiresAt)) return t('Ссылка одноразовая. Покажем её только сейчас.');
  const at = new Date(expiresAt * 1000);
  const year = date => new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Europe/Moscow' }).format(date);
  const when = new Intl.DateTimeFormat(intlLocale(), {
    day: 'numeric',
    month: 'long',
    ...(year(at) !== year(new Date(nowMs)) ? { year: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Moscow',
  }).format(at);
  return t('Ссылка одноразовая и действует до {0} (МСК). Покажем её только сейчас.', { 0: when });
}

const STATUS = {
  active: () => t('Действует'),
  accepted: () => t('Принято'),
  expired: () => t('Истекло'),
  revoked: () => t('Отозвано'),
};
// статус приглашения из GET /api/invites
export const inviteStatusText = status => (Object.hasOwn(STATUS, status) ? STATUS[status]() : '—');

// полная ссылка для гостя: адрес CRM + путь из ответа сервера (/invite/<токен>) с учётом папки установки
export const inviteUrl = path => `${location.origin}${appPath(path)}`;
