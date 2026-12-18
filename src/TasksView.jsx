import { quiet } from './quiet.js';
import { t, intlLocale, tn } from './i18n.js';
import { useCallback, useContext, useEffect, useEffectEvent, useMemo, useState } from 'react';
import { inkOn } from './color-palette.js';
import { api } from './api.js';
import { useTaskQuery } from './task-data.js';
import { taskParams } from './task-query.js';
import { Check, Delete, Warning } from './icons.jsx';
import './task-result.css';
import './task-board.css';
import { taskBoardSchedule, taskSchedule } from './task-time.js';
import { hintStates, sortImportantFirst } from './task-filter.js';
import TaskList from './TaskList.jsx';
import TaskCalendar from './TaskCalendar.jsx';
import ImportantToggle from './ImportantToggle.jsx';
import DueTimePicker from './DueTimePicker.jsx';
import { PickMenu } from './PickMenu.jsx';
import { taskLabel, taskTypes } from './task-types.js';
import { taskState } from './deal-feed.js';
import { dueFromPick, pickFromDue } from './due-input.js';
import { ownerDayTasks } from './owner-day-tasks.js';
import { rememberTaskAnchor } from './task-anchor.js';
import { assignable, can } from './access.js';
import TaskChecklist from './TaskChecklist.jsx';
import TaskInlineBlock, { BlockClose, TaskBlockContext, blockProps, useBlockOpen } from './TaskInlineBlock.jsx';
import ChecklistBadge, { useChecklistCounts } from './ChecklistBadge.jsx';
import { RichLine } from './RichText.jsx';
import { plainClick } from './DealLink.jsx';
import { pathForTask } from './route.js';
import { useNewTabMenu } from './NewTabMenu.jsx';

function dayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}
const monday = date => {
  const d = dayStart(date);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
};
const plusDays = (date, n) => {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
};
const parseDate = value => (value ? new Date(value.replace(' ', 'T')) : null);

function dueBucket(task) {
  const due = parseDate(task.due_at);
  const now = new Date();
  if (!due) return 'future';
  if (!task.completed_at && due < now) return 'overdue';
  const dayOne = dayStart(now);
  const nextMonday = plusDays(monday(now), 7);
  // границы групп по возрастанию: первая, которую срок не превышает, и есть группа задачи
  const edges = [
    ['today', plusDays(dayOne, 1)],
    ['tomorrow', plusDays(dayOne, 2)],
    ['week', nextMonday],
    ['nextweek', plusDays(nextMonday, 7)],
    ['month', new Date(now.getFullYear(), now.getMonth() + 1, 1)],
  ];
  const hit = edges.find(([, edge]) => due < edge);
  return hit ? hit[0] : 'future';
}

