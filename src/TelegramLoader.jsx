import { t } from './i18n.js';
import './deal-skeleton.css';

export default function TelegramLoader({ compact = false }) {
  return (
    <div className="tg-loader" role="status">
      <span className="tg-loading">{t('Загружаем чаты Telegram…')}</span>
      {!compact &&
        [1, 2, 3].map(row => (
          <div key={row} className="deal-skeleton-item" aria-hidden="true">
            <i className="deal-skeleton-line is-short" />
            <i className="deal-skeleton-line is-mid" />
          </div>
        ))}
    </div>
  );
}
