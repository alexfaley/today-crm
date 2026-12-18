// today CRM: подменю «Задачи»: те же вкладки, что на экране задач, «Важные задачи» первыми;
// внизу — сделки без задач и «+ Новая задача». Счётчики — того же списка, который откроется: просроченные — магента, на сегодня —
// зелёный, сделки без задач — жёлтый, как плашки на карточках доски; важные и активные — просто числом.
import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import { apiPage } from './api.js';
import { taskParams } from './task-query.js';
import { dealParams } from './deal-query.js';
import { emptyDealFilter } from './deal-filter-match.js';
import { emptyTaskFilter, myTaskFilter } from './task-filter.js';
import SectionMenu from './SectionMenu.jsx';
import { appPath } from './app-base.js';
import { pathForView } from './route.js';
import { encodeFilter, withQuery } from './share-url.js';

export const noTaskDealsFilter = { ...emptyDealFilter, preset: 'open', tasks: 'none' };

// адрес пункта («Открыть в новой вкладке» по правой кнопке): тот же список, что открывает щелчок
// (pickTasksMenu в main.jsx), — вкладка в state, условия в f относительно «Моих задач» (src/share-url.js)
export function tasksMenuHref(key, userId) {
  const mine = myTaskFilter(userId);
  if (key === 'new') return undefined;
  if (key === 'noTasks')
    return withQuery(appPath('/deals/all'), { f: encodeFilter(noTaskDealsFilter, emptyDealFilter) });
  if (key === 'important')
    return withQuery(pathForView('tasks'), { f: encodeFilter({ ...mine, important: true }, mine) });
  return withQuery(pathForView('tasks'), { state: key === 'open' ? '' : key });
}

const ITEMS = [
  ['important', t('Важные задачи'), 'is-plain'],
  ['open', t('Активные'), 'is-plain'],
  ['overdue', t('Просроченные'), 'is-overdue'],
  ['today', t('На сегодня'), 'is-today'],
  ['done', t('Завершённые'), null],
  ['all', t('Все'), null],
  ['noTasks', t('Сделки без задач'), 'is-none'],
  ['new', t('Новая задача'), null],
];

const total = async path => {
  try {
    return (await apiPage(path)).total;
  } catch {
    return null; // нет числа — пункт без счётчика
  }
};

export default function TasksMenu({ userId, current, onPick }) {
  const [counts, setCounts] = useState({});
  useEffect(() => {
    let live = true;
    // цифры считаются по «Мои задачи»: на них открывается список
    const tasks = (state, filter = myTaskFilter(userId)) => total(`/tasks?${taskParams({ state, filter })}&limit=1`);
    Promise.all([
      // важные — личный раздел: только мои
      tasks('open', { ...emptyTaskFilter, important: true, owners: [String(userId)] }),
      tasks('open'),
      tasks('overdue'),
      tasks('today'),
      total(`/deals?${dealParams({ filter: noTaskDealsFilter })}&limit=1`),
    ]).then(([important, open, overdue, today, noTasks]) => {
      if (live) setCounts({ important, open, overdue, today, noTasks });
    });
    return () => {
      live = false;
    };
  }, [userId]);
  return (
    <SectionMenu
      title={t('ЗАДАЧИ')}
      current={current}
      onPick={onPick}
      items={ITEMS.map(([key, label, tone]) => ({
        key,
        label,
        tone,
        count: tone ? counts[key] : null,
        action: key === 'new',
        href: tasksMenuHref(key, userId),
      }))}
    />
  );
}
