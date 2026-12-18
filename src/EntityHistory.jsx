import { eventText } from './event-text.js';
import { t } from './i18n.js';
import { authorLabel } from './journal-author.js';
import { Done, Document } from './icons.jsx';
import { taskSchedule } from './task-time.js';
import { entityHistoryItems } from './entity-history-filter.js';
import './entity-page.css';
import { journalDay, journalTime } from './journal-date.js';
import ActivityMore from './ActivityMore.jsx';
import { TaskToggle } from './TaskInlineBlock.jsx';

// время в базе — UTC без пояса; пустое значение — начало эпохи
function parseDate(value) {
  if (!value) return new Date(0);
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}
function dayKey(value) {
  return parseDate(value).toDateString();
}

// feed — useActivityFeed: изменения карточки страницами, более ранние по кнопке
// задача в истории — карточка, щелчок раскрывает блок задачи под ней (TaskToggle, TaskBlockContext экрана)
export default function EntityHistory({ entity, feed, kind, query = '', type = 'all' }) {
  const items = entityHistoryItems({ ...entity, activity: feed.items }, kind, query, type, feed.left);
  if (!items.length)
    return (
      <div className="deal-timeline-empty">
        {query.trim() || type !== 'all' ? t('Ничего не найдено') : t('История пока пуста')}
      </div>
    );
  return (
    <div className="entity-history">
      {items.map((item, index) => {
        const firstOfDay = index === 0 || dayKey(item.at) !== dayKey(items[index - 1].at);
        return (
          <div className={'journal-row' + (firstOfDay ? ' is-new-day' : '')} key={item.type + ':' + item.id}>
            <span className="journal-day">{firstOfDay ? journalDay(item.at) : ''}</span>
            {item.type === 'more' ? (
              <ActivityMore feed={feed} />
            ) : item.type === 'event' ? (
              <p className="journal-line entity-history-event">
                <time>{journalTime(item.at)}</time> <b>{authorLabel(item)}</b> {eventText(item.event)}
              </p>
            ) : item.type === 'note' ? (
              <div className="timeline-item entity-history-note">
                <p className="journal-line">
                  <Document size="sm" aria-hidden="true" /> <time>{journalTime(item.at)}</time>{' '}
                  <b>{item.author || t('Система')}</b> {item.body}
                </p>
              </div>
            ) : (
              <TaskToggle task={item} className={'entity-task ' + (item.completed_at ? 'completed' : '')}>
                <Done size="md" />
                <span>
                  <small>
                    {item.completed_at ? t('Задача выполнена') : t('Задача в работе')} · {journalTime(item.at)}
                  </small>
                  <b>
                    {t(item.task_type || 'Связаться')}
                    {item.title && `: ${item.title}`}
                  </b>
                  {item.completed_at && item.completion_result && (
                    <em>
                      {t('Результат:')} {item.completion_result}
                    </em>
                  )}
                </span>
                <small>{taskSchedule(item)}</small>
              </TaskToggle>
            )}
          </div>
        );
      })}
    </div>
  );
}
