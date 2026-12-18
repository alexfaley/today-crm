// today CRM: быстрые действия с задачей — в быстром окне сделки и в списке задач. Всё по щелчку,
// без наведения: «✓» — выполнить с результатом, «Перенести» — +1 час, завтра, понедельник, через N р. д., своя дата;
// у пинга — «Пинганул»: закрыть с результатом «Написал» и поставить следующий пинг через N рабочих дней.
// compact — строка задачи быстрого окна: дата — кнопка переноса, текст, «Пинганул», ⏱, ✓;
// поле результата раскрывается под строкой, в нём серым — частый ответ менеджера (src/result-hints.js).
// children в compact может быть функцией ({ open, toggle }): щелчок по тексту выделяет задачу и открывает поле результата.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { plainText } from './rich-text-html.js';
import { useDismiss } from './use-dismiss.js';
import { Check, Reschedule, Trigger } from './icons.jsx';
import { addWorkdays, rescheduleOptions } from './quick-tasks.js';
import { usePingDays } from './ping-days.js';
import DueTimePicker from './DueTimePicker.jsx';
import { forgetHints, ghostTail, loadHints, matchHint } from './result-hints.js';
import './quick-tasks.css';

const RESCHEDULE_LABEL = {
  hour: () => t('+1 час'),
  tomorrow: () => t('Завтра, 10:00'),
  monday: () => t('Понедельник, 10:00'),
  workdays: n => t('Через {0} р. д.', { 0: n }),
};
const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// в быстром окне раскрыта одна задача: открыли другую — эта сворачивается
const OPEN_EVENT = 'today:quick-task-open';
const startsWith = (hint, typed) => {
  const low = hint.toLocaleLowerCase('ru'),
    head = typed.toLocaleLowerCase('ru');
  return low.startsWith(head) && low.length > head.length;
};

// поле результата растёт по мере ввода до пяти строк; Enter — «Готово», Shift+Enter — новая строка.
// ghost — серый хвост подсказки поверх поля; клавиши подсказок обрабатывает onHintKey
function ResultField({ label, value, onChange, ghost = '', onHintKey }) {
  const ref = useRef(null),
    ghostRef = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    el.style.height = 'auto';
    el.style.height = Math.max(el.scrollHeight, ghostRef.current?.scrollHeight || 0) + 2 + 'px';
  }, [value, ghost]);
  const field = (
    <textarea
      ref={ref}
      className="field qt-result"
      rows={1}
      autoFocus
      aria-label={label}
      placeholder={ghost ? '' : t('Результат (необязательно)')}
      value={value}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (onHintKey?.(event)) return;
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.form.requestSubmit();
        }
      }}
    />
  );
  if (!onHintKey) return field;
  return (
    <span className="qt-ghostbox">
      <span className="qt-ghost" ref={ghostRef} aria-hidden="true">
        <span className="qt-ghost-typed">{value}</span>
        {ghost}
      </span>
      {field}
    </span>
  );
}

