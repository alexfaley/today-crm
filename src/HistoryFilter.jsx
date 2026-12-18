import { t } from './i18n.js';
import { useRef, useState } from 'react';
import { Check, ChevronDown } from './icons.jsx';
import { useDismiss } from './use-dismiss.js';

// today CRM: фильтр истории карточки сделки, контакта и компании (п. 4 замечаний, вариант А):
// кнопка с рамкой показывает текущий выбор и стрелку («Все события ▾»), меню — общее .menu-panel, как «…» карточки.
// Esc или щелчок мимо закрывают меню.
export default function HistoryFilter({ options, value, onChange }) {
  const [open, setOpen] = useState(false),
    box = useRef(null);
  useDismiss(open, () => setOpen(false), box);
  const current = options.find(([key]) => key === value)?.[1] || options[0][1];
  return (
    <span className="history-filter" ref={box}>
      <button
        type="button"
        className={'btn btn-sm btn-menu' + (value !== options[0][0] ? ' selected' : '')}
        aria-label={t('Фильтр истории')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        {current}
        <ChevronDown size="sm" />
      </button>
      {open && (
        <div className="deal-timeline-filter menu-panel" role="menu">
          {options.map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="menuitemradio"
              aria-checked={key === value}
              className={key === value ? 'selected' : ''}
              onClick={() => {
                onChange(key);
                setOpen(false);
              }}
            >
              {label}
              {key === value && <Check size="sm" />}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
