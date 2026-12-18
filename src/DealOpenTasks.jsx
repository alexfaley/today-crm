import { t, intlLocale } from './i18n.js';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Task, Important, Close } from './icons.jsx';
import { RichLine, RichText } from './RichText.jsx';
import { plainText } from './rich-text-html.js';
import AttachmentThumbs from './AttachmentThumbs.jsx';
import { openTasksOrder, overdueLabel, parseStamp, taskState, taskWhen } from './deal-feed.js';
import { plural } from './reminder-schedule.js';
import { usePhone } from './phone.js';
import PhoneSheet from './PhoneSheet.jsx';
import TaskInlineBlock, { BlockClose, TaskBlockContext, blockProps, useBlockOpen } from './TaskInlineBlock.jsx';
import ChecklistBadge, { useChecklistCounts } from './ChecklistBadge.jsx';
import './deal-open-tasks.css';

export function OpenTaskRow({ task, onComplete, onImportant, compact = false, onShowInFeed, onExpandedChange }) {
  const [completing, setCompleting] = useState(false),
    [result, setResult] = useState(''),
    [busy, setBusy] = useState(false),
    [important, setImportant] = useState(!!task.important);
  useEffect(() => setImportant(!!task.important), [task.important]); // важность могли поменять в блоке задачи
  const state = taskState(task);
  const phone = usePhone();
  // щелчок по тексту раскрывает блок задачи под строкой (TaskInlineBlock; права и обработчики — TaskBlockContext экрана)
  const block = useContext(TaskBlockContext);
  const [open, setOpen, toggleRef, close] = useBlockOpen();
  const expanded = !!block && !!open;
  const [counts, setCounts] = useChecklistCounts(task);
  // список под строкой ввода: пока у строки раскрыт блок, список не сворачивается (DealOpenTasks)
  useLayoutEffect(() => {
    if (!expanded || !onExpandedChange) return undefined;
    onExpandedChange(task.id, true);
    return () => onExpandedChange(task.id, false);
  }, [expanded, task.id, onExpandedChange]);
  const inspect = () => {
    setCompleting(false);
    setOpen(expanded ? null : true);
  };
  const complete = async event => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      if (await onComplete(task, result.trim())) {
        setResult('');
        setCompleting(false);
      }
    } finally {
      setBusy(false);
    }
  };
  const toggleImportant = async () => {
    const next = !important;
    setImportant(next);
    if (!(await onImportant?.(task, next))) setImportant(!next);
  };
  return (
    <li className={`open-task is-${state}${important ? ' is-important' : ''}${expanded ? ' task-row-open' : ''}`}>
      <div className="open-task-line">
        <Task size="sm" aria-hidden="true" />
        <button
          ref={toggleRef}
          type="button"
          className="open-task-text"
          onClick={inspect}
          aria-expanded={expanded}
          title={t('Открыть задачу')}
        >
          <span className="open-task-when">
            {taskWhen(task)}
            {overdueLabel(task) && ` ${overdueLabel(task)}`}
            {compact ? '' : t(' для {0}', { 0: task.owner_name || t('без ответственного') })}
          </span>{' '}
          <b>{t(task.task_type || 'Связаться')}</b>
          {task.title && (
            <>
              {' — '}
              <RichText className="open-task-title" text={task.title} />
            </>
          )}
        </button>
        <ChecklistBadge {...counts} />
        {expanded && <BlockClose onClose={close} />}
        {onImportant && !expanded && (
          <button
            type="button"
            className={'open-task-star' + (important ? ' on' : '')}
            aria-pressed={important}
            title={important ? t('Важная задача: снять отметку') : t('Отметить задачу важной')}
            onClick={toggleImportant}
          >
            <Important size="sm" fill={important ? 'currentColor' : 'none'} />
          </button>
        )}
        {onShowInFeed && !expanded && (
          <button type="button" className="open-task-feed" onClick={() => onShowInFeed(task)}>
            {t('в ленте')}
          </button>
        )}
        {/* onComplete нет — нет права tasks.edit (PATCH /tasks/:id): кнопки «Выполнить» нет */}
        {!completing && !expanded && onComplete && (
          <button
            type="button"
            className={'open-task-done btn btn-sm' + (compact ? ' btn-icon has-tip tip-end' : '')}
            aria-label={t('Выполнить')}
            data-tip={compact ? t('Выполнить') : undefined}
            onClick={() => setCompleting(true)}
          >
            <Check size="sm" />
            {compact ? '' : t(' Выполнить')}
          </button>
        )}
      </div>
      {(task.attachments || []).length > 0 && (
        <div className="open-task-files">
          <AttachmentThumbs files={task.attachments} />
        </div>
      )}
      {expanded && <TaskInlineBlock task={task} {...blockProps(block, task)} onClose={close} onCounts={setCounts} />}
      {completing && phone && (
        <PhoneSheet title={t('Задача выполнена')} onClose={() => setCompleting(false)}>
          <form className="phone-complete" onSubmit={complete}>
            <p className="phone-complete-task">
              <span>{taskWhen(task)}</span> <b>{t(task.task_type || 'Связаться')}</b>
              {task.title && (
                <>
                  {' — '}
                  <RichLine text={task.title} />
                </>
              )}
            </p>
            <textarea
              className="field"
              autoFocus
              rows={3}
              aria-label={t('Результат задачи {0}', { 0: plainText(task.title) })}
              placeholder={t('Результат (необязательно)')}
              value={result}
              onChange={event => setResult(event.target.value)}
            />
            <button className="btn btn-success phone-complete-done" disabled={busy}>
              <Check size="md" /> {busy ? t('Сохраняем…') : t('Готово')}
            </button>
          </form>
        </PhoneSheet>
      )}
      {completing && !phone && (
        <form className="open-task-complete" onSubmit={complete}>
          <input
            className="field"
            autoFocus
            aria-label={t('Результат задачи {0}', { 0: plainText(task.title) })}
            placeholder={t('Результат (необязательно)')}
            value={result}
            onChange={event => setResult(event.target.value)}
            onKeyDown={event => event.key === 'Escape' && setCompleting(false)}
          />
          <button className="btn btn-success" disabled={busy}>
            {busy ? t('Сохраняем…') : t('Готово')}
          </button>
          <button
            type="button"
            className="btn btn-icon"
            aria-label={t('Отменить')}
            onClick={() => setCompleting(false)}
          >
            <Close size="sm" />
          </button>
        </form>
      )}
    </li>
  );
}

