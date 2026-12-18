// today CRM, телефон: «Мои задачи» — первый экран. Сверху крупный поиск по всей базе,
// переключатель «Сегодня и раньше / Завтра / Все» со счётчиками, задачи группами: просроченные сверху.
// Касание задачи открывает сделку (или контакт, компанию), трубка справа звонит контакту. Касание текста задачи
// раскрывает её блоком под строкой: результат, перенос, чек-лист.
// Права блока — как у окна задачи: срок и «Вернуть в работу» — tasks.edit и mayRescheduleTask, удаление — canDelete.
import { quiet } from './quiet.js';
import { Fragment, useEffect, useState } from 'react';
import { t, tn } from './i18n.js';
import { apiPage } from './api.js';
import { taskTime } from './task-time.js';
import { Add, Task } from './icons.jsx';
import { CallButton, FindBar, MobileTop } from './MobileParts.jsx';
import { parseDue as parse, taskGroup } from './phone-tasks.js';
import TaskInlineBlock, { BlockClose, blockProps, useBlockOpen } from './TaskInlineBlock.jsx';
import ChecklistBadge from './ChecklistBadge.jsx';
import { RichLine } from './RichText.jsx';
import { can, mayRescheduleTask } from './access.js';

const dayStart = (offset = 0) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d;
};
const iso = d => d.toISOString();
const endOf = offset => new Date(dayStart(offset + 1).getTime() - 1);

// вкладки: срок задач в запросе (due=от~до, server/task-query.js)
export const PHONE_TASK_TABS = [
  ['now', t('Сегодня и раньше'), () => `~${iso(endOf(0))}`],
  ['tomorrow', t('Завтра'), () => `${iso(dayStart(1))}~${iso(endOf(1))}`],
  ['all', t('Все'), () => ''],
];

const GROUPS = [
  ['overdue', t('Просрочено')],
  ['today', t('Сегодня')],
  ['tomorrow', t('Завтра')],
  ['later', t('Позже')],
  ['none', t('Без срока')],
];

// когда: время для сегодня и завтра, дата — для остальных
function dueLabel(task, group) {
  const due = parse(task.due_at);
  if (!due) return t('Без срока');
  if (group === 'today' || group === 'tomorrow') return taskTime(task);
  const yesterday = dayStart(-1);
  if (group === 'overdue' && due >= yesterday && due < dayStart(0)) return t('вчера {0}', { 0: taskTime(task) });
  return due.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit' }) + ' ' + taskTime(task);
}

