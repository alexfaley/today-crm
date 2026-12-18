import { readLocalJson, writeLocalJson } from './storage.js';
// today CRM: недавно открытые сделки, контакты и компании — для подменю «Поиск».
// Хранятся в этом браузере, у каждого пользователя свои; последние сверху, не больше восьми, повторы схлопываются.
const LIMIT = 8;
const keyFor = userId => `today.recent.${userId}`;

export function readRecent(userId) {
  const list = readLocalJson(keyFor(userId), []);
  return Array.isArray(list) ? list.filter(item => item && item.kind && item.id) : [];
}

export function rememberRecent(userId, kind, id, name) {
  if (!userId || !id) return;
  const next = [
    { kind, id: Number(id), name: String(name || '').substring(0, 120) },
    ...readRecent(userId).filter(item => !(item.kind === kind && item.id === Number(id))),
  ].slice(0, LIMIT);
  writeLocalJson(keyFor(userId), next);
}