// карточка линии задач: щелчок раскрывает блок задачи под карточкой (TaskInlineBlock); onInspect — только корзина
// onNewTab — правая кнопка по карточке: «Открыть в новой вкладке» (src/NewTabMenu.jsx); имя сделки — сама ссылка
function TaskCard({ task, onInspect, onDeal, onEntity, onNewTab }) {
  const contactName = task.deal_contact_name || task.contact_name;
  const sameAsContact = task.company_name === contactName;
  const company = task.company_name && !sameAsContact ? task.company_name : null;
  const block = useContext(TaskBlockContext);
  const [open, setOpen, toggleRef, close] = useBlockOpen();
  const expanded = !onInspect && !!open;
  const [counts, setCounts] = useChecklistCounts(task);
  const inspect = () => (onInspect ? onInspect(task) : setOpen(expanded ? null : true));
  return (
    <>
      <article
        className={'task-board-card' + (task.important ? ' is-important' : '') + (expanded ? ' task-row-open' : '')}
        ref={toggleRef}
        data-task-id={task.id}
        tabIndex={0}
        aria-expanded={onInspect ? undefined : expanded}
        onClick={inspect}
        onContextMenu={event => onNewTab?.(event, pathForTask(task))}
        onKeyDown={e => {
          if (e.key === 'Enter' && e.target === e.currentTarget) {
            e.preventDefault();
            inspect();
          }
        }}
      >
        <div className="task-card-first">
          <span className="task-person">
            {contactName || company || task.deal_name || t('Без контакта')}
            {contactName && company && <span className="task-company">, {company}</span>}
          </span>
          {task.stage_name && (
            <span
              className="task-stage"
              style={{ background: task.stage_color || 'var(--accent-soft)', color: inkOn(task.stage_color) }}
            >
              {task.stage_name}
            </span>
          )}
        </div>
        {(task.deal_name || task.company_name || task.contact_name) && (
          // настоящая ссылка: меню браузера «Открыть в новой вкладке», Cmd/Ctrl-щелчок и средняя кнопка; щелчок
          // с клавишей уходит браузеру, но карточку всё равно не раскрывает
          <a
            className="task-deal"
            href={pathForTask(task) || undefined}
            onClick={e => {
              e.stopPropagation();
              if (!plainClick(e)) return;
              e.preventDefault();
              if (task.deal_id) {
                rememberTaskAnchor(task.id);
                onDeal(task.deal_id);
              } else if (task.company_id) onEntity('company', task.company_id);
              else if (task.contact_id) onEntity('contact', task.contact_id);
            }}
          >
            {task.deal_name || task.company_name || task.contact_name}
          </a>
        )}
        <div
          className={
            'task-due ' + (dueBucket(task) === 'overdue' ? 'late' : dueBucket(task) === 'today' ? 'due-today' : '')
          }
        >
          {taskBoardSchedule(task)}{' '}
          <span>
            {t('для')} {task.owner_name || t('ответственного')}
          </span>
        </div>
        <div className="task-description">
          <span className="task-type">
            ◔{' '}
            <b>
              {t(task.task_type || 'Связаться')}
              {task.title ? ':' : ''}
            </b>
          </span>{' '}
          <RichLine text={task.title} /> <ChecklistBadge {...counts} />
        </div>
        {expanded ? (
          <BlockClose onClose={close} />
        ) : (
          <button
            className="task-done"
            title={task.completed_at ? t('Посмотреть результат') : t('Завершить задачу')}
            onClick={e => {
              e.stopPropagation();
              inspect();
            }}
          >
            <Check size="sm" />
          </button>
        )}
      </article>
      {expanded && block && (
        <TaskInlineBlock task={task} {...blockProps(block, task)} onClose={close} onCounts={setCounts} />
      )}
    </>
  );
}

const taskNoun = count => tn(count, 'задача', 'задачи', 'задач');

function Group({ title, items, accent, onDeal, onEntity, onInspect, onNewTab, initialLimit = 8 }) {
  const [limit, setLimit] = useState(initialLimit);
  useEffect(() => {
    setLimit(initialLimit);
  }, [items, initialLimit]);
  const hasMore = items.length > limit;
  return (
    <section className="task-group">
      <div className="task-group-head" style={{ borderBottomColor: accent }}>
        <h3>{title}</h3>
        <span>
          {items.length} {taskNoun(items.length)}
        </span>
      </div>
      <div className="task-group-cards">
        {items.slice(0, limit).map(task => (
          <TaskCard
            key={task.id}
            task={task}
            onDeal={onDeal}
            onEntity={onEntity}
            onInspect={onInspect}
            onNewTab={onNewTab}
          />
        ))}
      </div>
      {hasMore && (
        <button className="task-group-more btn btn-ghost" onClick={() => setLimit(current => current + initialLimit)}>
          {t('Показать ещё')}
        </button>
      )}
    </section>
  );
}

