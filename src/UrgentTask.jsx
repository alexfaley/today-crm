import { t } from './i18n.js';
import { useContext, useEffect, useState } from 'react';
import { Task, Important } from './icons.jsx';
import { RichText } from './RichText.jsx';
import { plainText } from './rich-text-html.js';
import AttachmentThumbs from './AttachmentThumbs.jsx';
import { taskState, taskWhen, overdueLabel } from './deal-feed.js';
import TaskInlineBlock, { BlockClose, TaskBlockContext, blockProps, useBlockOpen } from './TaskInlineBlock.jsx';
import ChecklistBadge, { useChecklistCounts } from './ChecklistBadge.jsx';

export default function UrgentTask({ task, onComplete, onImportant }) {
  const [result, setResult] = useState(''),
    [busy, setBusy] = useState(false),
    [important, setImportant] = useState(!!task.important);
  useEffect(() => setImportant(!!task.important), [task.important]);
  const state = taskState(task);
  // щелчок по тексту раскрывает блок задачи (TaskInlineBlock, TaskBlockContext экрана); поле результата карточки — в блоке
  const block = useContext(TaskBlockContext);
  const [open, setOpen, toggleRef, close] = useBlockOpen();
  const expanded = !!block && !!open;
  const [counts, setCounts] = useChecklistCounts(task);
  const complete = async event => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      if (await onComplete(task, result.trim())) setResult('');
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
    <div
      className={`timeline-item urgent-task is-${state}${expanded ? ' task-row-open' : ''}`}
      data-overdue={state === 'overdue' || undefined}
      data-task-id={task.id}
    >
      <span className="urgent-task-icon" aria-hidden="true">
        <Task size="md" />
      </span>
      <div className="urgent-task-body">
        <div className="urgent-task-meta">
          {taskWhen(task)}
          {overdueLabel(task) && ` ${overdueLabel(task)}`} {t('для')} {task.owner_name || t('без ответственного')}
          <ChecklistBadge {...counts} />
          {expanded && <BlockClose onClose={close} />}
          {onImportant && !expanded && (
            <button
              type="button"
              className={'urgent-task-star' + (important ? ' on' : '')}
              aria-pressed={important}
              title={important ? t('Важная задача: снять отметку') : t('Отметить задачу важной')}
              onClick={toggleImportant}
            >
              <Important size="sm" fill={important ? 'currentColor' : 'none'} />
            </button>
          )}
        </div>
        <button
          ref={toggleRef}
          type="button"
          className="urgent-task-title"
          onClick={() => setOpen(expanded ? null : true)}
          aria-expanded={expanded}
          title={t('Открыть задачу')}
        >
          <b>{t(task.task_type || 'Связаться')}</b>
          {task.title && (
            <>
              {' — '}
              <RichText className="urgent-task-text" text={task.title} />
            </>
          )}
        </button>
        {(task.attachments || []).length > 0 && <AttachmentThumbs files={task.attachments} />}
        {expanded && (
          <TaskInlineBlock
            task={task}
            {...blockProps(block, task)}
            onClose={close}
            onCounts={setCounts}
            initialResult={result}
          />
        )}
        {/* onComplete нет — нет права tasks.edit (PATCH /tasks/:id): поля результата и «Выполнить» нет */}
        {!expanded && onComplete && (
          <form className="urgent-task-complete" onSubmit={complete}>
            <input
              className="field"
              aria-label={t('Результат задачи {0}', { 0: plainText(task.title) || task.task_type || t('Связаться') })}
              placeholder={t('Добавить результат')}
              maxLength={5000}
              value={result}
              onChange={event => setResult(event.target.value)}
            />
            <button className="btn btn-primary" disabled={busy}>
              {busy ? t('Сохраняем…') : t('Выполнить')}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
