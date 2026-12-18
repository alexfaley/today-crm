import { t } from './i18n.js';
import { Task, Close } from './icons.jsx';
import { useFloatingPanel } from './floating-panel.js';
import './date-time-picker.css';

// Поле «время» вместо системного <input type="time">: сетка часов и минут, value — ЧЧ:ММ ('' — пусто).
// emptyLabel — можно оставить без времени (например, «Весь день»); min — раньше нельзя (конец интервала).
const pad = n => String(n).padStart(2, '0');
const HOURS = Array.from({ length: 24 }, (_, h) => pad(h));

export default function TimeField({
  value,
  onChange,
  min,
  step = 15,
  ariaLabel = t('Время'),
  emptyLabel,
  placeholder = '—:—',
  required = false,
  size,
  className = '',
}) {
  const { open, setOpen, anchor, panel, style } = useFloatingPanel({ width: 262, height: 300 });
  const [h, m] = value ? value.split(':') : ['', ''];
  const minutes = Array.from({ length: 60 / step }, (_, i) => pad(i * step));
  const allowed = time => !min || time >= min;
  const close = () => {
    setOpen(false);
    anchor.current?.focus();
  };
  // час выбран — минуты прежние, если их можно, иначе первые допустимые; окно остаётся открытым до выбора минут
  const pickHour = hour => {
    const minute = [minutes.includes(m) ? m : '00', ...minutes].find(x => allowed(`${hour}:${x}`));
    if (minute) onChange(`${hour}:${minute}`);
  };
  const pickMinute = minute => {
    onChange(`${h || (min ? min.slice(0, 2) : '10')}:${minute}`);
    close();
  };
  return (
    <div className={['date-field', 'time-field', className].filter(Boolean).join(' ')}>
      <button
        ref={anchor}
        type="button"
        className={
          'date-field-button field' + (size === 'sm' ? ' field-sm' : '') + (value || emptyLabel ? '' : ' empty')
        }
        aria-label={`${ariaLabel}: ${value || emptyLabel || t('не выбрано')}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Task size="sm" />
        <span>{value || emptyLabel || placeholder}</span>
      </button>
      {emptyLabel && value && !required && (
        <button
          type="button"
          className="date-field-clear"
          aria-label={t('{0}: без времени', { 0: emptyLabel })}
          onClick={() => onChange('')}
        >
          <Close size="xs" />
        </button>
      )}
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
        <div ref={panel} className="time-field-panel picker-panel" style={style} role="dialog" aria-label={ariaLabel}>
          {emptyLabel && (
            <button
              type="button"
              className={'time-popover-allday' + (!value ? ' selected' : '')}
              onClick={() => {
                onChange('');
                close();
              }}
            >
              {emptyLabel}
            </button>
          )}
          <span className="time-popover-label">{t('Час')}</span>
          <div className="time-popover-hours">
            {HOURS.map(hour => (
              <button
                type="button"
                key={hour}
                className={hour === h ? 'selected' : ''}
                aria-pressed={hour === h}
                disabled={!minutes.some(minute => allowed(`${hour}:${minute}`))}
                onClick={() => pickHour(hour)}
              >
                {hour}
              </button>
            ))}
          </div>
          <span className="time-popover-label">{t('Минуты')}</span>
          <div className="time-popover-minutes">
            {minutes.map(minute => (
              <button
                type="button"
                key={minute}
                className={value && minute === m ? 'selected' : ''}
                aria-pressed={!!value && minute === m}
                disabled={!allowed(`${h || (min ? min.slice(0, 2) : '10')}:${minute}`)}
                onClick={() => pickMinute(minute)}
              >
                :{minute}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