export default function TaskQuickActions({
  task,
  api,
  onChanged,
  onError,
  onOpenDeal,
  compact = false,
  when = '',
  whenFull = '',
  late = false,
  // открыть с полем результата: «Выполнить» в «Моём дне» открывает быстрое окно на этой задаче;
  // значение — метка нажатия, повторное нажатие на ту же задачу снова раскрывает поле
  startDone = 0,
  children,
}) {
  const pingDays = usePingDays();
  const [mode, setMode] = useState(startDone ? 'done' : null), // 'done' | 'move' | 'custom'
    [result, setResult] = useState(''),
    [custom, setCustom] = useState({ date: '', time: '' }),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (startDone) setMode('done');
  }, [startDone]);
  // подсказки результата: до трёх частых ответов; pick — выбранный стрелками, off — убраны Esc
  const [hints, setHints] = useState([]),
    [pick, setPick] = useState(0),
    [off, setOff] = useState(false);
  const boxRef = useRef(null),
    resultRef = useRef(null);
  const type = task.task_type || 'Связаться';
  useEffect(() => {
    if (!compact || mode !== 'done') return undefined;
    let live = true;
    setPick(0);
    setOff(false);
    loadHints(api, type).then(list => live && setHints(list));
    return () => {
      live = false;
    };
  }, [compact, mode, api, type]);
  const matching = compact && !result.includes('\n') ? hints.filter(hint => startsWith(hint, result)) : [];
  const shown = off ? null : matching[pick % Math.max(matching.length, 1)] || matchHint(hints, result);
  const ghost = mode === 'done' && compact ? ghostTail(shown, result) : '';
  // Esc: сначала убирает серую подсказку, второй — закрывает поле
  // в быстром окне нажатие на другую задачу не сворачивает эту сразу: иначе список подскакивает под курсором
  // и щелчок попадает мимо; эта сворачивается, когда другая раскрылась
  useDismiss(
    !!mode,
    event => {
      if (event?.type === 'keydown' && ghost) setOff(true);
      else {
        setMode(null);
        // Esc с клавиатуры: фокус остаётся у задачи (кнопка ✓), и следующий Esc закрывает быстрое окно
        if (event?.type === 'keydown') requestAnimationFrame(() => boxRef.current?.querySelector('.qt-done')?.focus());
      }
    },
    [boxRef],
    { escapeFirst: true, keep: compact ? '.qt-row' : undefined },
  );
  useEffect(() => {
    if (!compact || !mode) return undefined;
    window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: task.id }));
    const other = event => event.detail !== task.id && setMode(null);
    window.addEventListener(OPEN_EVENT, other);
    return () => window.removeEventListener(OPEN_EVENT, other);
  }, [compact, mode, task.id]);
  const accept = hint => {
    setResult(hint);
    setPick(0);
    setOff(false);
    resultRef.current?.querySelector('textarea')?.focus();
  };
  const onHintKey = event => {
    if (!ghost && !['ArrowUp', 'ArrowDown'].includes(event.key)) return false;
    const field = event.currentTarget;
    const atEnd = field.selectionStart === field.value.length && field.selectionEnd === field.value.length;
    if ((event.key === 'ArrowRight' && atEnd) || (event.key === 'Tab' && !event.shiftKey)) {
      event.preventDefault();
      setResult(shown);
      setPick(0);
      return true;
    }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && matching.length > 1) {
      event.preventDefault();
      setOff(false);
      setPick(current => (current + (event.key === 'ArrowDown' ? 1 : matching.length - 1)) % matching.length);
      return true;
    }
    return false;
  };
  const run = async action => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
      setMode(null);
      setResult('');
      await onChanged?.();
    } catch (error) {
      onError?.(error);
    } finally {
      setBusy(false);
    }
  };
  const patch = body => api('/tasks/' + task.id, { method: 'PATCH', body });
  const moveTo = (due, allDay = false) =>
    run(() => patch({ due_at: due.toISOString(), all_day: allDay, duration_minutes: task.duration_minutes || 0 }));
  const pinged = () =>
    run(async () => {
      await patch({ completed: true, result: t('Написал') });
      await api('/tasks', {
        method: 'POST',
        body: {
          title: task.title || '',
          task_type: 'пинг',
          deal_id: task.deal_id || null,
          contact_id: task.deal_id ? null : task.contact_id || null,
          company_id: task.deal_id || task.contact_id ? null : task.company_id || null,
          owner_id: task.owner_id,
          due_at: addWorkdays(new Date(), pingDays).toISOString(),
          duration_minutes: task.duration_minutes || 0,
          all_day: false,
        },
      });
    });
  const ping = task.task_type === 'пинг' && !task.completed_at;
  if (task.completed_at) return null;
  const toggleMove = () => setMode(mode === 'move' || mode === 'custom' ? null : 'move');
  const doneForm = mode === 'done' && (
    <form
      ref={resultRef}
      className={compact ? 'qt-inline' : 'qt-pop qt-form'}
      onSubmit={event => {
        event.preventDefault();
        run(async () => {
          await patch({ completed: true, result: result.trim() });
          forgetHints(type);
        });
      }}
    >
      <ResultField
        label={t('Результат задачи {0}', { 0: plainText(task.title) || t(type) })}
        value={result}
        onChange={value => {
          setResult(value);
          setPick(0);
          setOff(false);
        }}
        ghost={ghost}
        onHintKey={compact ? onHintKey : undefined}
      />
      <button className="btn btn-sm btn-success" disabled={busy}>
        {t('Готово')}
      </button>
      {!compact && (
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setMode(null)}>
          {t('Отмена')}
        </button>
      )}
      {compact && matching.length > 0 && (
        <span className="qt-hints" role="group" aria-label={t('Частые ответы')}>
          {matching.map((hint, index) => (
            <button
              key={hint}
              type="button"
              className={'qt-hint' + (!off && index === pick % matching.length ? ' on' : '')}
              title={hint}
              onClick={() => accept(hint)}
            >
              {hint}
            </button>
          ))}
        </span>
      )}
    </form>
  );
  const moveMenu = mode === 'move' && (
    <div className="qt-pop menu-panel" role="menu" aria-label={t('Перенести')}>
      {rescheduleOptions(new Date(), pingDays).map(option => (
        <button key={option.key} role="menuitem" disabled={busy} onClick={() => moveTo(option.due)}>
          {RESCHEDULE_LABEL[option.key](option.days)}
        </button>
      ))}
      <button
        role="menuitem"
        onClick={() => {
          setCustom({ date: dayKey(new Date(Date.now() + 86400000)), time: '10:00' });
          setMode('custom');
        }}
      >
        {t('Своя дата…')}
      </button>
    </div>
  );
  // своя дата — тот же календарь, что в карточке сделки, раскрыт сразу; «Перенести» сохраняет
  const customForm = mode === 'custom' && (
    <form
      className={compact ? 'qt-inline' : 'qt-pop qt-form'}
      onSubmit={event => {
        event.preventDefault();
        if (!custom.date) return;
        const [y, m, d] = custom.date.split('-').map(Number),
          due = new Date(y, m - 1, d);
        if (custom.time) {
          const [h, min] = custom.time.split(':').map(Number);
          due.setHours(h, min, 0, 0);
        } else due.setHours(23, 59, 0, 0);
        moveTo(due, !custom.time);
      }}
    >
      <DueTimePicker
        date={custom.date}
        time={custom.time}
        taskType={type}
        size="sm"
        placement="auto"
        defaultOpen
        onChange={setCustom}
      />
      <button className="btn btn-sm btn-primary" disabled={busy || !custom.date}>
        {t('Перенести')}
      </button>
    </form>
  );
  const moveButton = (
    <button
      type="button"
      className="btn btn-sm btn-icon qt-icon"
      aria-label={t('Перенести')}
      aria-haspopup="menu"
      aria-expanded={mode === 'move' || mode === 'custom'}
      onClick={toggleMove}
    >
      <Reschedule size="sm" />
    </button>
  );
  const doneButton = (
    <button
      type="button"
      className="btn btn-sm btn-icon qt-icon qt-done"
      aria-label={t('Выполнить')}
      aria-expanded={mode === 'done'}
      onClick={() => setMode(mode === 'done' ? null : 'done')}
    >
      <Check size="sm" />
    </button>
  );
  if (compact)
    return (
      <div className={'qt qt-row' + (late ? ' is-late' : '') + (mode ? ' is-open' : '')} ref={boxRef}>
        <button
          type="button"
          className="qt-when"
          aria-label={t('Срок: {0}. Перенести', { 0: whenFull || when })}
          title={whenFull || when}
          aria-haspopup="menu"
          aria-expanded={mode === 'move' || mode === 'custom'}
          onClick={toggleMove}
        >
          {when}
        </button>
        <div className="qt-text">
          {typeof children === 'function'
            ? children({ open: !!mode, toggle: () => setMode(mode ? null : 'done') })
            : children}
        </div>
        <span className="qt-acts">
          {ping && (
            <button type="button" className="qt-ping-chip" disabled={busy} onClick={pinged}>
              {t('Пинганул')}
            </button>
          )}
          {moveButton}
          {doneButton}
        </span>
        {moveMenu}
        {customForm}
        {doneForm}
      </div>
    );
  return (
    <span className="qt" ref={boxRef}>
      {ping && (
        <button type="button" className="btn btn-sm qt-ping" disabled={busy} onClick={pinged}>
          <Check size="sm" /> {t('Пинганул')}
        </button>
      )}
      {doneButton}
      {moveButton}
      {onOpenDeal && task.deal_id && (
        <button
          type="button"
          className="btn btn-sm btn-icon qt-icon"
          data-quick-deal
          aria-label={t('Панель сделки')}
          onClick={() => onOpenDeal(task.deal_id)}
        >
          <Trigger size="sm" />
        </button>
      )}
      {doneForm}
      {moveMenu}
      {customForm}
    </span>
  );
}
