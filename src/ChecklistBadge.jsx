// Счётчик пунктов чек-листа «2/5» в строке задачи:
// значок и цифры мелким серым, все отмечены — зелёным; без пунктов — ничего.
// useChecklistCounts — счётчик строки: с сервера (checklist_total, checklist_done), пока блок задачи не сообщил свой
import { useEffect, useState } from 'react';
import { t } from './i18n.js';
import { Checklist } from './icons.jsx';
import './task-inline.css';

export default function ChecklistBadge({ total, done }) {
  if (!total) return null;
  return (
    <span
      className={'task-badge' + (done >= total ? ' is-all' : '')}
      title={t('Чек-лист: отмечено {0} из {1}', { 0: done, 1: total })}
    >
      <Checklist size="sm" />
      {done}/{total}
    </span>
  );
}

export function useChecklistCounts(task) {
  const total = Number(task.checklist_total) || 0,
    done = Number(task.checklist_done) || 0;
  const [live, setLive] = useState(null);
  // пришли новые данные с сервера — верим им
  useEffect(() => setLive(null), [total, done]);
  return [live || { total, done }, setLive];
}
