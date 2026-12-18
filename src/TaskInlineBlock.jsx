// Задача раскрывается блоком под строкой вместо окна: чек-лист, «Результат» и «Выполнить», «Перенести: Завтра ·
// Через неделю · Через месяц · Дата», справа значки «Чек-лист», «Важная задача», «Изменить задачу», «Удалить задачу».
// Закрытая задача — пункты без правки, результат и «Вернуть в работу». Окно (TaskResultDialog) осталось календарю.
// Права приходят свойствами (canPatch — срок, canReopen, canDelete, canComplete — «Выполнить» и «Важная задача»,
// PATCH /tasks/:id с tasks.edit): блок их не считает, кроме правки пунктов — она у чек-листа своя (canEditChecklist
// и открытая задача). Без canComplete и остальных (гость) блок только показывает задачу и пункты.
// Где показать блок, решает экран: TaskBlockContext даёт строкам задач auth, права и обработчики; useBlockOpen —
// раскрыта одна задача на странице, открыли другую — эта сворачивается.
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { t, tn } from './i18n.js';
import { api } from './api.js';
import { Check, Checklist, Close, Delete, Edit, Important, Reschedule, Warning } from './icons.jsx';
import TaskChecklist from './TaskChecklist.jsx';
import DueTimePicker from './DueTimePicker.jsx';
import { dueFromPick, pickFromDue } from './due-input.js';
import { blockMoveOptions } from './quick-tasks.js';
import { canEditChecklist } from './access.js';
import ChecklistBadge, { useChecklistCounts } from './ChecklistBadge.jsx';
import './task-inline.css';

// { auth, rights(task) → { canPatch, canReopen, canDelete, canComplete }, onChanged, onEdit, onDelete };
// onEdit нет — нет значка «Изменить задачу»
export const TaskBlockContext = createContext(null);

const OPEN_EVENT = 'today:task-block-open';
// ключ раскрытой задачи (true, номер задачи) или null; раскрыли здесь — остальные на странице сворачиваются.
// [open, setOpen, toggleRef, close]: toggleRef — на кнопку строки, close(focus = true) сворачивает блок и возвращает
// фокус на эту кнопку («×», Esc, «Выполнить»); раскрыли другую задачу — фокус не трогаем
export function useBlockOpen() {
  const me = useId();
  const [open, setOpen] = useState(null);
  const toggleRef = useRef(null),
    refocus = useRef(false);
  useEffect(() => {
    if (open == null || open === false) return undefined;
    window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: me }));
    const other = event => event.detail !== me && setOpen(null);
    window.addEventListener(OPEN_EVENT, other);
    return () => window.removeEventListener(OPEN_EVENT, other);
  }, [open, me]);
  useEffect(() => {
    if (open != null || !refocus.current) return;
    refocus.current = false;
    if (toggleRef.current?.isConnected) toggleRef.current.focus({ preventScroll: true });
  }, [open]);
  const close = useCallback((focus = true) => {
    refocus.current = focus === true;
    setOpen(null);
  }, []);
  return [open, setOpen, toggleRef, close];
}

// «×» в строке раскрытой задачи: сворачивает без сохранения. Нажатие не забирает фокус у открытой правки пункта —
// иначе уход фокуса сохранил бы её
export function BlockClose({ onClose }) {
  return (
    <button
      type="button"
      className="btn btn-icon btn-ghost has-tip tip-end task-inline-close"
      data-tip={t('Свернуть без сохранения')}
      aria-label={t('Свернуть')}
      onMouseDown={event => event.preventDefault()}
      onClick={event => {
        event.stopPropagation();
        onClose();
      }}
    >
      <Close size="md" />
    </button>
  );
}

const MOVE_LABEL = { tomorrow: () => t('Завтра'), week: () => t('Через неделю'), month: () => t('Через месяц') };