export function TaskResultDialog({
  task,
  onClose,
  onEdit,
  onDeal,
  onEntity,
  onComplete,
  onReopen,
  onDelete,
  onImportant,
  canDelete,
  onPatch,
  canPatch = false,
  // «Вернуть в работу»: перенос и переоткрытие чужой задачи — mayRescheduleTask; окно без решения показывает кнопку
  canReopen = true,
  canEditTasks = false,
  // «Выполнить» и «Изменить задачу» — PATCH /tasks/:id (tasks.edit); без права окно только показывает задачу
  canComplete = true,
  users = [],
  onCounts,
}) {
  const [result, setResult] = useState('');
  const [counts, setCountsState] = useState({ total: 0, done: 0 });
  const setCounts = next => {
    setCountsState(next);
    onCounts?.(task.id, next);
  };
  const open = counts.total - counts.done;
  // срок, исполнитель и тип открытой задачи меняются прямо в строке окна; показываем сохранённое
  const [shown, setShown] = useState(task);
  useEffect(() => setShown(task), [task]);
  const editable = canPatch && !!onPatch && !task.completed_at;
  const patch = async changes => {
    const before = shown;
    setShown(current => ({
      ...current,
      ...changes,
      ...(changes.owner_id
        ? { owner_name: users.find(u => u.id === changes.owner_id)?.name || current.owner_name }
        : {}),
    }));
    if (!(await onPatch(task, changes))) setShown(before);
  };
  const dayTasks = useCallback(day => ownerDayTasks(shown.owner_id, day), [shown.owner_id]);
  const [important, setImportant] = useState(!!task.important);
  const toggleImportant = async next => {
    setImportant(next);
    if (!(await onImportant?.(task, next))) setImportant(!next);
  };
  const [busy, setBusy] = useState(false);
  const submit = async event => {
    event.preventDefault();
    setBusy(true);
    try {
      const saved = await onComplete(task, result.trim());
      if (saved) onClose();
    } finally {
      setBusy(false);
    }
  };
  const reopen = async () => {
    setBusy(true);
    try {
      const saved = await onReopen(task);
      if (saved) onClose();
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      const saved = await onDelete(task);
      if (saved) onClose();
    } finally {
      setBusy(false);
    }
  };
  // окно закрывается кликом мимо него или Esc — отдельной кнопки «Закрыть» нет
  useEffect(() => {
    const key = event => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [onClose]);
  return (
    <div
      className="task-result-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="task-result-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={task.completed_at ? t('Результат задачи') : t('Завершить задачу')}
      >
        <div className="task-result-top">
          <button
            className="task-result-link btn btn-ghost"
            onClick={() => {
              onClose();
              if (task.deal_id) {
                rememberTaskAnchor(task.id);
                onDeal(task.deal_id);
              } else if (task.company_id) onEntity('company', task.company_id);
              else if (task.contact_id) onEntity('contact', task.contact_id);
            }}
            disabled={!task.deal_id && !task.company_id && !task.contact_id}
          >
            {task.deal_name || task.company_name || task.contact_name || t('Задача без связи')}
          </button>
          <span>{task.deal_contact_name || task.contact_name || task.company_name || ''}</span>
        </div>
        {editable ? (
          <div className={'task-result-summary is-editable is-' + taskState(shown)}>
            <DueTimePicker
              {...pickFromDue(shown)}
              placement="auto"
              taskType={shown.task_type}
              dayTasks={dayTasks}
              buttonClassName="task-result-pick task-result-when"
              buttonLabel={taskSchedule(shown)}
              duration={Number(shown.duration_minutes) || 30}
              onDurationChange={minutes => patch({ duration_minutes: minutes })}
              onChange={pick => pick.date && patch(dueFromPick(pick, Number(shown.duration_minutes) || 30))}
            />
            <span>{t('для')}</span>
            <PickMenu
              label={t('Исполнитель задачи')}
              placement="auto"
              buttonClassName="task-result-pick"
              value={shown.owner_id}
              options={assignable(users, shown.owner_id).map(user => ({ value: user.id, label: user.name }))}
              onChange={owner => Number(owner) !== shown.owner_id && patch({ owner_id: Number(owner) })}
            />
            <PickMenu
              label={t('Тип задачи')}
              placement="auto"
              buttonClassName="task-result-pick task-result-type"
              value={t(shown.task_type || 'Связаться')}
              options={[...new Set([...taskTypes, shown.task_type || t('Связаться')])].map(type => ({
                value: type,
                label: type,
              }))}
              onChange={type => type !== shown.task_type && patch({ task_type: type })}
            />
            {shown.title && <b>— {shown.title}</b>}
          </div>
        ) : (
          <p className={'task-result-summary is-' + taskState(shown)}>
            <time>{taskSchedule(shown)}</time> {t('для')} {shown.owner_name || t('ответственного')}{' '}
            <b>{taskLabel(shown)}</b>
          </p>
        )}
        <TaskChecklist task={task} editable={canEditTasks && !task.completed_at} onCounts={setCounts} />
        {task.completed_at ? (
          <div className="task-result-completed">
            <strong>{t('Результат')}</strong>
            <p>{task.completion_result || t('Результат не указан')}</p>
            {canReopen && (
              <button onClick={reopen} disabled={busy}>
                {t('Вернуть в работу')}
              </button>
            )}
          </div>
        ) : canComplete ? (
          <>
            {open > 0 && (
              <p className="task-checklist-warn">
                <Warning size="sm" />
                {t('Не отмечено {n} {word} из {total}. Задачу можно закрыть, пункты останутся как есть.', {
                  n: open,
                  word: tn(open, 'пункт', 'пункта', 'пунктов'),
                  total: counts.total,
                })}
              </p>
            )}
            <form onSubmit={submit}>
              <input
                className="field"
                autoFocus
                value={result}
                onChange={event => setResult(event.target.value)}
                maxLength={5000}
                placeholder={t('Добавить результат')}
                aria-label={t('Результат задачи')}
              />
              <button className="btn btn-primary" disabled={busy}>
                {busy ? t('Сохраняем…') : t('Выполнить')}
              </button>
            </form>
          </>
        ) : null}
        <div className="task-result-foot">
          <div className="task-result-foot-left">
            {onImportant && !task.completed_at && (
              <ImportantToggle value={important} onChange={toggleImportant} disabled={busy} />
            )}
            {canDelete && (
              <button className="task-result-delete btn btn-danger" onClick={remove} disabled={busy}>
                <Delete size="sm" /> {t('Удалить задачу')}
              </button>
            )}
          </div>
          {canComplete && (
            <button
              className="task-result-edit btn"
              onClick={() => {
                onClose();
                onEdit(task);
              }}
            >
              {t('Изменить задачу')}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

// today CRM: задачи приходят с сервера по вкладке, фильтру и поиску (server/task-query.js).
// Список — страницами по 100 с подгрузкой при прокрутке; линия — до 3 000 открытых; календарь — видимый период.
// revision меняется после любой правки задач — экран перечитывает то, что показывает.
export default function TasksView({
  revision = 0,
  onTotal,
  search,
  state,
  setState,
  filter,
  currentUserId,
  mode,
  onModeChange,
  onDeal,
  onEntity,
  onEdit,
  onComplete,
  onReopen,
  onDelete,
  onRestore,
  onBulk,
  users,
  canDelete,
  canEdit,
  canEditTasks,
  onImportant,
  onFilter,
  pipelines = [],
  showOwnerFilter = false,
  canPatchTask,
  onPatch,
  api: quickApi,
  onQuickChanged,
  onQuickDeal,
  onError,
  auth,
}) {
  const [selected, setSelected] = useState(null);
  const [liveCounts, setLiveCounts] = useState({}); // свежие «done/total» из окна задачи для календаря
  // список и линия: задача раскрывается блоком под строкой (TaskInlineBlock); окно — календарю и корзине. Права —
  // те же, что у окна задачи ниже: срок и «Вернуть в работу» — canPatchTask, удаление — canDelete
  const taskBlock = {
    auth,
    rights: task => ({
      canPatch: !!canPatchTask?.(task),
      canReopen: !!canPatchTask?.(task),
      canDelete: !!canDelete,
      // «Выполнить», «Важная задача» и «Изменить задачу» — PATCH /tasks/:id (tasks.edit)
      canComplete: can(auth, 'tasks.edit'),
    }),
    onChanged: onQuickChanged,
    onEdit: can(auth, 'tasks.edit') ? onEdit : undefined,
    onDelete,
  };
  const inspectDeleted = state === 'deleted' ? setSelected : undefined;
  const calendar = ['day', 'week', 'month'].includes(mode);
  const [calWindow, setCalWindow] = useState('');
  const base = useMemo(() => taskParams({ state, filter, search }).toString(), [state, filter, search]);
  const query = calendar && calWindow ? `${base}&window=${encodeURIComponent(calWindow)}` : base;
  const data = useTaskQuery(query, {
    pageSize: mode === 'list' ? 100 : 3000,
    revision,
    enabled: !calendar || !!calWindow,
  });
  const filtered = data.items;
  // список перечитан — в нём свежие числа с сервера, прежние из окна задачи больше не нужны (иначе календарь
  // показывает старый счётчик после правки пунктов в списке)
  useEffect(() => setLiveCounts({}), [data.items]);
  const reportTotal = useEffectEvent(total => onTotal?.(total));
  useEffect(() => {
    reportTotal(data.total);
  }, [data.total]);
  // пустой список: подсказать, на каких вкладках по тем же фильтрам задачи есть (счёт на сервере)
  const [emptyHints, setEmptyHints] = useState([]);
  const empty = !data.loading && !data.error && !filtered.length && state !== 'deleted';
  useEffect(() => {
    if (!empty) {
      setEmptyHints([]);
      return;
    }
    let alive = true;
    api('/tasks/counts?' + base)
      .then(counts => {
        if (alive)
          setEmptyHints(
            hintStates
              .filter(([s]) => s !== state)
              .map(([s, label]) => ({ state: s, label, count: counts[s] || 0 }))
              .filter(h => h.count > 0),
          );
      })
      .catch(quiet('подсказки пустого списка задач'));
    return () => {
      alive = false;
    };
  }, [empty, base, state, revision]);
  // линия и календарь получают до 3 000 задач: если их больше, говорим об этом прямо
  const partial =
    mode !== 'list' && data.total > filtered.length ? (
      <div className="partial-notice" role="status">
        {t('Показаны')} {filtered.length} {t('из')} {data.total} {taskNoun(data.total)}
        {t('. Сузьте фильтр или откройте список — он подгружает все.')}
      </div>
    ) : null;
  const sorted = useMemo(() => sortImportantFirst(filtered), [filtered]);
  const groups = useMemo(() => Object.groupBy(sorted, dueBucket), [sorted]);
  // правая кнопка по карточке линии и событию календаря — «Открыть в новой вкладке» (src/NewTabMenu.jsx)
  const [newTabMenu, newTabMenuElement] = useNewTabMenu();
  const props = { onDeal, onEntity, onInspect: inspectDeleted, onNewTab: newTabMenu };
  const isCalendar = ['day', 'week', 'month'].includes(mode);
  let content;
  if (isCalendar)
    content = (
      <TaskCalendar
        tasks={filtered}
        mode={mode}
        onModeChange={onModeChange}
        onInspect={setSelected}
        onNewTab={newTabMenu}
        onWindow={setCalWindow}
        counts={liveCounts}
      />
    );
  else if (mode === 'list')
    content = (
      <TaskList
        tasks={sorted}
        total={data.total}
        loading={data.loading}
        onMore={data.more}
        emptyHints={emptyHints}
        state={state}
        setState={setState}
        onFilter={onFilter}
        pipelines={pipelines}
        showOwnerFilter={showOwnerFilter}
        search={search}
        filter={filter}
        users={users}
        currentUserId={currentUserId}
        onInspect={inspectDeleted}
        onDeal={onDeal}
        onEntity={onEntity}
        onBulk={onBulk}
        canDelete={canDelete}
        canEdit={canEdit}
        api={quickApi}
        onQuickChanged={onQuickChanged}
        onQuickDeal={onQuickDeal}
        onError={onError}
      />
    );
  else
    content = (
      <div className="tasks-board">
        <div className="task-lane">
          <Group title={t('ПРОСРОЧЕННЫЕ ЗАДАЧИ')} items={groups.overdue || []} accent="var(--danger)" {...props} />
        </div>
        <div className="task-lane">
          <Group title={t('ЗАДАЧИ НА СЕГОДНЯ')} items={groups.today || []} accent="var(--success)" {...props} />
        </div>
        <div className="task-lane">
          <Group title={t('ЗАДАЧИ НА ЗАВТРА')} items={groups.tomorrow || []} accent="var(--line)" {...props} />
        </div>
        <div className="task-lane task-lane-upcoming">
          <Group
            title={t('ЗАДАЧИ НА ЭТУ НЕДЕЛЮ')}
            items={groups.week || []}
            initialLimit={3}
            accent="var(--line)"
            {...props}
          />
          <Group
            title={t('ЗАДАЧИ НА СЛЕДУЮЩУЮ НЕДЕЛЮ')}
            items={groups.nextweek || []}
            initialLimit={3}
            accent="var(--line)"
            {...props}
          />
          <Group
            title={t('ЗАДАЧИ НА МЕСЯЦ')}
            items={groups.month || []}
            initialLimit={3}
            accent="var(--line)"
            {...props}
          />
          <Group
            title={t('ЗАДАЧИ НА БУДУЩЕЕ')}
            items={groups.future || []}
            initialLimit={3}
            accent="var(--line)"
            {...props}
          />
        </div>
      </div>
    );
  return (
    <TaskBlockContext.Provider value={taskBlock}>
      {partial}
      {data.error && (
        <div className="partial-notice" role="alert">
          {t('Задачи не загрузились:')} {data.error}
        </div>
      )}
      {content}
      {newTabMenuElement}
      {selected && state === 'deleted' && (
        <div
          className="task-result-backdrop"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setSelected(null);
          }}
        >
          <div className="task-result-dialog today-restore-dialog" role="dialog" aria-label={t('Удалённая задача')}>
            <h2>{taskLabel(selected)}</h2>
            <dl className="today-restore-facts">
              <dt>{t('Удалил')}</dt>
              <dd>{selected.deleted_by_name || t('не записано')}</dd>
              <dt>{t('Когда удалена')}</dt>
              <dd>
                {selected.deleted_at
                  ? new Date(String(selected.deleted_at).replace(' ', 'T') + 'Z').toLocaleString(intlLocale(), {
                      day: '2-digit',
                      month: '2-digit',
                      year: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : '—'}
              </dd>
              <dt>{t('Ответственный')}</dt>
              <dd>{selected.owner_name || '—'}</dd>
            </dl>
            <div>
              <button
                className="btn btn-primary"
                onClick={async () => {
                  if (await onRestore?.(selected)) setSelected(null);
                }}
              >
                {t('Вернуть задачу')}
              </button>
              <button onClick={() => setSelected(null)}>{t('Закрыть')}</button>
            </div>
          </div>
        </div>
      )}
      {selected && state !== 'deleted' && (
        <TaskResultDialog
          task={selected}
          onClose={() => setSelected(null)}
          onEdit={onEdit}
          onDeal={onDeal}
          onEntity={onEntity}
          onComplete={onComplete}
          onReopen={onReopen}
          onDelete={onDelete}
          onImportant={onImportant}
          canDelete={canDelete}
          onPatch={onPatch}
          canPatch={!!canPatchTask?.(selected)}
          canReopen={!!canPatchTask?.(selected)}
          canEditTasks={canEditTasks}
          users={users}
          onCounts={(id, next) => setLiveCounts(current => ({ ...current, [id]: next }))}
        />
      )}
    </TaskBlockContext.Provider>
  );
}