export default function MobileTasks({
  api,
  auth,
  revision,
  onMenu,
  onSearch,
  onNewTask,
  onOpenDeal,
  onOpenEntity,
  onChanged,
  onEdit,
  canDelete = false,
}) {
  const [tab, setTab] = useState('now'),
    [list, setList] = useState({ items: [], total: 0, ready: false }),
    [counts, setCounts] = useState({ overdue: 0, today: 0, tomorrow: 0 }),
    [error, setError] = useState('');
  const mine = `/tasks?state=open&owners=${auth.id}`;
  useEffect(() => {
    let live = true;
    const due = PHONE_TASK_TABS.find(([key]) => key === tab)[2]();
    setList(prev => ({ ...prev, ready: false }));
    apiPage(`${mine}${due ? `&due=${encodeURIComponent(due)}` : ''}&limit=300`)
      .then(page => live && setList({ items: page.items, total: page.total, ready: true }))
      .catch(e => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [tab, mine, revision]);
  useEffect(() => {
    let live = true;
    const tomorrow = PHONE_TASK_TABS[1][2]();
    Promise.all([
      api(`/tasks/counts?owners=${auth.id}`),
      apiPage(`${mine}&due=${encodeURIComponent(tomorrow)}&limit=1`),
    ])
      .then(([c, next]) => live && setCounts({ overdue: c.overdue, today: c.today, tomorrow: next.total }))
      .catch(quiet('счётчики задач на телефоне'));
    return () => {
      live = false;
    };
  }, [api, auth.id, mine, revision]);
  const [openId, setOpenId, toggleRef, close] = useBlockOpen();
  const [liveCounts, setLiveCounts] = useState({});
  // пустой словарь не меняем: новый {} на каждой загрузке перерисовывал бы весь список ещё раз
  useEffect(() => setLiveCounts(c => (Object.keys(c).length ? {} : c)), [list.items]);
  const taskBlock = {
    auth,
    rights: task => ({
      canPatch: can(auth, 'tasks.edit') && mayRescheduleTask(auth, task),
      canReopen: can(auth, 'tasks.edit') && mayRescheduleTask(auth, task),
      canDelete,
      // «Выполнить», «Важная задача» и «Изменить задачу» — PATCH /tasks/:id (tasks.edit)
      canComplete: can(auth, 'tasks.edit'),
    }),
    onChanged,
    onEdit: can(auth, 'tasks.edit') ? onEdit : undefined,
  };
  const now = new Date();
  const grouped = GROUPS.map(([key, label]) => [key, label, list.items.filter(task => taskGroup(task, now) === key)]);
  const open = task => {
    if (task.deal_id) onOpenDeal(task.deal_id);
    else if (task.contact_id) onOpenEntity('contact', task.contact_id);
    else if (task.company_id) onOpenEntity('company', task.company_id);
  };
  return (
    <div className="m-screen m-tasks">
      <MobileTop title={t('Мои задачи')} onMenu={onMenu}>
        <button type="button" className="m-icon m-icon-line" aria-label={t('Новая задача')} onClick={onNewTask}>
          <Add size="md" />
        </button>
      </MobileTop>
      <FindBar onOpen={onSearch} />
      <div className="m-chips" role="tablist">
        {PHONE_TASK_TABS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={'m-chip' + (tab === key ? ' on' : '')}
            onClick={() => setTab(key)}
          >
            {label}
            {key === 'now' && counts.overdue > 0 && <b className="m-count is-overdue">{counts.overdue}</b>}
            {key === 'now' && counts.today > 0 && <b className="m-count is-today">{counts.today}</b>}
            {key === 'tomorrow' && counts.tomorrow > 0 && <b className="m-count is-plain">{counts.tomorrow}</b>}
          </button>
        ))}
      </div>
      <div className="m-scroll">
        {error && <p className="m-empty">{error}</p>}
        {list.ready && !list.items.length && (
          <p className="m-empty">
            {tab === 'now'
              ? t('На сегодня задач нет.')
              : tab === 'tomorrow'
                ? t('На завтра задач нет.')
                : t('Открытых задач нет.')}
          </p>
        )}
        {grouped.map(
          ([key, label, items]) =>
            items.length > 0 && (
              <section key={key} className="m-group">
                <h2 className={'m-group-title' + (key === 'overdue' ? ' is-overdue' : '')}>
                  {label} · {items.length}
                </h2>
                {items.map(task => {
                  const expanded = openId === task.id;
                  const counts = liveCounts[task.id] || {
                    total: Number(task.checklist_total) || 0,
                    done: Number(task.checklist_done) || 0,
                  };
                  return (
                    <Fragment key={task.id}>
                      <div
                        role="button"
                        tabIndex={0}
                        className={
                          'm-task' + (key === 'overdue' ? ' is-overdue' : '') + (expanded ? ' task-row-open' : '')
                        }
                        onClick={() => open(task)}
                        onKeyDown={event => event.target === event.currentTarget && event.key === 'Enter' && open(task)}
                      >
                        <div className="m-task-body">
                          <button
                            type="button"
                            className="m-task-what"
                            aria-expanded={expanded}
                            onClick={event => {
                              event.stopPropagation();
                              toggleRef.current = event.currentTarget; // сюда вернётся фокус, когда блок свернут
                              setOpenId(expanded ? null : task.id);
                            }}
                          >
                            <span className="m-task-kind">
                              <Task size="sm" />
                              {t(task.task_type || 'Связаться')} · <b>{dueLabel(task, key)}</b>
                              <ChecklistBadge {...counts} />
                            </span>
                            {task.title && <RichLine className="m-task-text" text={task.title} />}
                          </button>
                          <div className="m-task-deal">
                            {task.deal_name || task.contact_name || task.company_name || t('Без сделки')}
                          </div>
                          {(task.deal_contact_name || task.contact_name) && task.deal_name && (
                            <div className="m-task-who">
                              {[task.contact_name || task.deal_contact_name, task.company_name]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          )}
                        </div>
                        {expanded ? (
                          <BlockClose onClose={close} />
                        ) : (
                          <CallButton phone={task.contact_phone} label={task.contact_name || task.deal_contact_name} />
                        )}
                      </div>
                      {expanded && (
                        <div className="m-task-inline">
                          <TaskInlineBlock
                            task={task}
                            {...blockProps(taskBlock, task)}
                            onClose={close}
                            onCounts={next => setLiveCounts(current => ({ ...current, [task.id]: next }))}
                          />
                        </div>
                      )}
                    </Fragment>
                  );
                })}
              </section>
            ),
        )}
        {list.ready && list.total > list.items.length && (
          <p className="m-empty">
            {t('и ещё {0}', { 0: list.total - list.items.length })}{' '}
            {tn(list.total - list.items.length, 'задача', 'задачи', 'задач')}
          </p>
        )}
      </div>
    </div>
  );
}
