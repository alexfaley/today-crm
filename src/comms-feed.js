// today CRM: переписка сделки на экране. Карточка несёт последние 30
// записей, более ранние лента догружает страницами (src/activity-feed.js, useCommsFeed). Новое сообщение обновляет
// карточку и сдвигает её окно, поэтому вместе со страницей запоминается всё, что уже было на экране, — и записи
// карточки тоже: иначе прежняя самая старая запись карточки пропала бы между окном и страницей. Сторож —
// tests/comms-feed.test.js
const byIdDesc = (a, b) => b.id - a.id;

// списки записей одним списком: без повторов по номеру, новые сверху
export function mergeById(...lists) {
  const seen = new Map();
  for (const list of lists) for (const item of list) if (!seen.has(item.id)) seen.set(item.id, item);
  return [...seen.values()].sort(byIdDesc);
}

// на экране: записи карточки и всё, что запомнено со страниц
export const commsOnScreen = (card, kept) => mergeById(card, kept);

// пришла страница «раньше»: запоминается экран вместе с ней и курсор следующей страницы
export const commsWithPage = (onScreen, page) => ({ items: mergeById(onScreen, page.items), before: page.before });