const LONG = 5,
  SHORT = 3;
const dayMonth = task => {
  const due = task.due_at ? parseStamp(task.due_at) : null;
  return due && Number.isFinite(due.getTime())
    ? due.toLocaleDateString(intlLocale(), { day: '2-digit', month: '2-digit' })
    : '';
};
export default function DealOpenTasks({ tasks, onComplete, onImportant, folded = false, overdue = 0 }) {
  const [showAll, setShowAll] = useState(false);
  const [peek, setPeek] = useState(false);
  // номер задачи, у которой раскрыт блок: мышь ушла с раскрытого списка — он не сворачивается, пока блок открыт;
  // блок свернули — список уходит в полоску, если мышь так и не вернулась. Ссылки, а не состояние: уход мыши сразу
  // после раскрытия должен видеть раскрытую строку до следующей отрисовки
  const rowOpen = useRef(null),
    leftOpen = useRef(false);
  const onExpandedChange = useCallback((id, on) => {
    if (on) rowOpen.current = id;
    else if (rowOpen.current === id) {
      rowOpen.current = null;
      if (leftOpen.current) {
        leftOpen.current = false;
        setPeek(false);
      }
    }
  }, []);
  useEffect(() => {
    if (!folded) setPeek(false); // форму отправили или очистили — касанием раскрытые задачи снова обычные
  }, [folded]);
  const open = openTasksOrder(tasks);
  if (!open.length) return null;
  const cut = open.length > LONG && !showAll,
    shown = cut ? open.slice(0, SHORT) : open,
    hidden = open.length - SHORT,
    until = dayMonth(open[open.length - 1]);
  const shut = folded && !peek;
  return (
    <div
      className={'deal-open-tasks-box' + (shut ? ' is-folded' : '')}
      onPointerEnter={event => {
        if (event.pointerType !== 'mouse') return;
        leftOpen.current = false;
        if (folded) setPeek(true);
      }}
      onPointerLeave={event => {
        if (event.pointerType !== 'mouse') return;
        if (rowOpen.current != null) leftOpen.current = true;
        else setPeek(false);
      }}
    >
      <div className="open-tasks-strip-row">
        <div className="open-tasks-strip-clip">
          <button
            type="button"
            className="open-tasks-strip"
            tabIndex={shut ? 0 : -1}
            aria-hidden={!shut}
            aria-expanded={!shut}
            onClick={() => setPeek(true)}
          >
            <Task size="sm" aria-hidden="true" />{' '}
            <b>
              {t('Задачи')} {open.length}
            </b>
            {overdue > 0 && (
              <b className="open-tasks-overdue">
                {' '}
                · {overdue} {t('просрочено')}
              </b>
            )}
          </button>
        </div>
      </div>
      <div className="open-tasks-fold" inert={shut || undefined}>
        <ul className="deal-open-tasks" aria-label={t('Открытые задачи: {0}', { 0: open.length })}>
          {shown.map(task => (
            <OpenTaskRow
              key={task.id}
              task={task}
              onComplete={onComplete}
              onImportant={onImportant}
              onExpandedChange={onExpandedChange}
            />
          ))}
          {cut && (
            <li className="open-task-more">
              <button type="button" onClick={() => setShowAll(true)}>
                {t('▸ Ещё')} {hidden} {plural(hidden, 'задача', 'задачи', 'задач')}
                {until ? t(': до {0}', { 0: until }) : ''}
              </button>
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}
