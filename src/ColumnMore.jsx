import { useEffect, useEffectEvent, useRef } from 'react';
import { watchNearEnd } from './load-ahead.js';
import { t as tr } from './i18n.js';
import { formatCount } from './count.js';

// конец колонки доски: следующие карточки подгружаются заранее, пока до конца колонки ещё листать (load-ahead.js)
export default function ColumnMore({ shown, total, onMore }) {
  const ref = useRef(null);
  const more = useEffectEvent(() => onMore());
  useEffect(() => {
    if (!ref.current) return;
    return watchNearEnd(ref.current, () => more());
  }, [shown]);
  return (
    <button type="button" className="column-more" ref={ref} onClick={() => onMore()}>
      {tr('Показаны')} {formatCount(shown)} {tr('из')} {formatCount(total)}
      {tr(', загрузить следующие')}
    </button>
  );
}
