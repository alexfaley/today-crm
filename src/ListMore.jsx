// Конец списка, который сервер отдаёт страницами: «Показано N из M» и «Ещё»; следующая страница приходит и сама,
// заранее, пока до конца списка ещё листать. done — подпись, когда показано всё (без неё строка пропадает).
import { t, intlLocale } from './i18n.js';
import { useEffect, useEffectEvent, useRef } from 'react';
import { LOAD_AHEAD, watchNearEnd } from './load-ahead.js';

const fmtCount = n => new Intl.NumberFormat(intlLocale()).format(Number(n) || 0);

// ahead — за сколько пикселей до конца списка просить следующую страницу (src/load-ahead.js)
export default function ListMore({
  shown,
  total,
  loading,
  onMore,
  done = null,
  className = 'list-more',
  ahead = LOAD_AHEAD,
}) {
  const ref = useRef(null);
  const more = useEffectEvent(() => onMore());
  useEffect(() => {
    if (shown >= total || !ref.current) return;
    return watchNearEnd(ref.current, () => more(), ahead);
  }, [shown, total, ahead]);
  if (shown >= total && !done) return null;
  return (
    <div className={className} ref={ref} role="status">
      {shown < total ? (
        <>
          {t('Показано')} {fmtCount(shown)} {t('из')} {fmtCount(total)}{' '}
          <button type="button" className="btn btn-ghost btn-sm" disabled={loading} onClick={() => onMore()}>
            {loading ? t('Загружаем…') : t('Ещё')}
          </button>
        </>
      ) : (
        done
      )}
    </div>
  );
}
