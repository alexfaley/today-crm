import { t } from './i18n.js';

// Оба перехода проходят через обработчик маршрутов CRM, в том числе при возврате браузером.
export function followTelegramLink(event) {
  if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  window.history.pushState(null, '', event.currentTarget.href);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export const telegramBusy = error =>
  error.status === 400 && error.message === t('Дождитесь завершения предыдущей операции.');

// Мост отвечает так до начала операции, в том числе во время проверки связи.
// При сетевой ошибке или другом ответе повторять импорт небезопасно.
export async function telegram(fields, view = 'settings', signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await send(fields, view, signal);
    } catch (error) {
      if (
        attempt >= 10 ||
        !telegramBusy(error) ||
        !['dialogs', 'historyList', 'history', 'filter', 'groups', 'groupFilter'].includes(fields?.action)
      )
        throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(250 * 2 ** attempt, 2000)));
    }
  }
}

async function send(fields, view, signal) {
  const response = await fetch('/telegram/', {
    headers: { 'X-Telegram-View': view },
    method: fields ? 'POST' : 'GET',
    body: fields ? new URLSearchParams(fields) : undefined,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result)
    throw Object.assign(new Error(t(result?.error || t('Не удалось обновить настройки Telegram.'))), {
      status: response.status,
    });
  return result;
}
export function chatLabel(item) {
  return item.name || (item.username ? '@' + item.username : 'ID ' + item.id);
}
export function matchesChat(item, query) {
  return (chatLabel(item) + ' @' + item.username).toLowerCase().includes(query.trim().toLowerCase());
}
