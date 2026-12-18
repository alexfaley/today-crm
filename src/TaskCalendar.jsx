import { t, intlLocale, tn } from './i18n.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from './icons.jsx';
import { taskTime } from './task-time.js';
import ChecklistBadge from './ChecklistBadge.jsx';
import { plainText } from './rich-text-html.js';
import { pathForTask } from './route.js';
import './task-calendar.css';

function addDays(date, count) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + count);
}
function dayStart(date) {
  return addDays(date, 0);
}
function monday(date) {
  return addDays(date, -(date.getDay() + 6) % 7);
}
function key(date) {
  return [date.getFullYear(), date.getMonth(), date.getDate()].join('-');
}
function parse(value) {
  return value ? new Date(String(value).replace(' ', 'T')) : null;
}
function today() {
  return dayStart(new Date());
}
const format = (date, options) => date.toLocaleDateString(intlLocale(), options);
const label = task =>
  `${task.deal_name || task.contact_name || task.company_name || task.task_type || t('Задача')}: ${plainText(task.title) || t(task.task_type || 'Связаться')}`;
const taskNoun = count => tn(count, 'задача', 'задачи', 'задач');

// live — свежие числа от окна задачи, иначе — с сервера (checklist_total, checklist_done)
// onNewTab — правая кнопка: «Открыть в новой вкладке» сделку или контакт задачи (src/NewTabMenu.jsx)
function Event({ task, onInspect, onNewTab, timed = false, style, live }) {
  const shown = live || { total: Number(task.checklist_total) || 0, done: Number(task.checklist_done) || 0 };
  const late = !task.completed_at && parse(task.due_at) < Date.now();
  return (
    <button
      className={`tc-calendar-event${late ? ' late' : ''}${task.completed_at ? ' done' : ''}${timed ? ' timed' : ''}`}
      style={style}
      onClick={() => onInspect(task)}
      onContextMenu={event => onNewTab?.(event, pathForTask(task))}
      title={`${taskTime(task)} · ${label(task)}`}
    >
      <span className="tc-event-text">
        {!task.all_day && taskTime(task)} {label(task)}
      </span>
      <ChecklistBadge {...shown} />
    </button>
  );
}

