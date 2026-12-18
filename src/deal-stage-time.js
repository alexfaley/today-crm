import { tn } from './i18n.js';

const DAY_MS = 86_400_000;

// сколько дней сделка стоит на этапе; метка из базы — UTC без пояса
export function stageDuration(stageSince, now = new Date()) {
  if (!stageSince) return '';
  const iso = stageSince.includes('T') ? stageSince : `${stageSince.replace(' ', 'T')}Z`;
  const since = new Date(iso).getTime();
  if (Number.isNaN(since)) return '';
  const days = Math.max(0, Math.floor((now.getTime() - since) / DAY_MS));
  return days + ' ' + tn(days, 'день', 'дня', 'дней');
}
