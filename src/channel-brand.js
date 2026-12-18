// today CRM: канал переписки по коду — чей это мессенджер и как канал назвало подключение. У подключения с несколькими
// аккаунтами мессенджера у каждого аккаунта свой канал: telegram_<номер бота>, tg_personal_<номер аккаунта>. Значок
// у них — Telegram, а название — то, которым подключение назвало аккаунт (/api/me → comms.channels): по нему сотрудник
// выбирает, с какого аккаунта писать. Модуль без зависимостей: значок канала нужен и на карточке воронки.
// Сторож — tests/comms-view.test.js
export const channelBrand = code =>
  code === 'whatsapp' ? 'whatsapp' : /^(telegram|tg_personal)(_\d+)?$/.test(code || '') ? 'telegram' : null;

const names = new Map();
// каналы из /api/me (src/access.js, writeChannels): [{ code, title }]
export function nameChannels(channels) {
  names.clear();
  for (const channel of channels) if (channel?.code && channel.title) names.set(channel.code, channel.title);
}
export const channelName = code => names.get(code) || '';