// onWindow(«от~до» в UTC) — видимый период: экран задач просит у сервера задачи только за него
// counts — { [id задачи]: { total, done } }: свежие числа от окна задачи, пока список не перечитан
export default function TaskCalendar({ tasks, mode, onModeChange, onInspect, onNewTab, onWindow, counts = {} }) {
  const monthRef = useRef(null);
  const scrollRef = useRef(null);
  const [expandedAllDay, setExpandedAllDay] = useState('');
  const [cursor, setCursor] = useState(today);
  useEffect(() => {
    if (mode === 'month' && monthRef.current) monthRef.current.scrollTop = 0;
    else if (scrollRef.current) scrollRef.current.scrollTop = 8 * 48;
  }, [mode]);
  const firstTime = (
    mode === 'month'
      ? new Date(cursor.getFullYear(), cursor.getMonth(), 1)
      : mode === 'week'
        ? monday(cursor)
        : dayStart(cursor)
  ).getTime();
  const first = new Date(firstTime);
  const dates = useMemo(() => {
    const base = new Date(firstTime);
    if (mode === 'day') return [base];
    if (mode === 'week') return Array.from({ length: 7 }, (_, i) => addDays(base, i));
    const gridStart = monday(base);
    const lastDay = new Date(base.getFullYear(), base.getMonth() + 1, 0);
    const spanDays = Math.round((lastDay - gridStart) / 864e5) + 1;
    const cells = Math.ceil(spanDays / 7) * 7;
    return Array.from({ length: cells }, (_, i) => addDays(gridStart, i));
  }, [mode, firstTime]);
  const windowStart = dates[0].getTime(),
    windowEnd = addDays(dates[dates.length - 1], 1).getTime() - 1;
  useEffect(() => {
    onWindow?.(`${new Date(windowStart).toISOString()}~${new Date(windowEnd).toISOString()}`);
  }, [onWindow, windowStart, windowEnd]);
  const grouped = useMemo(() => {
    const byDay = new Map();
    tasks.forEach(task => {
      const date = parse(task.due_at);
      if (!date || !Number.isFinite(date.getTime())) return;
      const bucket = byDay.get(key(date)) ?? [];
      bucket.push({ task, date });
      byDay.set(key(date), bucket);
    });
    byDay.forEach(list => {
      list.sort((a, b) => Number(b.task.all_day) - Number(a.task.all_day) || a.date - b.date);
    });
    return byDay;
  }, [tasks]);
  const entries = date => grouped.get(key(date)) ?? [];
  const shift = n =>
    setCursor(current =>
      mode === 'month'
        ? new Date(current.getFullYear(), current.getMonth() + n, 1)
        : addDays(current, n * (mode === 'week' ? 7 : 1)),
    );
  const title =
    mode === 'month'
      ? format(cursor, { month: 'long', year: 'numeric' })
      : mode === 'week'
        ? `${format(first, { day: 'numeric', month: 'long' })} — ${format(addDays(first, 6), { day: 'numeric', month: 'long', year: 'numeric' })}`
        : format(cursor, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const cardLimit = mode === 'day' ? 4 : 2;
  const todayKey = key(today());
  const isToday = date => key(date) === todayKey;
  const showDay = date => {
    setCursor(dayStart(date));
    setExpandedAllDay('');
    onModeChange('day');
  };

  return (
    <div className="tc-calendar">
      <div className="tc-calendar-nav">
        <button aria-label={t('Предыдущий период')} onClick={() => shift(-1)}>
          <ChevronLeft size="md" />
        </button>
        <h2>{title}</h2>
        <button aria-label={t('Следующий период')} onClick={() => shift(1)}>
          <ChevronRight size="md" />
        </button>
      </div>
      {mode === 'month' ? (
        <div className="tc-calendar-month-scroll" ref={monthRef}>
          <div className="tc-calendar-weekdays">
            <span />
            {Array.from({ length: 7 }, (_, i) => (
              <span key={i}>{format(addDays(monday(today()), i), { weekday: 'short' })}</span>
            ))}
          </div>
          <div className="tc-calendar-month">
            {dates.map(date => {
              const dayEntries = entries(date);
              return (
                <div
                  key={key(date)}
                  className={`tc-calendar-month-cell${date.getMonth() !== cursor.getMonth() ? ' outside' : ''}${isToday(date) ? ' current' : ''}`}
                >
                  <button
                    className="tc-calendar-day-number"
                    onClick={() => showDay(date)}
                    aria-label={t('Открыть {0}', {
                      0: format(date, { day: 'numeric', month: 'long', year: 'numeric' }),
                    })}
                  >
                    {date.getDate()}
                  </button>
                  {dayEntries.slice(0, cardLimit).map(({ task }) => (
                    <Event key={task.id} task={task} onInspect={onInspect} onNewTab={onNewTab} live={counts[task.id]} />
                  ))}
                  {dayEntries.length > cardLimit && (
                    <button className="tc-calendar-more" onClick={() => showDay(date)}>
                      +{dayEntries.length - cardLimit} {taskNoun(dayEntries.length - cardLimit)}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="tc-calendar-schedule-scroll" ref={scrollRef}>
          <div className="tc-calendar-schedule" style={{ '--calendar-days': dates.length }}>
            <div className="tc-calendar-head">
              <div className="tc-calendar-gutter" />
              {dates.map(date => (
                <div className={`tc-calendar-head-day${isToday(date) ? ' current' : ''}`} key={key(date)}>
                  {mode === 'week'
                    ? format(date, { weekday: 'short', day: 'numeric', month: 'short' })
                    : t('Весь день')}
                </div>
              ))}
            </div>
            <div className="tc-calendar-all-day">
              <div className="tc-calendar-gutter">{mode === 'week' ? t('Весь день') : ''}</div>
              {dates.map(date => {
                const allDay = entries(date).filter(({ task }) => task.all_day);
                return (
                  <div className={`tc-calendar-all-day-cell${isToday(date) ? ' current' : ''}`} key={key(date)}>
                    {allDay.slice(0, expandedAllDay === key(date) ? undefined : 3).map(({ task }) => (
                      <Event
                        key={task.id}
                        task={task}
                        onInspect={onInspect}
                        onNewTab={onNewTab}
                        live={counts[task.id]}
                      />
                    ))}
                    {allDay.length > 3 && (
                      <button
                        className="tc-calendar-more"
                        onClick={() => setExpandedAllDay(current => (current === key(date) ? '' : key(date)))}
                      >
                        {expandedAllDay === key(date)
                          ? t('Свернуть')
                          : `+${allDay.length - 3} ${taskNoun(allDay.length - 3)}`}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="tc-calendar-hours">
              <div className="tc-calendar-time-axis">
                {Array.from({ length: 24 }, (_, hour) => (
                  <span key={hour} style={{ top: hour * 48 }}>
                    {String(hour).padStart(2, '0')}:00
                  </span>
                ))}
              </div>
              {dates.map(date => {
                const timed = entries(date).filter(({ task }) => !task.all_day);
                return (
                  <div className={`tc-calendar-hours-day${isToday(date) ? ' current' : ''}`} key={key(date)}>
                    {timed.map(({ task, date: at }, index) => {
                      const start = at.getHours() * 48 + at.getMinutes() * 0.8;
                      const duration = Math.max(
                        25,
                        Math.min(1440 - at.getHours() * 60 - at.getMinutes(), Number(task.duration_minutes) || 30) *
                          0.8,
                      );
                      const same = timed.filter(item => item.date.getTime() === at.getTime());
                      const position = same.findIndex(item => item.task.id === task.id);
                      return (
                        <Event
                          key={task.id}
                          task={task}
                          onInspect={onInspect}
                          onNewTab={onNewTab}
                          live={counts[task.id]}
                          timed
                          style={{
                            top: start,
                            height: duration,
                            left: `calc(${(position * 100) / same.length}% + 2px)`,
                            width: `calc(${100 / same.length}% - 4px)`,
                            zIndex: index + 1,
                          }}
                        />
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
      <button className="tc-calendar-today" onClick={() => setCursor(today())}>
        {t('Сегодня')}
      </button>
    </div>
  );
}
