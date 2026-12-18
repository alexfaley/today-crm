import { t } from './i18n.js';
import { useEffect, useRef } from 'react';

// today CRM: строка «Выбрать всё / Снять всё» над списком флажков.
// Отмечена — выбрано всё, чёрточка — выбрана часть; щелчок при «всё» снимает, иначе отмечает всё.
export default function AllCheckbox({ total, count, onAll, onNone, className = 'filter-checkbox' }) {
  const ref = useRef(null),
    all = total > 0 && count >= total;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = count > 0 && !all;
  }, [count, all]);
  if (total < 2) return null;
  return (
    <label className={className + ' select-all-row'}>
      <input className="check" ref={ref} type="checkbox" checked={all} onChange={() => (all ? onNone() : onAll())} />
      {all ? t('Снять всё') : t('Выбрать всё')}
    </label>
  );
}
