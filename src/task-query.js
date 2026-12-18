// today CRM: параметры запроса задач для сервера (server/task-query.js) из вкладки, фильтра и поиска экрана.
// Сроки («Сегодня», «Эта неделя», свои даты) считаются здесь, по часам пользователя, и уходят интервалами UTC.
import { emptyTaskFilter, periodOf, taskPeriods } from './task-filter.js';

// день «ГГГГ-ММ-ДД» по местному времени → [начало, конец] в UTC
const dayStart = day => new Date(`${day}T00:00:00`).toISOString();
const dayEnd = day => new Date(new Date(`${day}T00:00:00`).getTime() + 86400000 - 1).toISOString();
const localDay = d =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function taskParams({ state = 'open', filter = {}, search = '', now = new Date() } = {}) {
  const f = { ...emptyTaskFilter, ...filter };
  const p = new URLSearchParams();
  p.set('state', state);
  // «сегодня» по часам пользователя: вкладка «На сегодня» и важные задачи на сегодня первыми в выдаче
  const day = localDay(now);
  p.set('today', `${dayStart(day)}~${dayEnd(day)}`);
  const join = values => values.map(String).join(',');
  if (f.owners.length) p.set('owners', join(f.owners));
  if (f.authors.length) p.set('authors', join(f.authors));
  if (f.types.length) p.set('types', join(f.types));
  if (f.pipelines.length) p.set('pipelines', join(f.pipelines));
  if (f.owner) p.set('owner', f.owner);
  if (f.type) p.set('type', f.type);
  if (f.pipeline) p.set('pipeline', f.pipeline);
  if (f.stage) p.set('stage', f.stage);
  if (f.important) p.set('important', '1');
  const due = (f.duePeriods || [])
    .filter(k => taskPeriods.some(([key]) => key === k))
    .map(k => periodOf(k, now))
    .map(([a, b]) => `${dayStart(a)}~${dayEnd(b)}`);
  if (f.dueFrom || f.dueTo) due.push(`${f.dueFrom ? dayStart(f.dueFrom) : ''}~${f.dueTo ? dayEnd(f.dueTo) : ''}`);
  if (due.length) p.set('due', due.join(';'));
  if (f.preset) p.set('preset', f.preset);
  if (search.trim()) p.set('q', search.trim());
  return p;
}
