import { t } from './i18n.js';
import { useContext, useState } from 'react';
import { Check, Add } from './icons.jsx';
import { RichText } from './RichText.jsx';
import { OpenTaskRow } from './DealOpenTasks.jsx';
import { openTasksOrder, parseStamp, taskState } from './deal-feed.js';
import { plural } from './reminder-schedule.js';
import { journalDay, journalTime } from './journal-date.js';
import TaskInlineBlock, { BlockClose, TaskBlockContext, blockProps, useBlockOpen } from './TaskInlineBlock.jsx';
import ChecklistBadge, { useChecklistCounts } from './ChecklistBadge.jsx';
import './deal-tasks-tab.css';

// today CRM: вкладка «Задачи» в левой колонке сделки вместо «Статистики».
// Сверху «+ Поставить задачу» (форма в ленте сразу на задаче), дальше открытые задачи группами: «Просрочено»
// (стандартный красный), «Сегодня», «Предстоящие»; выполненные свёрнуты. Щелчок по тексту — блок задачи под строкой,
// ✓ — поле результата в строке, «в ленте» — прокрутка ленты к карточке задачи. Внизу — данные бывшей «Статистики».
const when = stamp => {
  const day = journalDay(stamp);
  return t('{0} в {1}', { 0: /^\d/.test(day) ? day : day.toLocaleLowerCase('ru-RU'), 1: journalTime(stamp) }); // «сегодня в 01:13»
};

function DoneRow({ task }) {
  const block = useContext(TaskBlockContext);
  const [open, setOpen, toggleRef, close] = useBlockOpen();
  const expanded = !!block && !!open;
  const [counts, setCounts] = useChecklistCounts(task);
  return (
    <li className={'deal-tab-done' + (expanded ? ' task-row-open' : '')}>
      <span className="deal-tab-done-icon" aria-hidden="true">
        <Check size="xs" />
      </span>
      <button
        ref={toggleRef}
        type="button"
        className="deal-tab-done-text"
        onClick={() => setOpen(expanded ? null : true)}
        aria-expanded={expanded}
        title={t('Открыть задачу')}
      >
        <time>{journalDay(task.completed_at)}</time>{' '}
        <s>
          {t(task.task_type || 'Связаться')}
          {task.title && (
            <>
              {' — '}
              <RichText className="deal-tab-done-title" text={task.title} />
            </>
          )}
        </s>
        {task.completion_result ? <span className="deal-tab-done-result"> · {task.completion_result}</span> : ''}
      </button>
      <ChecklistBadge {...counts} />
      {expanded && <BlockClose onClose={close} />}
      {expanded && <TaskInlineBlock task={task} {...blockProps(block, task)} onClose={close} onCounts={setCounts} />}
    </li>
  );
}

// eventsMore — переписка загружена не вся (страницами): число событий — «не меньше», со знаком «+»
export default function DealTasksTab({
  deal,
  events,
  eventsMore = false,
  onComplete,
  onImportant,
  onAddTask,
  onShowInFeed,
  meta = true,
}) {
  const [showDone, setShowDone] = useState(false);
  const open = openTasksOrder(deal.tasks);
  const groups = [
    ['overdue', t('Просрочено'), open.filter(task => taskState(task) === 'overdue')],
    ['today', t('Сегодня'), open.filter(task => taskState(task) === 'today')],
    ['future', t('Предстоящие'), open.filter(task => !['overdue', 'today'].includes(taskState(task)))],
  ].filter(([, , items]) => items.length);
  const done = deal.tasks
    .filter(task => task.completed_at)
    .sort((a, b) => parseStamp(b.completed_at) - parseStamp(a.completed_at));
  return (
    <div className="deal-tasks-tab">
      {onAddTask && (
        <button type="button" className="deal-tab-add" onClick={onAddTask}>
          <Add size="sm" /> {t('Поставить задачу')}
        </button>
      )}
      {!open.length && <p className="deal-tab-empty">{t('Открытых задач нет.')}</p>}
      {groups.map(([key, title, items]) => (
        <section key={key} className={'deal-tab-group is-' + key} aria-label={title}>
          <h3>
            {title} · {items.length}
          </h3>
          <ul className="deal-open-tasks deal-tab-list">
            {items.map(task => (
              <OpenTaskRow
                key={task.id}
                compact
                task={task}
                onComplete={onComplete}
                onImportant={onImportant}
                onShowInFeed={key === 'future' ? undefined : onShowInFeed}
              />
            ))}
          </ul>
        </section>
      ))}
      {done.length > 0 && (
        <section className="deal-tab-group is-done">
          <button
            type="button"
            className="deal-tab-done-toggle"
            aria-expanded={showDone}
            onClick={() => setShowDone(v => !v)}
          >
            {showDone ? '▾' : '▸'} {t('Выполненные ·')} {done.length}
          </button>
          {showDone && (
            <ul className="deal-tab-done-list">
              {done.map(task => (
                <DoneRow key={task.id} task={task} />
              ))}
            </ul>
          )}
        </section>
      )}
      {meta && (
        <p className="deal-tab-meta">
          {t('Сделка создана')} {when(deal.created_at)} {t('· изменена')} {when(deal.updated_at)} · {events}
          {eventsMore ? '+' : ''} {plural(events, 'событие', 'события', 'событий')}
        </p>
      )}
    </div>
  );
}
