import { t, intlLocale } from './i18n.js';
// Место в ленте, где кончаются загруженные изменения: сколько осталось и кнопка дозагрузки (activity-feed.js)
const count = n => new Intl.NumberFormat(intlLocale()).format(n);

export default function ActivityMore({ feed }) {
  return (
    <div className="activity-more">
      <button type="button" className="btn btn-sm" onClick={feed.more} disabled={feed.busy}>
        {feed.busy ? t('Загружаю…') : t('Показать более ранние изменения: ещё {0}', { 0: count(feed.left) })}
      </button>
      {feed.error && (
        <span className="activity-more-error" role="alert">
          {feed.error}
        </span>
      )}
    </div>
  );
}
