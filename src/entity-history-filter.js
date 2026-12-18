import { t } from './i18n.js';
import { isUpcomingTask } from './task-time.js';

// время в базе — UTC без пояса; пустое значение уходит в начало эпохи, то есть в конец ленты
function parseDate(value) {
  if (!value) return new Date(0);
  return new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
}

const SEARCH_FIELDS = ['event', 'body', 'title', 'task_type', 'completion_result', 'author', 'owner_name'];

// left — сколько ранних изменений ещё не загружено: на месте, где загруженные кончаются, встаёт строка type 'more'
export function entityHistoryItems(entity, kind, query = '', type = 'all', left = 0) {
  const activities = entity.activity ?? [];
  // событие создания самое раннее: пока ранние изменения не загружены, своё «создан» не дописываем
  const hasCreation = left > 0 || activities.some(item => /создан[а]?|импортирован[а]?/i.test(item.event));
  const oldest =
    left > 0 ? activities.reduce((first, next) => (next.id < first.id ? next : first), activities[0]) : null;
  // строка поиска без пробелов по краям, в нижнем регистре по правилам русского
  const needle = query.toLocaleLowerCase('ru-RU').trim();
  const searching = needle !== '' || type !== 'all';
  return [
    ...activities.map(entry => ({ ...entry, type: 'event', at: entry.created_at })),
    ...(oldest ? [{ id: -1, type: 'more', at: oldest.created_at }] : []),
    ...(entity.timeline_notes ?? []).map(note => ({ ...note, type: 'note', at: note.created_at })),
    ...(entity.tasks || [])
      .filter(item => searching || !isUpcomingTask(item))
      .map(item => ({
        ...item,
        type: 'task',
        at: item.completed_at || (isUpcomingTask(item) ? item.due_at : item.created_at),
      })),
    ...(!hasCreation && entity.created_at
      ? [
          {
            id: 0,
            type: 'event',
            at: entity.created_at,
            created_at: entity.created_at,
            event: kind === 'contact' ? t('Контакт создан') : t('Компания создана'),
            author: t('Система'),
          },
        ]
      : []),
  ]
    .filter(item => {
      if (item.type === 'more') return type === 'all' || type === 'event';
      if (type !== 'all' && type !== item.type) return false;
      if (!needle) return true;
      return SEARCH_FIELDS.some(field =>
        String(item[field] || '')
          .toLocaleLowerCase('ru-RU')
          .includes(needle),
      );
    })
    .sort((a, b) => parseDate(b.at) - parseDate(a.at) || b.id - a.id);
}
