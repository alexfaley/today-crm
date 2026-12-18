import { t as tr, intlLocale } from './i18n.js';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Reschedule, ChevronLeft, ChevronRight, ChevronDown, Check } from './icons.jsx';
import './date-time-picker.css';
import { dateText, fromMinutes, parseDateText, parseTimeText, toMinutes } from './due-input.js';
import { useDismiss } from './use-dismiss.js';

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
const toKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromKey = k => {
  const [y, m, d] = String(k).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
};
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
const roundUp5 = d => {
  const x = new Date(d);
  x.setSeconds(0, 0);
  x.setMinutes(Math.ceil(x.getMinutes() / 5) * 5);
  return x;
};
const timeOf = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

// короткое меню срока (быстрое окно сделки): «Сегодня», «Завтра», «Через неделю» — весь день,
// «Своя дата…» открывает полный календарь
export const QUICK_DUE = [
  [tr('Сегодня'), () => toKey(new Date())],
  [tr('Завтра'), () => toKey(addDays(new Date(), 1))],
  [tr('Через неделю'), () => toKey(addDays(new Date(), 7))],
];

export function dueLabel(date, time) {
  if (!date) return tr('Выбрать срок');
  const d = fromKey(date),
    today = toKey(new Date()),
    tomorrow = toKey(addDays(new Date(), 1));
  const day =
    date === today
      ? tr('Сегодня')
      : date === tomorrow
        ? tr('Завтра')
        : // «1 января», в чужой год — с годом; на языке интерфейса
          d.toLocaleDateString(intlLocale(), {
            day: 'numeric',
            month: 'long',
            ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
          });
  return time ? `${day}, ${time}` : tr('{0}, весь день', { 0: day });
}

const presets = [
  [
    tr('Через 15 минут'),
    () => {
      const d = roundUp5(new Date(Date.now() + 15 * 60000));
      return [toKey(d), timeOf(d)];
    },
  ],
  [
    tr('Через 30 минут'),
    () => {
      const d = roundUp5(new Date(Date.now() + 30 * 60000));
      return [toKey(d), timeOf(d)];
    },
  ],
  [
    tr('Через час'),
    () => {
      const d = roundUp5(new Date(Date.now() + 60 * 60000));
      return [toKey(d), timeOf(d)];
    },
  ],
  [tr('Сегодня'), () => [toKey(new Date()), '']],
  [tr('Завтра'), () => [toKey(addDays(new Date(), 1)), '']],
  [
    tr('До конца недели'),
    () => {
      const now = new Date(),
        dow = (now.getDay() + 6) % 7;
      return [toKey(addDays(now, dow < 4 ? 4 - dow : 6 - dow)), ''];
    },
  ],
  [tr('Через неделю'), () => [toKey(addDays(new Date(), 7)), '']],
  [
    tr('Через месяц'),
    () => {
      const d = new Date();
      d.setMonth(d.getMonth() + 1);
      return [toKey(d), ''];
    },
  ],
  [
    tr('Через год'),
    () => {
      const d = new Date();
      d.setFullYear(d.getFullYear() + 1);
      return [toKey(d), ''];
    },
  ],
];

// без своих задач дня — одна и та же функция: новая на каждой отрисовке перезапускала бы загрузку по кругу
const NO_DAY_TASKS = () => [];

