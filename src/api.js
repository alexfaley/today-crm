// today CRM: запросы к серверу. api — один запрос; apiPage — страница списка с общим числом записей.
import { lang, t } from './i18n.js';
import { appPath } from './app-base.js';
import { UNDO_EVENT } from './UndoToast.jsx';
import { errorText } from './api-error.js';
import { forgetPrefetched, prefetch } from './prefetch.js';
import { forgetStagesOnWrite } from './all-stages.js';

// сервер занят (429, 503 с Retry-After): запрос до него не дошёл, поэтому повторить можно любой — ждём и повторяем
// до трёх раз, дальше показываем ошибку сервера («Повторите через N с»)
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// идёт ли запись потока (загрузка таблицы '1' или копирование сделок 'copy'): ответы сервера на это время несут
// X-Writing (server/write-gate.js)
let writing = false;
const retryText = response => Number(response.headers.get('Retry-After')) || 10;
// уведомление без кнопки «Отменить» в готовом компоненте UndoToast
const notice = label =>
  window.dispatchEvent(new CustomEvent(UNDO_EVENT, { detail: { label, token: 'notice-' + Date.now(), note: true } }));
const WRITE_WAIT_MS = 3000;
const TAB = Math.random().toString(36).slice(2, 12) || 'tab';
async function request(path, options = {}) {
  // запись в CRM — заранее загруженные карточки устарели (src/prefetch.js)
  const write = (options.method || 'GET').toUpperCase() !== 'GET';
  if (write) forgetPrefetched();
  let response;
  // запись ждёт ворот загрузки дольше 3 с: сказать, чего ждём, а не оставлять человека без ответа
  const slow = write
    ? setTimeout(
        () =>
          writing &&
          notice(
            writing === 'copy'
              ? t('Сохранение ждёт окончания копирования сделок')
              : t('Сохранение ждёт окончания загрузки таблицы'),
          ),
        WRITE_WAIT_MS,
      )
    : 0;
  for (let attempt = 0; ; attempt++) {
    response = await fetch(appPath('/api' + path), {
      credentials: 'same-origin',
      // язык интерфейса — серверу: тексты отчётов «Директору» и т. п. он собирает на этом языке
      // X-Tab — номер вкладки: поиск в одной вкладке не вытесняет поиск в другой и поиск агента (server/search-thread.js)
      headers: { 'Content-Type': 'application/json', 'X-Lang': lang(), 'X-Tab': TAB },
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    // '1' — идёт загрузка таблицы, 'copy' — копирование сделок (server/write-gate.js)
    writing = ['1', 'copy'].includes(response.headers.get('X-Writing')) ? response.headers.get('X-Writing') : false;
    const retryAfter = Number(response.headers.get('Retry-After'));
    if (![429, 503].includes(response.status) || !(retryAfter > 0) || retryAfter > 10 || attempt >= 3) break;
    await pause(retryAfter * 1000);
  }
  clearTimeout(slow);
  // ворота записи отказали (503 с X-Writing): понятное сообщение вместо общей ошибки
  if (write && response.status === 503 && writing)
    notice(
      writing === 'copy'
        ? t('Идёт копирование сделок, сохраните ещё раз через {0} с', { 0: retryText(response) })
        : t('Идёт загрузка таблицы, сохраните ещё раз через {0} с', { 0: retryText(response) }),
    );
  // после записи: этапы для «Все сделки» перечитать (чтение, начатое до ответа, могло получить старые)
  if (write) forgetStagesOnWrite(path);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    // 409 «Такой контакт уже есть»: найденная запись идёт с ошибкой, форма предлагает выбор (src/duplicate-ask.js)
    throw Object.assign(new Error(errorText(response.status, data)), {
      status: response.status,
      duplicate: data.duplicate || null,
    });
  }
  return response;
}

export async function api(path, options = {}) {
  const data = await (await request(path, options)).json();
  // действие, которое можно вернуть (удаление, перенос, массовое): сервер прислал отметку — показываем «Отменить»
  if (data?.undo) window.dispatchEvent(new CustomEvent(UNDO_EVENT, { detail: data.undo }));
  return data;
}

// страница списка: { items, total, next } — next есть, пока сервер не отдал всё
export async function apiPage(path, options = {}) {
  const response = await request(path, options);
  const items = await response.json();
  const total = Number(response.headers.get('X-Total-Count'));
  const next = response.headers.get('X-Next-Offset');
  // before — курсор следующей страницы по ключу (переписка сделки, X-Next-Before); нет — раньше ничего
  const before = response.headers.get('X-Next-Before');
  return {
    items,
    total: Number.isFinite(total) ? total : items.length,
    next: next == null ? null : Number(next),
    before: before == null ? null : Number(before),
  };
}

// заранее загрузить ответ на GET path (курсор задержался на сделке): src/prefetch.js
export const prefetchApi = path => prefetch(path, api);
