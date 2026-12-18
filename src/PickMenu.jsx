import { t } from './i18n.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Check, ChevronDown } from './icons.jsx';
import { useDismiss } from './use-dismiss.js';

// today CRM: меню выбора одного пункта — сотрудник, контакт, компания и т. п. (везде вместо обычного <select className="field">).
// Длинный список (больше 8 пунктов) — поле «Найти» сверху, фокус сразу в нём; «е» и «ё» не различаются, Enter — первый найденный.
// placement: 'up' | 'down' | 'auto' (туда, где больше места в ближайшей прокручиваемой области или окне).
// field — вид поля формы (окна, фильтры); defaultOpen + onDismiss — для правки поля «на месте».
const norm = v =>
  String(v ?? '')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е')
    .trim();
const scrollBox = el => {
  for (let e = el?.parentElement; e && e !== document.body; e = e.parentElement) {
    const o = getComputedStyle(e).overflowY;
    if (o === 'auto' || o === 'scroll') return e.getBoundingClientRect();
  }
  return { top: 0, bottom: window.innerHeight };
};

export function PickMenu({
  label,
  value,
  options,
  onChange,
  className = '',
  buttonClassName = '',
  placement = 'up',
  field = false,
  placeholder = '—',
  defaultOpen = false,
  onDismiss,
  searchMin = 8,
  searchPlaceholder = t('Найти по имени'),
  disabled = false,
  autoFocus = false,
  onKeyDown,
  // своя подпись кнопки вместо названия выбранного пункта («Сотрудник: Анна ▾» в «Моём дне»)
  buttonLabel,
}) {
  const [open, setOpen] = useState(false),
    [down, setDown] = useState(placement === 'down'),
    [query, setQuery] = useState(''),
    ref = useRef(null);
  const searchable = options.length > searchMin;
  const shown = searchable && query.trim() ? options.filter(o => norm(o.label).includes(norm(query))) : options;
  const place = () => {
    if (placement !== 'auto' || !ref.current) return;
    const r = ref.current.getBoundingClientRect(),
      box = scrollBox(ref.current),
      need = Math.min(360, options.length * 38 + (searchable ? 50 : 14));
    const above = r.top - box.top,
      below = box.bottom - r.bottom;
    setDown(above < need && below > above);
  };
  const openMenu = () => {
    place();
    setOpen(true);
  };
  const close = chosen => {
    setOpen(false);
    setQuery('');
    if (!chosen) onDismiss?.();
  };
  const choose = o => {
    onChange(o.value);
    close(true);
  };
  const openOnMount = useEffectEvent(() => {
    if (defaultOpen) openMenu();
  });
  useEffect(() => {
    openOnMount();
  }, []);
  // Esc закрывает только это меню, не окно, в котором оно стоит
  useDismiss(open, () => close(false), ref, { escapeFirst: true });
  const current = options.find(o => String(o.value) === String(value));
  return (
    <div className={'pick-menu ' + (field ? 'pick-menu-field ' : '') + className} ref={ref}>
      <button
        type="button"
        className={
          'pick-menu-button' + (field ? ' pick-field field' : '') + (buttonClassName ? ' ' + buttonClassName : '')
        }
        aria-label={label || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        autoFocus={autoFocus}
        onKeyDown={onKeyDown}
        onClick={() => (open ? close(false) : openMenu())}
      >
        <span className="pick-menu-current">{buttonLabel || current?.label || placeholder}</span>
        <ChevronDown size="sm" />
      </button>
      {open && (
        <div
          className={'pick-menu-list' + (down ? ' down' : '') + (searchable ? ' has-search' : '')}
          role="listbox"
          aria-label={label || undefined}
        >
          {searchable && (
            <input
              className="pick-menu-search"
              type="search"
              autoFocus
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              value={query}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (shown[0]) choose(shown[0]);
                }
              }}
            />
          )}
          {searchable && !shown.length && <span className="pick-menu-empty">{t('Никого не нашли')}</span>}
          {shown.map(o => (
            <button
              type="button"
              role="option"
              aria-selected={String(o.value) === String(value)}
              key={o.value}
              className={String(o.value) === String(value) ? 'selected' : ''}
              onClick={() => choose(o)}
            >
              <Check size="sm" />
              {o.label}
              {/* пометка справа (цифры, состояние): в поиске не участвует */}
              {o.note && <span className="pick-menu-note">{o.note}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default PickMenu;
