import { t, intlLocale } from './i18n.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight, Close } from './icons.jsx';
import { fromKey, toKey, useFloatingPanel } from './floating-panel.js';
import './date-time-picker.css';

// Поле «дата» вместо системного <input type="date">: одинаково во всех браузерах, по-русски, в стиле CRM.
// value и onChange — строка ГГГГ-ММ-ДД ('' — пусто). min/max ограничивают выбор. Клавиатура в календаре:
// стрелки — день и неделя, PageUp/PageDown — месяц, Enter — выбрать, Escape — закрыть.
// названия месяцев и дней недели — на языке интерфейса (Intl), неделя с понедельника
const months = Array.from({ length: 12 }, (_, m) => {
  const name = new Date(2024, m, 1).toLocaleDateString(intlLocale(), { month: 'long' });
  return name.charAt(0).toLocaleUpperCase(intlLocale()) + name.slice(1);
});
const week = Array.from({ length: 7 }, (_, i) => {
  // 1.1.2024 — понедельник
  const name = new Date(2024, 0, 1 + i).toLocaleDateString(intlLocale(), { weekday: 'short' }).replace('.', '');
  return name.charAt(0).toLocaleUpperCase(intlLocale()) + name.slice(1);
});
const pad = n => String(n).padStart(2, '0');
const label = key => {
  const d = fromKey(key);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
};
const addDays = (key, n) => {
  const d = fromKey(key);
  d.setDate(d.getDate() + n);
  return toKey(d);
};
const addMonths = (key, n) => {
  const d = fromKey(key),
    day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return toKey(d);
};
const clamp = (key, min, max) => (min && key < min ? min : max && key > max ? max : key);

export default function DateField({
  value,
  onChange,
  min,
  max,
  ariaLabel = t('Дата'),
  placeholder = t('Выбрать дату'),
  clearable = false,
  required = false,
  size,
  className = '',
  // look="button" — кнопка в группе сегментов («Вчера · Сегодня · … · Дата» в «Моём дне»);
  // active — сегмент выбран, buttonText — своя подпись вместо даты
  look = 'field',
  active = false,
  buttonText,
}) {
  const { open, setOpen, anchor, panel, placed, style } = useFloatingPanel({ width: 286, height: 360 });
  const [focus, setFocus] = useState(''),
    grid = useRef(null);
  const today = toKey(new Date());
  const view = fromKey(focus || value || today);
  const allowed = key => (!min || key >= min) && (!max || key <= max);

  const show = () => {
    setFocus(clamp(value || today, min, max));
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    anchor.current?.focus();
  };
  const pick = key => {
    if (!allowed(key)) return;
    onChange(key);
    close();
  };
  // фокус следует за выбранным днём — после перелистывания месяца тоже
  useLayoutEffect(() => {
    if (open && placed) grid.current?.querySelector(`[data-day="${focus}"]`)?.focus();
  }, [open, placed, focus]);
  useEffect(() => {
    if (!open) setFocus('');
  }, [open]);

  const onKey = event => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
    if (step) setFocus(clamp(addDays(focus, step), min, max));
    else if (event.key === 'PageUp' || event.key === 'PageDown')
      setFocus(clamp(addMonths(focus, event.key === 'PageUp' ? -1 : 1), min, max));
    else if (event.key === 'Escape') close();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const first = new Date(view.getFullYear(), view.getMonth(), 1),
    offset = (first.getDay() + 6) % 7;
  const days = Array.from({ length: 42 }, (_, i) =>
    toKey(new Date(first.getFullYear(), first.getMonth(), 1 - offset + i)),
  );
  const month = (n = 0) => toKey(new Date(view.getFullYear(), view.getMonth() + n, 1));

  return (
    <div className={['date-field', className].filter(Boolean).join(' ')}>
      <button
        ref={anchor}
        type="button"
        className={
          look === 'button'
            ? 'date-field-button btn' + (active ? ' active' : '')
            : 'date-field-button field' + (size === 'sm' ? ' field-sm' : '') + (value ? '' : ' empty')
        }
        aria-label={value ? `${ariaLabel}: ${label(value)}` : ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : show())}
      >
        <Calendar size="sm" />
        <span>{buttonText ?? (value ? label(value) : placeholder)}</span>
      </button>
      {clearable && value && (
        <button
          type="button"
          className="date-field-clear"
          aria-label={t('Очистить: {0}', { 0: ariaLabel })}
          onClick={() => onChange('')}
        >
          <Close size="xs" />
        </button>
      )}
      {/* браузер проверяет обязательное поле при отправке формы и показывает подсказку у этого места */}
      {required && (
        <input
          className="date-field-proxy"
          tabIndex={-1}
          aria-hidden="true"
          required
          value={value || ''}
          onChange={() => {}}
        />
      )}
      {open && (
        <div ref={panel} className="date-field-panel picker-panel" style={style} role="dialog" aria-label={ariaLabel}>
          <div className="date-popover-head">
            <button
              type="button"
              aria-label={t('Предыдущий месяц')}
              onClick={() => setFocus(clamp(month(-1), min, max))}
            >
              <ChevronLeft size="md" />
            </button>
            <b>
              {months[view.getMonth()]} {view.getFullYear()}
            </b>
            <button type="button" aria-label={t('Следующий месяц')} onClick={() => setFocus(clamp(month(1), min, max))}>
              <ChevronRight size="md" />
            </button>
          </div>
          <div className="date-popover-grid" ref={grid} role="grid" onKeyDown={onKey}>
            {week.map((w, i) => (
              <span key={w} className={'date-popover-wd' + (i > 4 ? ' weekend' : '')} role="columnheader">
                {w}
              </span>
            ))}
            {days.map(key => {
              const d = fromKey(key);
              return (
                <button
                  type="button"
                  key={key}
                  data-day={key}
                  tabIndex={key === focus ? 0 : -1}
                  disabled={!allowed(key)}
                  aria-label={label(key)}
                  aria-pressed={key === value}
                  className={[
                    'date-popover-day',
                    d.getMonth() !== view.getMonth() && 'other',
                    (d.getDay() === 0 || d.getDay() === 6) && 'weekend',
                    key === today && 'today',
                    key === value && 'selected',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => pick(key)}
                >
                  {d.getDate()}
                </button>
              );
            })}
          </div>
          <div className="date-popover-foot">
            {clearable && value && (
              <button
                type="button"
                onClick={() => {
                  onChange('');
                  close();
                }}
              >
                {t('Очистить')}
              </button>
            )}
            <button type="button" disabled={!allowed(today)} onClick={() => pick(today)}>
              {t('Сегодня')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