export default function DueTimePicker({
  date,
  time,
  onChange,
  dayTasks = NO_DAY_TASKS,
  taskType = 'Связаться',
  placement = 'up',
  buttonClassName = '',
  buttonLabel,
  size,
  duration,
  onDurationChange,
  quick,
  defaultOpen = false,
  onOpenChange,
}) {
  // Окно всегда целиком на экране: ставим его fixed
  // у кнопки — вверх (placement='up'), вниз ('down') или туда, где больше места ('auto'); не влезает — прижимаем к краю
  const panelRef = useRef(null),
    [pos, setPos] = useState(null);
  const [open, setOpen] = useState(defaultOpen),
    [view, setView] = useState(() => fromKey(date || toKey(new Date()))),
    ref = useRef(null),
    scheduleRef = useRef(null);
  // Esc закрывает только окно срока: ловим раньше окон, в которых оно стоит (окно задачи тоже слушает Esc)
  useDismiss(open, () => setOpen(false), ref, { escapeFirst: true });
  // окно открылось или закрылось — сообщаем снаружи (блок задачи сохраняет «Дату» одним запросом после выбора времени)
  const openChanged = useEffectEvent(next => onOpenChange?.(next));
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    openChanged(open);
  }, [open]);
  // quick — сначала короткое меню, полный календарь по «Своя дата…»
  const [menu, setMenu] = useState(false);
  useDismiss(menu, () => setMenu(false), ref, { escapeFirst: true });
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return undefined;
    }
    const place = () => {
      const anchor = ref.current?.getBoundingClientRect(),
        panel = panelRef.current;
      if (!anchor || !panel) return;
      const gap = 8,
        w = panel.offsetWidth,
        h = panel.offsetHeight,
        below = window.innerHeight - anchor.bottom - gap,
        above = anchor.top - gap;
      const down =
        placement === 'down'
          ? below >= h || below >= above
          : placement === 'up'
            ? above < h && below > above
            : below >= h || below >= above;
      const top = down ? anchor.bottom + gap : anchor.top - gap - h;
      setPos({
        top: Math.max(gap, Math.min(top, window.innerHeight - h - gap)),
        left: Math.max(gap, Math.min(anchor.left, window.innerWidth - w - gap)),
      });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, placement]);
  // расписание сразу на выбранном времени или на 8:00
  // при выборе времени расписание не прыгает: прокрутка только на открытии и смене дня
  const scrollToTime = useEffectEvent(() => {
    if (!scheduleRef.current) return;
    const h = time ? Number(time.split(':')[0]) : 8;
    scheduleRef.current.scrollTop = Math.max(0, (h - 1) * 2 * 26);
  });
  useEffect(() => {
    if (open) scrollToTime();
  }, [open, date]);
  const days = useMemo(() => {
    const first = new Date(view.getFullYear(), view.getMonth(), 1),
      offset = (first.getDay() + 6) % 7;
    const list = [];
    for (let i = 0; i < 42; i++) list.push(addDays(first, i - offset));
    return list;
  }, [view]);
  const today = toKey(new Date());
  // строка ввода с клавиатуры: свои тексты, пока поле в фокусе; со стороны (календарь, расписание) — обновляются
  const withEnd = typeof onDurationChange === 'function';
  const endTime = time && withEnd ? fromMinutes(toMinutes(time) + (Number(duration) || 0)) : '';
  const [typed, setTyped] = useState({ date: '', time: '', end: '' }),
    [bad, setBad] = useState('');
  useEffect(() => {
    if (open) setTyped({ date: dateText(date), time: time || '', end: endTime });
    setBad('');
  }, [open, date, time, endTime]);
  const applyTyped = field => {
    if (field === 'date') {
      const next = parseDateText(typed.date);
      if (!next) return (setBad('date'), false);
      if (next !== date) {
        onChange({ date: next, time });
        setView(fromKey(next));
      }
    } else if (field === 'time') {
      const next = parseTimeText(typed.time);
      if (next === null) return (setBad('time'), false);
      if (next !== (time || '')) onChange({ date: date || today, time: next });
    } else if (field === 'end') {
      const next = parseTimeText(typed.end);
      if (!next || !time || toMinutes(next) < toMinutes(time)) return (setBad('end'), false);
      onDurationChange(toMinutes(next) - toMinutes(time));
    }
    setBad(b => (b === field ? '' : b));
    return true;
  };
  const typedField = (field, label, placeholder) => (
    <label className={'due-picker-typed-field' + (bad === field ? ' is-bad' : '')}>
      <span>{label}</span>
      <input
        className="field"
        inputMode="numeric"
        autoComplete="off"
        aria-label={tr('{0} задачи', { 0: label })}
        aria-invalid={bad === field || undefined}
        placeholder={placeholder}
        value={typed[field]}
        onChange={event => {
          const value = event.target.value;
          setTyped(t => ({ ...t, [field]: value }));
        }}
        onBlur={() => applyTyped(field)}
        onKeyDown={event => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          if (applyTyped(field)) setOpen(false);
        }}
      />
    </label>
  );
  // задачи исполнителя на выбранный день: dayTasks может вернуть список сразу или обещание (запрос к серверу)
  const [busy, setBusy] = useState([]);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    Promise.resolve(dayTasks(date))
      .then(list => alive && setBusy(list || []))
      .catch(() => alive && setBusy([]));
    return () => {
      alive = false;
    };
  }, [open, date, dayTasks]);
  const slots = [];
  for (let h = 0; h < 24; h++) for (const m of ['00', '30']) slots.push(`${pad(h)}:${m}`);
  const slotTasks = slot =>
    busy.filter(
      t =>
        t.time &&
        t.time >= slot &&
        t.time < (slot.endsWith('00') ? slot.slice(0, 3) + '30' : `${pad(Number(slot.slice(0, 2)) + 1)}:00`),
    );
  const pick = (d, t, close) => {
    onChange({ date: d, time: t });
    if (close) setOpen(false);
  };
  return (
    <div className="due-picker" ref={ref}>
      <button
        type="button"
        className={(buttonClassName || 'date-popover-button btn due-picker-button') + (size === 'sm' ? ' btn-sm' : '')}
        aria-label={tr('Срок задачи')}
        aria-haspopup={quick ? 'menu' : 'dialog'}
        aria-expanded={open || menu}
        onClick={() => {
          if (quick && !open) return setMenu(!menu);
          if (!open) setView(fromKey(date || toKey(new Date())));
          setOpen(!open);
        }}
      >
        {!buttonClassName && <Reschedule size="sm" />}
        {buttonLabel ?? dueLabel(date, time)}
        {quick && <ChevronDown size="sm" />}
      </button>
      {menu && (
        <div className={'menu-panel due-picker-quick is-' + placement} role="menu" aria-label={tr('Срок задачи')}>
          {quick.map(([label, day]) => {
            const on = !time && date === day();
            return (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={on}
                key={label}
                className={on ? 'selected' : undefined}
                onClick={() => {
                  setMenu(false);
                  onChange({ date: day(), time: '' });
                }}
              >
                {label}
                {on && <Check size="sm" />}
              </button>
            );
          })}
          <div className="menu-sep" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(false);
              setView(fromKey(date || toKey(new Date())));
              setOpen(true);
            }}
          >
            {tr('Своя дата…')}
          </button>
        </div>
      )}
      {open && (
        <div
          ref={panelRef}
          className="due-picker-panel"
          role="dialog"
          aria-label={tr('Срок задачи')}
          style={pos ? { position: 'fixed', top: pos.top, left: pos.left, bottom: 'auto' } : { visibility: 'hidden' }}
        >
          <div className="due-picker-typed">
            {typedField('date', tr('Дата'), tr('ДД.ММ.ГГГГ'))}
            {typedField('time', tr('Время'), tr('весь день'))}
            {withEnd && time && typedField('end', tr('До'), tr('ЧЧ:ММ'))}
          </div>
          <div className="due-picker-presets">
            {presets.map(([label, fn]) => (
              <button
                type="button"
                key={label}
                onClick={() => {
                  const [d, t] = fn();
                  pick(d, t, true);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="due-picker-calendar">
            <div className="date-popover-head">
              <button
                type="button"
                aria-label={tr('Предыдущий месяц')}
                onClick={() => setView(v => new Date(v.getFullYear(), v.getMonth() - 1, 1))}
              >
                <ChevronLeft size="md" />
              </button>
              <b>
                {months[view.getMonth()]} {view.getFullYear()}
              </b>
              <button
                type="button"
                aria-label={tr('Следующий месяц')}
                onClick={() => setView(v => new Date(v.getFullYear(), v.getMonth() + 1, 1))}
              >
                <ChevronRight size="md" />
              </button>
            </div>
            <div className="date-popover-grid">
              {week.map((w, i) => (
                <span key={w} className={'date-popover-wd' + (i > 4 ? ' weekend' : '')}>
                  {w}
                </span>
              ))}
              {days.map(d => {
                const k = toKey(d),
                  other = d.getMonth() !== view.getMonth(),
                  wkd = d.getDay() === 0 || d.getDay() === 6;
                return (
                  <button
                    type="button"
                    key={k}
                    className={[
                      'date-popover-day',
                      other && 'other',
                      wkd && 'weekend',
                      k === today && 'today',
                      k === date && 'selected',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onClick={() => pick(k, time, false)}
                  >
                    {d.getDate()}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="due-picker-day">
            <button
              type="button"
              className={'due-picker-allday' + (!time ? ' selected' : '')}
              onClick={() => pick(date, '', true)}
            >
              <span>{tr('Весь день')}</span>
              {!time && <b>{taskType}</b>}
              {busy
                .filter(t => !t.time)
                .slice(0, 1)
                .map(t => (
                  <em key={t.id} title={t.title}>
                    {t.title}
                  </em>
                ))}
              {busy.filter(t => !t.time).length > 1 && (
                <i
                  className="due-picker-more"
                  title={busy
                    .filter(t => !t.time)
                    .map(t => t.title)
                    .join('\n')}
                >
                  +{busy.filter(t => !t.time).length - 1}
                </i>
              )}
            </button>
            <div className="due-picker-slots" ref={scheduleRef}>
              {slots.map(slot => {
                const mine =
                  time &&
                  time >= slot &&
                  time < (slot.endsWith('00') ? slot.slice(0, 3) + '30' : `${pad(Number(slot.slice(0, 2)) + 1)}:00`);
                const others = slotTasks(slot);
                return (
                  <button
                    type="button"
                    key={slot}
                    className={'due-picker-slot' + (slot.endsWith('00') ? ' hour' : '') + (mine ? ' selected' : '')}
                    onClick={() => pick(date, slot, true)}
                  >
                    <span className="due-picker-time">{slot.endsWith('00') ? slot : ''}</span>
                    <span className="due-picker-cell">
                      {mine && (
                        <b>
                          {time} · {taskType}
                        </b>
                      )}
                      {others.slice(0, 1).map(t => (
                        <em key={t.id} title={t.title}>
                          {t.time} {t.title}
                        </em>
                      ))}
                      {others.length > 1 && (
                        <i className="due-picker-more" title={others.map(t => `${t.time} ${t.title}`).join('\n')}>
                          +{others.length - 1}
                        </i>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
