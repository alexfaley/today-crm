// today CRM: история изменений карточки (сделка, контакт, компания) страницами. Карточка приносит последние
// изменения и общее число (activity_total, server/activity-page.js); более ранние лента дозагружает по кнопке
// до самого раннего загруженного. Всё, что уже было на экране, остаётся: новые события сдвигают первую страницу
// карточки, но промежутка в ленте от этого не появляется.
import { useMemo, useState } from 'react';
import { apiPage } from './api.js';
import { commsOnScreen, commsWithPage, mergeById as merge } from './comms-feed.js';

export const ACTIVITY_PAGE = 100;

// path — «/deals/12/activity»; activity и total — из карточки
export function useActivityFeed(path, activity = [], total = activity.length) {
  const [kept, setKept] = useState({ path, items: [] }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const items = useMemo(() => merge(activity, kept.path === path ? kept.items : []), [activity, kept, path]);
  const left = Math.max(0, (Number(total) || 0) - items.length);
  const more = async () => {
    if (busy || !left || !items.length) return;
    setBusy(true);
    setError('');
    try {
      const page = await apiPage(`${path}?before=${items[items.length - 1].id}&limit=${ACTIVITY_PAGE}`);
      setKept({ path, items: merge(items, page.items) });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return { items, total: Math.max(Number(total) || 0, items.length), left, more, busy, error };
}

// переписка сделки страницами: карточка несёт последние 30 записей
// и курсор communications_before, более ранние — по кнопке страницами GET /deals/:id/communications?before=
// (server/routes/deals.js). Число записей не считается: кнопка есть, пока сервер даёт курсор
export function useCommsFeed(dealId, communications = [], before = null) {
  const [kept, setKept] = useState({ dealId, items: [], before: undefined }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const mine = kept.dealId === dealId;
  const items = useMemo(() => commsOnScreen(communications, mine ? kept.items : []), [communications, kept, mine]);
  const cursor = mine && kept.before !== undefined ? kept.before : before;
  const more = async () => {
    if (busy || !cursor) return;
    setBusy(true);
    setError('');
    try {
      const page = await apiPage(`/deals/${dealId}/communications?before=${cursor}`);
      // вместе со страницей — всё, что на экране, и записи карточки: её окно сдвигается с новыми сообщениями
      setKept({ dealId, ...commsWithPage(items, page) });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return { items, left: !!cursor, more, busy, error };
}