export default function TaskInlineBlock({
  task,
  auth,
  canPatch = false,
  canReopen = false,
  canDelete = false,
  canComplete = false,
  onClose,
  onChanged,
  onEdit,
  onDelete,
  onCounts,
  initialResult = '',
}) {
  const closed = !!task.completed_at;
  // initialResult — текст, который уже набрали в поле результата строки (просроченная задача в ленте)
  const [result, setResult] = useState(initialResult),
    [counts, setCounts] = useState({ total: 0, done: 0 }),
    [adding, setAdding] = useState(false),
    [engaged, setEngaged] = useState(false),
    [important, setImportant] = useState(!!task.important),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => setImportant(!!task.important), [task.important]);
  // срок в окне «Дата» — сразу выбранный: следующий выбор (время после даты) идёт от него, а не от старого с сервера
  const [due, setDue] = useState(() => pickFromDue(task));
  useEffect(() => setDue(pickFromDue(task)), [task.due_at, task.all_day]); // eslint-disable-line react-hooks/exhaustive-deps
  // «Дата»: день приходит раньше времени, окно срока при этом открыто. Сохраняем один раз, когда окно закрылось:
  // запрос с перечитыванием списков на дне увёл бы задачу в другой список, блок с окном пропал бы до выбора времени
  const pendingDue = useRef(null);
  const dueBody = pick => dueFromPick(pick, Number(task.duration_minutes) || 30);
  // раскрытая задача: фокус в поле результата (с мышью) или на сам блок (телефон: клавиатура не выезжает сама)
  const rootRef = useRef(null),
    resultRef = useRef(null),
    quietFocus = useRef(false);
  useEffect(() => {
    const input = resultRef.current;
    if (input && window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) {
      quietFocus.current = true;
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
      quietFocus.current = false;
    } else rootRef.current?.focus({ preventScroll: true });
  }, []);
  // пункты отметили, добавили или убрали — списки на экране перечитываются, когда блок сворачивается (счётчик
  // «2/5» в других видах и строках — с сервера)
  const checklistChanged = useRef(false),
    changedHandler = useRef(onChanged);
  changedHandler.current = onChanged;
  // блок свернули, пока окно «Дата» с выбранным днём ещё открыто, — выбранное сохраняем
  const unmountDue = useRef(null);
  unmountDue.current = () => {
    const pick = pendingDue.current;
    pendingDue.current = null;
    return pick && patch(dueBody(pick));
  };
  useEffect(
    () => () => {
      const saved = unmountDue.current();
      if (saved) saved.then(() => changedHandler.current?.()).catch(() => {});
      else if (checklistChanged.current) changedHandler.current?.();
    },
    [],
  );
  const editList = canEditChecklist(auth) && !closed;
  const left = counts.total - counts.done;
  const patch = body => api('/tasks/' + task.id, { method: 'PATCH', body });
  const run = async (action, close = false) => {
    if (busy) return false;
    setBusy(true);
    setError('');
    try {
      await action();
      checklistChanged.current = false;
      await onChanged?.();
      if (close) onClose();
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const toggleImportant = async () => {
    const next = !important;
    setImportant(next);
    if (!(await run(() => patch({ important: next })))) setImportant(!next);
  };
  const saveDue = () => {
    const pick = pendingDue.current;
    if (!pick) return;
    pendingDue.current = null;
    run(() => patch(dueBody(pick)));
  };
  const moveTo = when =>
    run(
      () => patch({ due_at: when.toISOString(), all_day: false, duration_minutes: task.duration_minutes || 0 }),
      true,
    );
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      let ok = true;
      if (onDelete) ok = await onDelete(task);
      else {
        await api('/tasks/' + task.id, { method: 'DELETE' });
        await onChanged?.();
      }
      if (ok) onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const icon = (label, Icon, onClick, extra = {}) => (
    <button
      type="button"
      className={'btn btn-sm btn-icon has-tip' + (extra.className || '')}
      data-tip={label}
      aria-label={label}
      aria-pressed={extra.pressed}
      disabled={busy}
      onClick={onClick}
    >
      <Icon size="sm" fill={extra.pressed ? 'currentColor' : 'none'} />
    </button>
  );
  const icons = (
    <>
      {editList && icon(t('Чек-лист'), Checklist, () => setAdding(true))}
      {!closed &&
        canComplete &&
        icon(t('Важная задача'), Important, toggleImportant, {
          pressed: important,
          className: important ? ' is-on' : '',
        })}
      {onEdit &&
        icon(
          t('Изменить задачу'),
          Edit,
          () => {
            onClose(false);
            onEdit(task);
          },
          { className: ' tip-end' },
        )}
      {canDelete && icon(t('Удалить задачу'), Delete, remove, { className: ' btn-danger tip-end' })}
    </>
  );
  return (
    <div
      ref={rootRef}
      className={'task-inline' + (closed ? ' is-closed' : '')}
      data-block-task-id={task.id}
      tabIndex={-1}
      onKeyDown={event => {
        // Esc — как «×»: свернуть без сохранения (окно срока и правка пункта ловят свой Esc раньше)
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.stopPropagation();
        onClose();
      }}
    >
      <TaskChecklist
        task={task}
        editable={editList}
        open={adding}
        onOpenChange={setAdding}
        onCounts={next => {
          if (next.total !== (Number(task.checklist_total) || 0) || next.done !== (Number(task.checklist_done) || 0))
            checklistChanged.current = true;
          setCounts(next);
          onCounts?.(next);
        }}
      />
      {closed ? (
        <div className="task-inline-foot">
          <span className="task-inline-label">{t('Результат:')}</span>
          <span className="task-inline-outcome">{task.completion_result || t('Результат не указан')}</span>
          <span className="task-inline-gap" />
          {canReopen && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => run(() => patch({ completed: false }), true)}
            >
              {t('Вернуть в работу')}
            </button>
          )}
          {icons}
        </div>
      ) : (
        <>
          {/* предупреждение — когда берутся закрывать задачу: поле результата в фокусе или уже с текстом */}
          {canComplete && (engaged || result) && left > 0 && (
            <p className="task-checklist-warn">
              <Warning size="sm" />
              {t('Не отмечено {n} {word} из {total}. Задачу можно закрыть, пункты останутся как есть.', {
                n: left,
                word: tn(left, 'пункт', 'пункта', 'пунктов'),
                total: counts.total,
              })}
            </p>
          )}
          {canComplete && (
            <form
              className="task-inline-result"
              onSubmit={event => {
                event.preventDefault();
                run(() => patch({ completed: true, result: result.trim() }), true);
              }}
            >
              <input
                ref={resultRef}
                className="field"
                value={result}
                maxLength={5000}
                placeholder={t('Результат')}
                aria-label={t('Результат задачи')}
                onFocus={() => quietFocus.current || setEngaged(true)}
                onPointerDown={() => setEngaged(true)}
                onChange={event => setResult(event.target.value)}
              />
              <button className="btn btn-primary" disabled={busy}>
                <Check size="sm" /> {t('Выполнить')}
              </button>
            </form>
          )}
          {/* без прав записи (гость) нижней строки нет: ни переноса, ни значков */}
          {(canPatch || canComplete || editList || onEdit || canDelete) && (
            <div className="task-inline-foot">
              {canPatch && (
                <>
                  <span className="task-inline-label">{t('Перенести:')}</span>
                  {blockMoveOptions().map(option => (
                    <button
                      key={option.key}
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => moveTo(option.due)}
                    >
                      {MOVE_LABEL[option.key]()}
                    </button>
                  ))}
                  <DueTimePicker
                    {...due}
                    placement="auto"
                    size="sm"
                    taskType={task.task_type || 'Связаться'}
                    buttonClassName="btn task-inline-date"
                    buttonLabel={
                      <>
                        <Reschedule size="sm" /> {t('Дата')}
                      </>
                    }
                    onChange={pick => {
                      if (!pick.date) return;
                      setDue(pick);
                      pendingDue.current = pick;
                    }}
                    onOpenChange={isOpen => isOpen || saveDue()}
                  />
                </>
              )}
              <span className="task-inline-gap" />
              {icons}
            </div>
          )}
        </>
      )}
      {error && (
        <p className="task-inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// свойства блока для строки задачи из TaskBlockContext экрана
export const blockProps = (ctx, task) => ({
  auth: ctx.auth,
  ...ctx.rights(task),
  onChanged: ctx.onChanged,
  onEdit: ctx.onEdit,
  onDelete: ctx.onDelete,
});

// строка задачи кнопкой (история контакта и компании, «Предстоящие задачи»): щелчок раскрывает блок под ней,
// повторный — сворачивает; справа счётчик пунктов и у раскрытой — «×»
export function TaskToggle({ task, className = '', children }) {
  const ctx = useContext(TaskBlockContext);
  const [open, setOpen, toggleRef, close] = useBlockOpen();
  const expanded = !!ctx && !!open;
  const [counts, setCounts] = useChecklistCounts(task);
  return (
    <>
      <div className={'task-toggle' + (expanded ? ' task-row-open' : '')}>
        <button
          ref={toggleRef}
          type="button"
          className={className}
          aria-expanded={expanded}
          onClick={() => setOpen(expanded ? null : true)}
        >
          {children}
        </button>
        <ChecklistBadge {...counts} />
        {expanded && <BlockClose onClose={close} />}
      </div>
      {expanded && <TaskInlineBlock task={task} {...blockProps(ctx, task)} onClose={close} onCounts={setCounts} />}
    </>
  );
}
