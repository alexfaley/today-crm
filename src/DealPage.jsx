import { eventText } from './event-text.js';
import { money } from './money.js';
import { t as tr, intlLocale } from './i18n.js';
import { taskSchedule } from './task-time.js';
import { inkOn } from './color-palette.js';
import HistoryFilter from './HistoryFilter.jsx';
import DealOpenTasks from './DealOpenTasks.jsx';
import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { plural } from './reminder-schedule.js';
import { pickerSections } from './pipeline-tree.js';
import { fieldChoices } from './CustomValueInput.jsx';
import {
  groupImportance,
  monthKey,
  monthLabel,
  openTasksOrder,
  parseStamp,
  stageChange,
  taskState,
} from './deal-feed.js';
import UrgentTask from './UrgentTask.jsx';
import DealTasksTab from './DealTasksTab.jsx';
import {
  Layers,
  Back,
  Check,
  Done,
  ChevronDown,
  Task,
  Grip,
  More,
  Pin,
  Add,
  Undo,
  Search,
  Important,
  Close,
} from './icons.jsx';
import { RichText } from './RichText.jsx';
import AttachmentThumbs from './AttachmentThumbs.jsx';
import CustomFields from './CustomFields.jsx';
import Attachments from './Attachments.jsx';
import TaskInlineBlock, { BlockClose, TaskBlockContext, blockProps, useBlockOpen } from './TaskInlineBlock.jsx';
import ChecklistBadge, { useChecklistCounts } from './ChecklistBadge.jsx';
import DealContacts from './DealContacts.jsx';
import CallEntry from './CommsCall.jsx';
import MailEntry from './CommsMail.jsx';
import ConversationWindow from './CommsThread.jsx';
import { CommsRail } from './CommsParts.jsx';
import { groupConversations, hasCommsIcon, isServiceCall, unseenByContact } from './comms-view.js';
import DealCompany from './DealCompany.jsx';
import DealNote from './DealNote.jsx';
import DealComposer from './DealComposer.jsx';
import InlineField from './InlineField.jsx';
import DetailResizer, { useDetailSplit } from './DetailResizer.jsx';
import ActivityMore from './ActivityMore.jsx';
import { useActivityFeed, useCommsFeed } from './activity-feed.js';
import { authorLabel } from './journal-author.js';
import { usePagedList } from './paged-list.js';
import ListMore from './ListMore.jsx';
import './deal-page.css';
import './deal-timeline.css';
import './deal-feed.css';
import { journalDay, journalTime } from './journal-date.js';
import { LossReasonList } from './LossReasonPicker.jsx';
import { stageDuration } from './deal-stage-time.js';
import DealTags from './DealTags.jsx';
import FieldAdd, { FieldLinks } from './FieldAdd.jsx';
import { PhoneContactBar, PhoneDealTasks } from './PhoneDealParts.jsx';
import {
  assignable,
  can,
  canCompose,
  canOpenChat,
  composerKinds,
  dealCardRights,
  mailboxes,
  mayRescheduleTask,
} from './access.js';

// today CRM: в «Основном» всегда видны эти поля сделки (кроме Ответственного, Контакта и Компании), остальные пустые — под «ещё»
function dt(stamp) {
  if (!stamp) return '';
  const opts = { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' };
  return parseStamp(stamp).toLocaleString(intlLocale(), opts);
}

// Выполненная задача в ленте — одной строкой, как запись журнала (большая карточка занимала
// слишком много места): галочка, время выполнения, исполнитель, зачёркнутые тип и текст, результат, если указан.
// Срок задачи — в подсказке; щелчок по тексту — блок задачи под строкой (результат, пункты без правки, «Вернуть
// в работу»); «вернуть в работу» — ещё и значок справа.
function DoneTask({ task, onReopen, canReopen }) {
  const [busy, setBusy] = useState(false);
  const block = useContext(TaskBlockContext);
  const [open, setOpen, toggleRef, close] = useBlockOpen();
  const expanded = !!block && !!open;
  const [counts, setCounts] = useChecklistCounts(task);
  const inspect = () => setOpen(expanded ? null : true);
  const result = (task.completion_result || '').trim();
  return (
    <div
      className={'timeline-item timeline-system done-task' + (expanded ? ' task-row-open' : '')}
      title={expanded ? undefined : tr('Срок был: {0}', { 0: taskSchedule(task) })}
    >
      <span className="done-task-icon" aria-hidden="true">
        <Done size="sm" />
      </span>
      <p className="journal-line done-task-line">
        <time>{journalTime(task.completed_at)}</time> <b>{task.owner_name || tr('Без ответственного')}</b>{' '}
        {/* строкой текста, а не <button>: Safari не разрывает кнопку по строкам, многострочная задача становилась блоком
            с опорной линией по последней строке и наезжала на запись выше */}
        <span
          ref={toggleRef}
          role="button"
          tabIndex={0}
          className="done-task-title"
          aria-expanded={expanded}
          onClick={inspect}
          onKeyDown={event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            inspect();
          }}
          title={tr('Открыть задачу')}
        >
          <s>
            {tr(task.task_type || 'Связаться')}
            {task.title && (
              <>
                {' — '}
                {/* запись журнала — одна строка: строки текста задачи через пробел, а не слитно («фундаментИз») */}
                <RichText className="done-task-text" text={task.title.replace(/\s*\n+\s*/g, ' ')} />
              </>
            )}
          </s>
        </span>
        {result && <span className="done-task-result"> · {result}</span>}
      </p>
      <ChecklistBadge {...counts} />
      {expanded && <BlockClose onClose={close} />}
      {(task.attachments || []).length > 0 && (
        <div className="done-task-files">
          <AttachmentThumbs files={task.attachments} />
        </div>
      )}
      {/* руководитель или исполнитель возвращает выполненную задачу в работу (например, сделана некачественно) */}
      {canReopen && onReopen && !expanded && (
        <button
          type="button"
          className="done-task-reopen btn btn-icon btn-sm has-tip"
          data-tip={tr('Вернуть в работу')}
          aria-label={tr('Вернуть в работу')}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onReopen(task);
            } finally {
              setBusy(false);
            }
          }}
        >
          <Undo size="sm" />
        </button>
      )}
      {expanded && <TaskInlineBlock task={task} {...blockProps(block, task)} onClose={close} onCounts={setCounts} />}
    </div>
  );
}

// Записи о постановке и выполнении задачи и о новом примечании в ленту не идут: сами задачи и примечания и так видны
// (лишние строки отвлекают). «Задача выполнена: …» — старый вид той же записи.
const HIDDEN_EVENTS = /^(Задача создана|Задача выполнена|Добавлена заметка)/;
// день записи: у первой записи дня в левой колонке — «Сегодня», «Вчера», дальше дата
const dayKey = stamp => parseStamp(stamp).toDateString();

const communicationNames = {
  call: ['Входящий звонок', 'Исходящий звонок'],
  email: ['Входящее письмо', 'Исходящее письмо'],
  message: ['Входящее сообщение', 'Исходящее сообщение'],
};
// звёздочка «важное» у звонка, письма, сообщения: сразу на экране, при ошибке сервера — обратно
function CommunicationStar({ item, onImportant }) {
  const [important, setImportant] = useState(!!item.important),
    [busy, setBusy] = useState(false);
  useEffect(() => setImportant(!!item.important), [item.important]);
  if (!onImportant) return null;
  const toggle = async () => {
    if (busy) return;
    const next = !important;
    setImportant(next);
    setBusy(true);
    try {
      if (!(await onImportant(item, next))) setImportant(!next);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      className={'communication-star btn btn-icon btn-sm' + (important ? ' on' : '')}
      aria-pressed={important}
      title={important ? tr('Снять отметку «важное»') : tr('Отметить важным')}
      onClick={toggle}
      disabled={busy}
    >
      <Important size="sm" fill={important ? 'currentColor' : 'none'} />
    </button>
  );
}
function CommunicationEntry({ item, onImportant }) {
  return (
    <div className={'timeline-item deal-communication' + (item.important ? ' is-important' : '')}>
      <div className="journal-line">
        <time>{journalTime(item.created_at)}</time> <b>{item.author || tr('Система')}</b>{' '}
        <strong>
          {tr(communicationNames[item.kind]?.[item.direction === 'incoming' ? 0 : 1] || 'Сообщение')}
          {item.subject ? ` · ${item.subject}` : ''}:
        </strong>{' '}
        <RichText text={item.body} />
        <AttachmentThumbs files={item.attachments || []} />
      </div>
      <CommunicationStar item={item} onImportant={onImportant} />
    </div>
  );
}

function DealFieldOrder({ items, onSave, onToggleShown, onAdd, onClose }) {
  const [list, setList] = useState(items),
    [dragKey, setDragKey] = useState(null),
    [saving, setSaving] = useState(false),
    [adding, setAdding] = useState(false);
  const startKeys = useRef(items.map(i => i.key).join('|'));
  useEffect(() => {
    setList(prev => {
      const keys = new Set(prev.map(i => i.key));
      const byKey = new Map(items.map(i => [i.key, i]));
      return [...prev.filter(i => byKey.has(i.key)).map(i => byKey.get(i.key)), ...items.filter(i => !keys.has(i.key))];
    });
  }, [items]);
  const moveTo = (key, targetKey, after) =>
    setList(prev => {
      if (key === targetKey) return prev;
      const from = prev.findIndex(i => i.key === key);
      if (from < 0) return prev;
      const next = [...prev];
      const [item] = next.splice(from, 1);
      let to = next.findIndex(i => i.key === targetKey);
      if (to < 0) return prev;
      if (after) to++;
      next.splice(to, 0, item);
      return next;
    });
  const commit = async () => {
    const keys = list.map(i => i.key);
    if (keys.join('|') === startKeys.current) return;
    setSaving(true);
    try {
      if ((await onSave(keys)) !== false) startKeys.current = keys.join('|');
    } finally {
      setSaving(false);
    }
  };
  const nudge = (key, delta) =>
    setList(prev => {
      const i = prev.findIndex(x => x.key === key),
        j = i + delta;
      if (i < 0 || j < 0 || j >= prev.length) return prev;
      const next = [...prev];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  // порядок сохраняется, когда перетаскивание закончилось или поле сдвинули кнопкой
  const commitOrder = useEffectEvent(() => commit());
  useEffect(() => {
    if (!dragKey) commitOrder();
  }, [list, dragKey]);
  return (
    <div className="deal-field-order">
      <div className="deal-field-order-head">
        <b>{tr('Порядок полей')}</b>
        <span>{saving ? tr('Сохраняем…') : tr('Перетащите поле за ⋮')}</span>
        <button type="button" onClick={onClose}>
          {tr('Готово')}
        </button>
      </div>
      {list.map(item => (
        <div
          key={item.key}
          className={'dfo-row' + (dragKey === item.key ? ' dragging' : '')}
          draggable
          onDragStart={e => {
            setDragKey(item.key);
            e.dataTransfer.effectAllowed = 'move';
            try {
              e.dataTransfer.setData('text/plain', item.key);
            } catch {
              // браузер не дал записать данные перетаскивания — порядок всё равно держит dragKey
            }
          }}
          onDragOver={e => {
            if (!dragKey) return;
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            moveTo(dragKey, item.key, e.clientY > r.top + r.height / 2);
          }}
          onDrop={e => {
            e.preventDefault();
            setDragKey(null);
          }}
          onDragEnd={() => setDragKey(null)}
        >
          <button
            type="button"
            className="dfo-grip"
            aria-label={tr('Переместить «{0}»: стрелки вверх и вниз', { 0: item.label })}
            title={tr('Перетащите, чтобы поменять порядок')}
            onKeyDown={e => {
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                nudge(item.key, -1);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                nudge(item.key, 1);
              }
            }}
          >
            <Grip size="md" />
          </button>
          <div className="dfo-box">
            <span>{item.label}</span>
            <em>{item.preview || '…'}</em>
          </div>
          {onToggleShown && (
            <button
              type="button"
              className={'dfo-shown btn btn-icon has-tip tip-end' + (item.on ? ' on' : '')}
              aria-pressed={item.on}
              aria-label={tr('«{0}»: показывать в сделке всегда', { 0: item.label })}
              disabled={item.locked}
              data-tip={
                item.locked
                  ? tr('Всегда на виду: место можно менять, убрать под «ещё» нельзя')
                  : item.on
                    ? tr('Видно в сделке всегда. Снять — уйдёт под «ещё»')
                    : tr('Под «ещё». Отметить — будет видно всегда')
              }
              onClick={() => onToggleShown(item.key)}
            >
              <Check size="sm" />
            </button>
          )}
        </div>
      ))}
      {onAdd &&
        (adding ? (
          <FieldAdd open label={tr('поле сделки')} onAdd={onAdd} onClose={() => setAdding(false)} />
        ) : (
          <button type="button" className="dfo-add" onClick={() => setAdding(true)}>
            <Add size="md" /> {tr('Добавить поле')}
          </button>
        ))}
    </div>
  );
}

// телефон (вариант «Г»): вкладки «Сделка / Задачи / История / Файлы», «Другие сделки» — в меню ⋯
const PHONE_TABS = ['Сделка', 'Задачи', 'История', 'Файлы'];
const PHONE_TAB_KEYS = {
  Сделка: 'deal',
  Задачи: 'tasks',
  История: 'history',
  Файлы: 'files',
  'Другие сделки': 'related',
};

// задача раскрывается блоком под строкой (TaskInlineBlock): права — как у окна задачи (TaskResultDialog) в main
// срок и «Вернуть в работу» — tasks.edit и mayRescheduleTask, удаление — canDeleteTask;
// «Выполнить», «Важная задача» и «Изменить задачу» — editTask
export default function DealPage(props) {
  const { currentUser, canDeleteTask, onTaskChanged, onTaskEdit, onTaskDelete } = props;
  const taskBlock = {
    auth: currentUser,
    rights: task => ({
      canPatch: can(currentUser, 'tasks.edit') && mayRescheduleTask(currentUser, task),
      canReopen: can(currentUser, 'tasks.edit') && mayRescheduleTask(currentUser, task),
      canDelete: !!canDeleteTask,
      canComplete: dealCardRights(currentUser).editTask,
    }),
    onChanged: onTaskChanged,
    onEdit: dealCardRights(currentUser).editTask ? onTaskEdit : undefined,
    onDelete: onTaskDelete,
  };
  return (
    <TaskBlockContext.Provider value={taskBlock}>
      <DealPageBody {...props} />
    </TaskBlockContext.Provider>
  );
}

function DealPageBody({
  phone = false,
  api,
  canEditFields = false,
  canEditReasons = false,
  onAddDealField,
  fieldOrder = [],
  onSaveFieldOrder,
  fieldsShown = null,
  onSaveFieldsShown,
  deal,
  stages,
  pipelines,
  pipelineGroups = [],
  pipelineFavorites = [],
  users,
  note,
  setNote,
  onBack,
  onUpdate,
  onMovePipeline,
  onSaveField,
  onUploaded,
  onAddNote,
  onPinNote,
  onAddCommunication,
  onTask,
  onTaskComplete,
  onTaskReopen,
  onTaskImportant,
  contactFields = [],
  currentUser,
  onCommunicationImportant,
  onCommsChanged,
  onCreateTask,
  onSaveContact,
  onSaveContactField,
  onAddContactField,
  canAddContactField,
  onError,
  onOpenContact,
  onOpenCompany,
  onOpenDeal,
  onAddContact,
  onCreateContact,
  onRemoveContact,
  onDuplicate,
  canDuplicate,
  onDelete,
}) {
  const [tab, setTab] = useState('Сделка'),
    [titleEdit, setTitleEdit] = useState(false),
    [title, setTitle] = useState(deal.name),
    [menu, setMenu] = useState(false),
    [stageOpen, setStageOpen] = useState(false),
    [pipelineOpen, setPipelineOpen] = useState(false),
    [movingPipeline, setMovingPipeline] = useState(false),
    [reasonOpen, setReasonOpen] = useState(false),
    [pendingStage, setPendingStage] = useState(null),
    [confirmDelete, setConfirmDelete] = useState(false),
    [deleteReason, setDeleteReason] = useState(''),
    [deleting, setDeleting] = useState(false),
    [duplicating, setDuplicating] = useState(false),
    [timelineQuery, setTimelineQuery] = useState(''),
    [timelineType, setTimelineType] = useState('all');
  const split = useDetailSplit();
  // что можно в карточке: каждый элемент показан по праву маршрута, который он вызывает (гостю — ничего из правки)
  const rights = dealCardRights(currentUser);
  const kinds = composerKinds(currentUser);
  // выполнить и отметить важной — PATCH /tasks/:id (tasks.edit): без права кнопок нет
  const completeTask = rights.editTask ? onTaskComplete : undefined;
  const markImportant = rights.editTask ? onTaskImportant : undefined;
  // другие сделки контакта и компании — страницами, когда открыта их вкладка
  const related = usePagedList(`/deals/${deal.id}/related`, { enabled: tab === 'Другие сделки' });
  useEffect(() => {
    setTitle(deal.name);
    setTitleEdit(false);
    setMenu(false);
    setStageOpen(false);
    setPipelineOpen(false);
    setReasonOpen(false);
    setPendingStage(null);
  }, [deal.id, deal.name, deal.stage_id, deal.loss_reason]);
  useEffect(() => setTab('Сделка'), [deal.id]);
  // изменения приходят страницами: карточка несёт последние, более ранние — по кнопке на месте, где они кончаются
  const activity = useActivityFeed(`/deals/${deal.id}/activity`, deal.activity, deal.activity_total);
  const oldestActivity = activity.left ? activity.items[activity.items.length - 1] : null;
  // звонки и переписка — тоже страницами: карточка несёт последние 30, раньше — по кнопке на месте самой ранней
  const comms = useCommsFeed(deal.id, deal.communications, deal.communications_before);
  const oldestComm = comms.left ? comms.items[comms.items.length - 1] : null;
  const timeline = useMemo(
    () =>
      [
        ...deal.notes.map(n => ({ ...n, type: 'note', sort_at: n.created_at })),
        ...comms.items.map(c => ({ ...c, type: 'communication', sort_at: c.created_at })),
        ...(oldestComm ? [{ id: -2, type: 'comms-more', sort_at: oldestComm.created_at }] : []),
        ...activity.items
          .filter(a => !HIDDEN_EVENTS.test(a.event))
          .map(a => ({ ...a, type: 'activity', sort_at: a.created_at })),
        ...(oldestActivity ? [{ id: -1, type: 'more', sort_at: oldestActivity.created_at }] : []),
        ...deal.tasks
          .filter(task => task.completed_at)
          .map(task => ({ ...task, type: 'task', sort_at: task.completed_at })),
        ...deal.tasks
          .filter(task => !task.completed_at && ['overdue', 'today'].includes(taskState(task)))
          .map(task => ({ ...task, type: 'urgent', sort_at: task.created_at })),
      ].sort((a, b) => parseStamp(a.sort_at).getTime() - parseStamp(b.sort_at).getTime() || a.id - b.id),
    [deal, activity.items, oldestActivity, comms.items, oldestComm],
  );
  const SEARCHABLE = ['body', 'event', 'subject', 'title', 'task_type', 'owner_name', 'author', 'completion_result'];
  function matchesTimeline(item) {
    if (item.type === 'more') return timelineType === 'all' || timelineType === 'activity';
    if (item.type === 'comms-more') return timelineType === 'all' || timelineType === 'communication';
    const kindOfItem = item.type === 'urgent' ? 'task' : item.type;
    if (timelineType !== 'all' && kindOfItem !== timelineType) return false;
    const needle = timelineQuery.trim().toLocaleLowerCase('ru-RU');
    if (!needle) return true;
    return SEARCHABLE.some(field => {
      const text = String(item[field] || '').toLocaleLowerCase('ru-RU');
      return text.includes(needle);
    });
  }
  const visibleTimeline = timeline.filter(item => matchesTimeline(item) && !(item.type === 'note' && item.pinned));
  // правки важности подряд — одной строкой; раскрытые группы помним до смены сделки
  // сообщения одного разговора подряд — одно окно переписки (src/comms-view.js)
  const shownTimeline = groupConversations(groupImportance(visibleTimeline));
  const commsRail = shownTimeline.some(hasCommsIcon);
  // новые входящие по «контакт|канал» — счётчик на значке канала у контакта
  const commsUnseen = useMemo(() => unseenByContact(comms.items), [comms.items]);
  const [openGroups, setOpenGroups] = useState([]);
  // метка этапа: цвет этапа по названию — сначала в воронке сделки, потом в любой
  const stageColor = name =>
    (stages || []).find(s => s.name === name && s.pipeline_id === deal.pipeline_id)?.color ||
    (stages || []).find(s => s.name === name)?.color ||
    '';
  const systemLine = (item, index, list) => {
    const change = stageChange(item.event);
    if (!change) return eventText(item.event);
    let prev = null;
    for (let i = index - 1; i >= 0 && !prev; i--) prev = stageChange(list[i].event);
    return (
      <>
        {tr('Новый этап:')}{' '}
        <span className="stage-chip">
          <span className="stage-chip-pipe">{change.pipeline || deal.pipeline_name}</span>
          <span
            className="stage-chip-stage"
            style={{ '--stage': stageColor(change.name) || 'var(--bg-soft)', color: inkOn(stageColor(change.name)) }}
          >
            {change.name}
          </span>
        </span>
        {prev && prev.name !== change.name ? tr(' из {0}', { 0: prev.name }) : ''}
        {change.note ? ` · ${eventText(change.note)}` : ''}
      </>
    );
  };
  // новая запись (задача, примечание, звонок) не прячется под панелью снизу: лента плавно едет вниз;
  // если лента внизу, она остаётся внизу и когда панель постановки меняет высоту
  const timelineRef = useRef(null),
    seenItems = useRef(null),
    atBottom = useRef(true),
    jumpToNew = useRef(false), // запись отправлена из формы — показать её, даже если ленту листали
    autoScrolling = useRef(0); // когда лента сама поехала вниз; колесо, касание или клавиша это останавливают
  // Форма внизу по умолчанию свёрнута в строку «Примечание: введите текст» и раскрывается по
  // щелчку в строку, выбором вида записи или «Поставить задачу». Пустая форма сворачивается сама: после отправки,
  // щелчком мимо, Esc и когда ленту листают вверх (больше 24 px подряд). Начатый текст форму держит открытой.
  const [composerFolded, setComposerFolded] = useState(true),
    [composerActive, setComposerActive] = useState(false),
    [taskSignal, setTaskSignal] = useState(0);
  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    setComposerFolded(true);
    // Прокрутку рукой (колесо, палец, клавиши, полоса прокрутки) отличаем от сдвигов, которые делает сама страница:
    // сжалась форма, свернулись или раскрылись задачи, лента прижата к низу. Раньше такие сдвиги считались прокруткой
    // вверх: лента то сворачивала форму, то держала себя у низа против движения человека, и задачи у формы дёргались
    // Человек повёл ленту вверх — сразу отпускаем её от низа, раскрытие задач идёт ниже видимого.
    let lastTop = el.scrollTop,
      upBy = 0,
      userAt = 0,
      userDir = 0,
      touchY = 0;
    // прокрутка рукой — любой сдвиг в пределах 300 мс после колеса, пальца, клавиш или полосы прокрутки и сдвиг в ту
    // сторону, куда повели колесом, пальцем или клавишей, в пределах 1,5 с: на медленной машине событие прокрутки
    // отстаёт от колеса больше чем на 300 мс (WebKit в CI)
    const byHand = delta => {
      const age = Date.now() - userAt;
      return age < 300 || (age < 1500 && userDir !== 0 && Math.sign(delta) === userDir);
    };
    const onScroll = () => {
      const top = el.scrollTop,
        delta = top - lastTop;
      lastTop = top;
      // лента поехала вверх и встала ровно на низ: это браузер прижал её к новому низу, потому что лента выросла
      // (свернулась форма) или низ сжался (свернулись задачи). Человек, листая вверх, на низу не останавливается.
      // Такой сдвиг ничего не меняет: отпущенная лента не прижимается к низу снова (через миг раскрытые задачи
      // утащили бы её вниз), прижатая не отпускается. Раньше это решали 300 мс после колеса: на медленной машине
      // и с колесом по щелчкам сдвиг приходил позже и лента прыгала вниз (Safari и WebKit в CI).
      // Цена: если ленту ведут вверх колесом, а браузер в этот миг прижал её к низу (лента короче на сжатие),
      // этот сдвиг форму не сворачивает и в upBy не идёт; отпущенная лента, которую прижим довёл до низа, остаётся
      // отпущенной, пока её не поведут вниз рукой или она сама не доедет до низа (ниже)
      if (delta < 0 && el.scrollHeight - top - el.clientHeight <= 1) return;
      if (delta < 0 && byHand(delta)) {
        atBottom.current = false;
        upBy -= delta;
        if (upBy > 24) setComposerFolded(true);
        return;
      }
      // к низу ленту прижимает только движение вниз рукой или езда самой ленты к новой записи. Сдвиг вниз, который
      // сделала страница (наш же прижим к низу, якорь прокрутки браузера), ничего не меняет: событие о прижиме
      // приходит позже, когда форма успела вырасти, и раньше читалось как «лента далеко от низа» — лента
      // отпускалась и оставалась над низом (open-tasks.spec.js:62); отпущенную в 40 px от низа якорь прижимал снова.
      // Отпускает ленту только сдвиг страницы вверх далеко от низа: переход к карточке, прокрутка в начало.
      // Лента без руки доехала вниз до самого низа (инерция пальца или трекпада дольше 1,5 с, переход к карточке
      // у низа) — прижимаем: новая запись снова поведёт её к себе. Ровно низ, без запаса 48 px: якорь прокрутки
      // браузера возвращает отпущенную ленту на её место выше низа, и запас прижимал её снова
      const gap = el.scrollHeight - top - el.clientHeight,
        near = gap < 48;
      if (delta > 0) upBy = 0;
      if (delta > 0 && (byHand(delta) || Date.now() - autoScrolling.current < 2000)) atBottom.current = near;
      else if (delta > 0 && gap <= 1) atBottom.current = true;
      else if (delta < 0 && !near) atBottom.current = false;
    };
    // dir: -1 повели вверх, 1 вниз, 0 сторона неизвестна (нажатие и протяжка полосы прокрутки)
    const touched = (dir = 0) => {
      userAt = Date.now();
      userDir = dir;
    };
    const KEY_DIR = { ArrowUp: -1, PageUp: -1, Home: -1, ArrowDown: 1, PageDown: 1, End: 1, ' ': 1 };
    const editable = node => node.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName);
    // пробел листает ленту, только если фокус не на кнопке, ссылке или флажке: там он нажимает их
    const pressable = node =>
      !!node.closest?.('button, a, summary, label, [role=button], [role=checkbox], [role=menuitem]');
    // человек взялся за ленту, пока она сама едет к новой записи, — останавливаем её движение на месте
    // нажатие считается прокруткой рукой, только если нажали на саму ленту (её полосу прокрутки). Щелчок в форму
    // или карточку ленту не листает; сдвиги после него (форма раскрылась, задачи свернулись) делает страница
    const takeOver = event => {
      if (event.type === 'wheel') touched(Math.sign(event.deltaY));
      // клавиши в поле ввода (правка записи прямо в ленте) ленту не листают и рукой не считаются
      else if (event.type === 'keydown') {
        if (!editable(event.target))
          touched(event.key === ' ' && pressable(event.target) ? 0 : KEY_DIR[event.key] || 0);
      } else if (event.type === 'touchstart') {
        touchY = event.touches[0]?.clientY ?? 0;
        touched();
      } else if (event.target === el) touched();
      if (Date.now() - autoScrolling.current > 1000) return;
      autoScrolling.current = 0;
      el.scrollTo({ top: el.scrollTop, behavior: 'instant' });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown'])
      el.addEventListener(type, takeOver, { passive: true });
    // полосу прокрутки тянут мышью с нажатой кнопкой; просто движение мыши над лентой прокруткой не считаем
    const dragged = event => event.buttons && touched();
    // палец повёл вниз — лента едет вверх
    const swiped = event => {
      const y = event.touches[0]?.clientY ?? touchY;
      touched(Math.sign(touchY - y) || userDir);
      touchY = y;
    };
    el.addEventListener('touchmove', swiped, { passive: true });
    el.addEventListener('pointermove', dragged, { passive: true });
    const ro = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', onScroll);
      for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) el.removeEventListener(type, takeOver);
      el.removeEventListener('touchmove', swiped);
      el.removeEventListener('pointermove', dragged);
      ro.disconnect();
    };
  }, [deal.id]);
  // телефон («при свайпе в момент, когда открыто окно постановки задачи или примечания, оно должно
  // сворачиваться»): листается вся страница, а не лента, поэтому сворачиваем форму, как только палец повёл страницу
  // вне формы; начатый текст остаётся в свёрнутой строке
  useEffect(() => {
    if (!phone) return undefined;
    const root = split.layoutRef.current;
    if (!root) return undefined;
    let startY = null;
    const start = event => {
      startY = event.target.closest?.('.deal-compose') ? null : event.touches[0]?.clientY;
    };
    const move = event => {
      if (startY == null || Math.abs(event.touches[0].clientY - startY) < 12) return;
      startY = null;
      const form = root.querySelector('.deal-compose');
      if (form?.contains(document.activeElement)) document.activeElement.blur();
      setComposerFolded(true);
    };
    root.addEventListener('touchstart', start, { passive: true });
    root.addEventListener('touchmove', move, { passive: true });
    return () => {
      root.removeEventListener('touchstart', start);
      root.removeEventListener('touchmove', move);
    };
  }, [phone, split.layoutRef]);
  // блок задач раскрывается или сворачивается в полоску в конце ленты: у низа ленты держим её внизу, пока идёт
  // анимация, иначе раскрытые задачи уезжают под форму
  const pinTasksRow = useCallback(node => {
    if (!node) return undefined;
    const ro = new ResizeObserver(() => {
      const el = timelineRef.current;
      if (el && atBottom.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(node);
    return () => ro.disconnect();
  }, []);
  const openTaskForm = () => {
    setComposerFolded(false);
    setTaskSignal(value => value + 1);
  };
  useEffect(() => {
    seenItems.current = null;
  }, [deal.id]); // другая сделка — сравнение заново, без прокрутки
  // ранние изменения встают над кнопкой: держим экран на месте (расстояние от низа ленты), вниз не едем
  const olderAnchor = useRef(null),
    keepScroll = useRef(false);
  const loadOlder = (feed = activity) => {
    const el = timelineRef.current;
    olderAnchor.current = el ? el.scrollHeight - el.scrollTop : null;
    feed.more();
  };
  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (el && olderAnchor.current != null && !activity.busy && !comms.busy) {
      el.scrollTop = el.scrollHeight - olderAnchor.current;
      olderAnchor.current = null;
      keepScroll.current = true;
    }
  }, [activity.items, activity.busy, comms.items, comms.busy]);
  useEffect(() => {
    const keys = new Set(timeline.map(item => item.type + item.id)),
      prev = seenItems.current;
    seenItems.current = keys;
    if (!prev || keepScroll.current) {
      keepScroll.current = false;
      return;
    }
    const added = [...keys].some(k => !prev.has(k));
    const el = timelineRef.current,
      mine = jumpToNew.current;
    jumpToNew.current = false;
    // к новой записи едем, только если лента и так внизу или запись добавили из формы. Иначе новое событие
    // (смена этапа, правка задачи) дёргало ленту, которую листают
    if (!added || !el || !(atBottom.current || mine)) return;
    requestAnimationFrame(() => {
      autoScrolling.current = Date.now();
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    });
  }, [timeline]);
  const pinnedNotes = deal.notes.filter(item => matchesTimeline({ ...item, type: 'note' }) && item.pinned);
  // будущие задачи — списком у формы; поиск и фильтр «Задачи» действуют и на них
  const futureTasks = openTasksOrder(deal.tasks).filter(
    task => !['overdue', 'today'].includes(taskState(task)) && matchesTimeline({ ...task, type: 'task' }),
  );
  const overdueCount = deal.tasks.filter(task => !task.completed_at && taskState(task) === 'overdue').length;
  const upcomingCount = deal.tasks.filter(task => !task.completed_at && taskState(task) !== 'overdue').length;
  // «в ленте» из вкладки «Задачи»: лента прокручивается к карточке задачи, карточка на миг подсвечивается
  const showInFeed = task => {
    const card = timelineRef.current?.querySelector(`[data-task-id="${task.id}"]`);
    if (!card) return;
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    card.classList.remove('is-flash');
    requestAnimationFrame(() => card.classList.add('is-flash'));
    setTimeout(() => card.classList.remove('is-flash'), 1600);
  };
  // Напоминание о просроченных: ни одной просроченной карточки не видно в ленте — над формой
  // строка «3 просроченные задачи ↑»; стрелка — куда листать, щелчок везёт к ближайшей
  const [overdueAway, setOverdueAway] = useState(null);
  const overdueKey = shownTimeline
    .filter(item => item.type === 'urgent' && taskState(item) === 'overdue')
    .map(item => item.id)
    .join(',');
  useEffect(() => {
    const root = timelineRef.current;
    if (!root || !overdueKey) {
      setOverdueAway(null);
      return undefined;
    }
    const cards = [...root.querySelectorAll('[data-overdue]')],
      seen = new Map();
    const io = new IntersectionObserver(
      entries => {
        for (const entry of entries) seen.set(entry.target, entry.isIntersecting);
        if ([...seen.values()].some(Boolean)) return setOverdueAway(null);
        const top = root.getBoundingClientRect().top;
        setOverdueAway(cards.some(card => card.getBoundingClientRect().bottom < top) ? 'up' : 'down');
      },
      { root },
    );
    cards.forEach(card => io.observe(card));
    return () => io.disconnect();
  }, [overdueKey, deal.id]);
  const goToOverdue = () => {
    const root = timelineRef.current;
    if (!root) return;
    const cards = [...root.querySelectorAll('[data-overdue]')],
      top = root.getBoundingClientRect().top;
    const target =
      overdueAway === 'up' ? cards.filter(card => card.getBoundingClientRect().bottom < top).pop() : cards[0];
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };
  const noOpenTasks = !deal.tasks.some(task => !task.completed_at) && timelineType === 'all' && !timelineQuery.trim();
  useEffect(() => {
    setTimelineQuery('');
    setTimelineType('all');
    setOpenGroups([]);
  }, [deal.id]);
  const [moreFields, setMoreFields] = useState(false),
    [addingField, setAddingField] = useState(false),
    [fieldLayout, setFieldLayout] = useState(false);
  useEffect(() => setMoreFields(false), [deal.id]);
  const stage = stages.find(s => s.id === deal.stage_id),
    save = patch => onUpdate(patch);
  // Шапка сделки: правка названия, меню «…» и панели причин закрываются щелчком мимо и Esc;
  // недописанное название возвращается к исходному
  const titleRef = useRef(null),
    heroMenuRef = useRef(null),
    reasonRef = useRef(null),
    // выбор воронки и этапа под названием: щелчок мимо и Esc закрывают оба меню
    stagePickerRef = useRef(null);
  const [closeOpen, setCloseOpen] = useState(false);
  useEffect(() => setCloseOpen(false), [deal.id, deal.stage_id]);
  const cancelTitle = () => {
    setTitle(deal.name);
    setTitleEdit(false);
  };
  const dismissHero = useEffectEvent(target => {
    if (titleEdit && !titleRef.current?.contains(target)) cancelTitle();
    if ((menu || closeOpen) && !heroMenuRef.current?.contains(target)) {
      setMenu(false);
      setCloseOpen(false);
    }
    if ((pipelineOpen || stageOpen) && !stagePickerRef.current?.contains(target)) {
      setPipelineOpen(false);
      setStageOpen(false);
    }
    if (reasonOpen && !reasonRef.current?.contains(target) && !target.closest?.('.deal-loss-reason')) {
      setReasonOpen(false);
      setPendingStage(null);
    }
  });
  const escHero = useEffectEvent(() => {
    setPipelineOpen(false);
    setStageOpen(false);
    setMenu(false);
    setCloseOpen(false);
    setReasonOpen(false);
    setPendingStage(null);
    if (titleEdit) cancelTitle();
  });
  useEffect(() => {
    if (!titleEdit && !menu && !closeOpen && !reasonOpen && !pipelineOpen && !stageOpen) return undefined;
    const away = event => dismissHero(event.target);
    const esc = event => event.key === 'Escape' && escHero();
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [titleEdit, menu, closeOpen, reasonOpen, pipelineOpen, stageOpen]);
  // «Закрыть сделку» из меню «…»: этап «Закрыто и не реализовано» этой воронки с причиной отказа
  const lostStage =
    stages.find(s => s.kind === 'lost' && s.pipeline_id === deal.pipeline_id) || stages.find(s => s.kind === 'lost');
  const reasonPanel = ({ title, hint, onPick, onCancel, className, panelRef }) => (
    <div ref={panelRef} className={'deal-reason-menu ' + className} role="dialog" aria-label={title}>
      <div className="deal-reason-head">
        <strong>{title}</strong>
        {hint && <small>{hint}</small>}
      </div>
      <LossReasonList api={api} canEditReasons={canEditReasons} current={null} onError={onError} onPick={onPick} />
      <div className="deal-reason-foot">
        <button type="button" className="reason-cancel btn btn-sm" onClick={onCancel}>
          {tr('Отмена')}
        </button>
      </div>
    </div>
  );
  return (
    <div
      ref={split.layoutRef}
      className={
        'detail-layout deal-detail resizable-detail' +
        (phone ? ' is-phone phone-tab-' + (PHONE_TAB_KEYS[tab] || 'deal') : '')
      }
      style={phone ? undefined : split.style}
    >
      <div className="detail-left">
        <div className="detail-hero">
          <div className="detail-heading">
            <button onClick={onBack} title={tr('К сделкам')}>
              <Back size="md" />
            </button>
            {titleEdit ? (
              <div className="deal-title-edit" ref={titleRef}>
                <input
                  className="field"
                  autoFocus
                  value={title}
                  onChange={e => setTitle(e.target.value)}
                  onKeyDown={async e => {
                    if (e.key === 'Escape') cancelTitle();
                    if (e.key === 'Enter' && title.trim()) {
                      const ok = await save({ name: title.trim() });
                      if (ok !== false) setTitleEdit(false);
                    }
                  }}
                />
                <button
                  onClick={async () => {
                    if (title.trim()) {
                      const ok = await save({ name: title.trim() });
                      if (ok !== false) setTitleEdit(false);
                    }
                  }}
                >
                  <Check size="sm" />
                </button>
              </div>
            ) : (
              <h1
                onClick={rights.edit ? () => setTitleEdit(true) : undefined}
                title={rights.edit ? tr('Изменить название') : undefined}
              >
                {deal.name}
              </h1>
            )}
            {(rights.edit || rights.addTask || canDuplicate || rights.remove) && (
              <span className="deal-hero-actions" ref={heroMenuRef}>
                <button
                  onClick={() => {
                    setCloseOpen(false);
                    setMenu(v => !v);
                  }}
                  title={tr('Действия')}
                  aria-label={tr('Действия со сделкой')}
                >
                  <More size="md" />
                </button>
                {closeOpen &&
                  lostStage &&
                  reasonPanel({
                    title: tr('Закрыть сделку'),
                    hint: tr('Сделка перейдёт в этап «{0}». Выберите причину:', { 0: lostStage.name }),
                    className: 'deal-close-menu',
                    onCancel: () => setCloseOpen(false),
                    onPick: async reason => {
                      const ok = await save({ stage_id: lostStage.id, loss_reason: reason });
                      if (ok !== false) setCloseOpen(false);
                    },
                  })}
                {menu && (
                  <div className="deal-hero-menu menu-panel" role="menu">
                    {rights.edit && (
                      <button
                        onClick={() => {
                          setMenu(false);
                          setTitleEdit(true);
                        }}
                      >
                        {tr('Переименовать')}
                      </button>
                    )}
                    {rights.addTask && (
                      <button
                        onClick={() => {
                          setMenu(false);
                          onTask();
                        }}
                      >
                        {tr('Создать задачу')}
                      </button>
                    )}
                    {phone && (
                      <button
                        onClick={() => {
                          setMenu(false);
                          setTab('Другие сделки');
                        }}
                      >
                        {tr('Другие сделки')}
                      </button>
                    )}
                    {canDuplicate && (
                      <button
                        disabled={duplicating}
                        onClick={async () => {
                          setMenu(false);
                          setDuplicating(true);
                          try {
                            await onDuplicate();
                          } finally {
                            setDuplicating(false);
                          }
                        }}
                      >
                        {duplicating ? tr('Копируем…') : tr('Создать копию сделки')}
                      </button>
                    )}
                    {rights.edit && lostStage && deal.kind !== 'lost' && (
                      <button
                        onClick={() => {
                          setMenu(false);
                          setCloseOpen(true);
                        }}
                      >
                        {tr('Закрыть сделку')}
                      </button>
                    )}
                    {rights.remove && (
                      <>
                        {(rights.edit || rights.addTask || canDuplicate) && (
                          <div className="menu-sep" role="separator" />
                        )}
                        <button
                          className="menu-danger"
                          onClick={() => {
                            setMenu(false);
                            setDeleteReason('');
                            setConfirmDelete(true);
                          }}
                        >
                          {tr('Удалить сделку')}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </span>
            )}
          </div>
          <div className="detail-id">
            #{deal.id}{' '}
            <DealTags
              variant="dark"
              value={deal.tags}
              api={api}
              onError={onError}
              onSave={tags => save({ tags })}
              editable={rights.edit}
            />
          </div>
          <div className="deal-stage-picker" ref={stagePickerRef}>
            <button
              aria-label={rights.edit ? tr('Выбрать воронку') : undefined}
              aria-expanded={pipelineOpen}
              className={'deal-pipeline-button' + (rights.edit ? '' : ' is-readonly')}
              disabled={movingPipeline || !rights.edit}
              onClick={() => {
                setStageOpen(false);
                setReasonOpen(false);
                setPipelineOpen(v => !v);
              }}
            >
              {movingPipeline ? tr('Переносим…') : deal.pipeline_name || tr('Воронка')}
              {rights.edit && <ChevronDown size="xs" />}
            </button>
            {pipelineOpen && (
              <div className="deal-pipeline-menu" role="listbox" aria-label={tr('Воронки')}>
                {/* как в меню у пользователя: избранное, воронки и группы в порядке меню */}
                {pickerSections(pipelines, pipelineGroups, deal.pipeline_id, { favorites: pipelineFavorites }).map(
                  (section, index, all) => (
                    <Fragment key={(section.favorites ? 'f' : section.group ? 'g' + section.group.id : 'p') + index}>
                      {section.favorites ? (
                        <div className="deal-pipeline-title">{tr('Избранное')}</div>
                      ) : section.group ? (
                        <div className="deal-pipeline-title is-group">
                          <Layers size="sm" /> {section.group.name}
                        </div>
                      ) : (
                        index > 0 &&
                        all[index - 1].favorites && <div className="deal-pipeline-title">{tr('Воронки')}</div>
                      )}
                      {section.pipelines.map(item => (
                        <button
                          key={item.id}
                          role="option"
                          aria-selected={item.id === deal.pipeline_id}
                          className={
                            (item.id === deal.pipeline_id ? 'selected' : '') + (section.group ? ' is-in-group' : '')
                          }
                          onClick={async () => {
                            setPipelineOpen(false);
                            if (item.id === deal.pipeline_id) return;
                            setMovingPipeline(true);
                            try {
                              await onMovePipeline(item.id);
                            } finally {
                              setMovingPipeline(false);
                            }
                          }}
                        >
                          {item.name}
                        </button>
                      ))}
                    </Fragment>
                  ),
                )}
              </div>
            )}
            <button
              className={rights.edit ? undefined : 'is-readonly'}
              disabled={!rights.edit}
              onClick={() => {
                setPipelineOpen(false);
                setReasonOpen(false);
                setStageOpen(v => !v);
              }}
            >
              <span>
                {deal.stage_name}{' '}
                <em className="deal-stage-age">({stageDuration(deal.stage_since || deal.created_at)})</em>
              </span>
              {rights.edit && <ChevronDown size="sm" />}
            </button>
            {deal.kind === 'lost' && (rights.edit || deal.loss_reason) && (
              <button
                className={'deal-loss-reason' + (rights.edit ? '' : ' is-readonly')}
                disabled={!rights.edit}
                onClick={() => {
                  setStageOpen(false);
                  setPendingStage(null);
                  setReasonOpen(v => !v);
                }}
              >
                {deal.loss_reason || tr('Укажите причину')}
                {rights.edit && <ChevronDown size="xs" />}
              </button>
            )}
            {stageOpen && (
              <div className="deal-stage-menu">
                {stages.map(item => (
                  <button
                    key={item.id}
                    className={item.id === deal.stage_id ? 'selected' : ''}
                    onClick={async () => {
                      setStageOpen(false);
                      if (item.kind === 'lost') {
                        setPendingStage(item.id);
                        setReasonOpen(true);
                      } else if (item.id !== deal.stage_id) await save({ stage_id: item.id });
                    }}
                  >
                    <i style={{ background: item.color }} />
                    {item.name}
                  </button>
                ))}
              </div>
            )}
            {reasonOpen &&
              reasonPanel({
                title: tr('Причина отказа'),
                className: 'deal-stage-reason',
                panelRef: reasonRef,
                onCancel: () => {
                  setReasonOpen(false);
                  setPendingStage(null);
                },
                onPick: async reason => {
                  const ok = await save({ stage_id: pendingStage || deal.stage_id, loss_reason: reason });
                  if (ok !== false) {
                    setReasonOpen(false);
                    setPendingStage(null);
                  }
                },
              })}
            <span className="deal-stage-bar" aria-hidden="true">
              {(() => {
                const active = stages.filter(s => s.kind === 'active'),
                  current = active.findIndex(s => s.id === deal.stage_id),
                  closed = stage && stage.kind !== 'active';
                return active.map((s, i) => (
                  <i
                    key={s.id}
                    style={{
                      background: closed
                        ? stage.color || 'var(--accent-line)'
                        : i <= current
                          ? s.color || 'var(--accent-line)'
                          : undefined,
                    }}
                  />
                ));
              })()}
            </span>
          </div>
          {phone && <PhoneContactBar deal={deal} auth={currentUser} onError={onError} />}
          <div className="detail-tabs">
            {(phone ? PHONE_TABS : ['Сделка', 'Задачи', 'Файлы', 'Другие сделки']).map(t => (
              <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
                {/* название вкладки — ключ состояния, показывается переводом */}
                {tr(t)}
                {/* задачи: зелёный — предстоящие (сегодня и позже), магента today — просроченные, пульсирует */}
                {t === 'Задачи' && upcomingCount > 0 && (
                  <b className="tab-count" aria-label={tr('предстоящих задач: {0}', { 0: upcomingCount })}>
                    {upcomingCount}
                  </b>
                )}
                {t === 'Задачи' && overdueCount > 0 && (
                  <b className="tab-count is-overdue" aria-label={tr('просроченных задач: {0}', { 0: overdueCount })}>
                    {overdueCount}
                  </b>
                )}
                {/* сколько файлов у сделки — зелёным счётчиком, как просроченные задачи в меню */}
                {t === 'Файлы' && (deal.attachments || []).length > 0 && (
                  <b className="tab-count" aria-label={tr('файлов: {0}', { 0: deal.attachments.length })}>
                    {deal.attachments.length}
                  </b>
                )}
                {/* сделки тех же контактов и компании — счётчиком, как у файлов */}
                {t === 'Другие сделки' && deal.related_total > 0 && (
                  <b className="tab-count" aria-label={tr('других сделок: {0}', { 0: deal.related_total })}>
                    {deal.related_total}
                  </b>
                )}
              </button>
            ))}
          </div>
        </div>
        {/* вторая открытая сделка контакта в той же воронке — создать можно, с предупреждением */}
        {deal.open_twin && (
          <div className="dupe-hint deal-open-twin" role="status">
            <b>{tr('У контакта есть открытая сделка в этой воронке:')}</b>
            <button type="button" onClick={() => onOpenDeal(deal.open_twin.id)}>
              {deal.open_twin.name}
            </button>
          </div>
        )}
        {tab === 'Сделка' && (
          <div className="detail-fields deal-inline-fields">
            {(() => {
              const filled = v => v != null && String(v).trim() !== '' && String(v) !== '0';
              const custom = deal.custom_fields || [];
              // все поля под тремя верхними — в общем порядке (fieldOrder с сервера). Видны поля, которые администратор
              // отметил «показывать всегда» (fieldsShown), остальные — под «ещё»; пока не настраивали — видны заполненные
              const shown = (key, value) => (fieldsShown ? fieldsShown.includes(key) : filled(value));
              // ответственный, компания, должность основного контакта и контакт — всегда на виду, но в общем порядке:
              // как их расставил администратор в «Порядке полей», так и в карточке
              const mainContact = (deal.contacts || []).find(c => c.id === deal.contact_id);
              const fixed = [
                {
                  key: 'owner',
                  label: tr('Ответственный'),
                  preview: deal.owner_name,
                  on: true,
                  locked: true,
                  el: (
                    <InlineField
                      key="owner"
                      label={tr('Ответственный')}
                      value={deal.owner_id}
                      display={deal.owner_name}
                      options={assignable(users, deal.owner_id)}
                      type="select"
                      editable={rights.edit}
                      onSave={owner_id => save({ owner_id })}
                    />
                  ),
                },
                {
                  key: 'company',
                  label: tr('Компания'),
                  preview: deal.company_name,
                  on: true,
                  locked: true,
                  el: (
                    <InlineField
                      key="company"
                      label={tr('Компания')}
                      value={deal.company_id}
                      display={deal.company_name}
                      kind="company"
                      editable={rights.edit}
                      onSave={company_id => save({ company_id })}
                      onCreate={
                        rights.createCompany
                          ? async name => {
                              // новая компания прямо из поля; то же название без учёта регистра — та, что есть
                              try {
                                return await api('/companies', { method: 'POST', body: { name, reuse: true } });
                              } catch (error) {
                                onError?.(error);
                                return null;
                              }
                            }
                          : undefined
                      }
                      onOpen={deal.company_name ? () => onOpenCompany(deal.company_id) : undefined}
                    />
                  ),
                },
                {
                  // должность — у контакта (одна на человека); в сделке видна и правится должность основного контакта
                  key: 'position',
                  label: tr('Должность'),
                  preview: mainContact?.position,
                  on: true,
                  locked: true,
                  el: deal.contact_id ? (
                    <InlineField
                      key="position"
                      label={tr('Должность')}
                      value={mainContact?.position || ''}
                      display={mainContact?.position}
                      editable={rights.editContact}
                      onSave={position => onSaveContact(deal.contact_id, { position: position.trim() })}
                    />
                  ) : (
                    <div className="deal-inline-row" key="position">
                      <span className="deal-inline-label">{tr('Должность')}</span>
                      <div
                        className="deal-inline-value deal-inline-empty"
                        title={tr('Должность — у контакта: сначала выберите контакт')}
                      >
                        —
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'contact',
                  label: tr('Контакт'),
                  preview: deal.contact_name,
                  on: true,
                  locked: true,
                  el: (
                    <InlineField
                      key="contact"
                      label={tr('Контакт')}
                      value={deal.contact_id}
                      display={deal.contact_name}
                      kind="contact"
                      editable={rights.edit}
                      onSave={contact_id => save({ contact_id })}
                      onOpen={deal.contact_name ? () => onOpenContact(deal.contact_id) : undefined}
                    />
                  ),
                },
              ];
              const base = [
                ...fixed,
                {
                  key: 'price',
                  label: tr('Бюджет'),
                  preview: money(deal.price),
                  on: shown('price', deal.price),
                  el: (
                    <InlineField
                      label={tr('Бюджет')}
                      value={deal.price}
                      display={deal.price ? money(deal.price) : ''}
                      type="money"
                      editable={rights.edit}
                      onSave={price => save({ price })}
                      key="price"
                    />
                  ),
                },
                {
                  key: 'source',
                  label: tr('Источник'),
                  preview: deal.source,
                  on: shown('source', deal.source),
                  el: (
                    <InlineField
                      label={tr('Источник')}
                      value={deal.source}
                      display={deal.source}
                      editable={rights.edit}
                      onSave={source => save({ source })}
                      key="source"
                    />
                  ),
                },
                {
                  key: 'tags',
                  label: tr('Теги'),
                  preview: deal.tags,
                  on: shown('tags', deal.tags),
                  el: (
                    <div className="deal-inline-row" key="tags">
                      <span className="deal-inline-label">{tr('Теги')}</span>
                      <div className="deal-inline-value">
                        <DealTags
                          value={deal.tags}
                          api={api}
                          onError={onError}
                          onSave={tags => save({ tags })}
                          editable={rights.edit}
                        />
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'description',
                  label: tr('Описание'),
                  preview: deal.description,
                  on: shown('description', deal.description),
                  el: (
                    <InlineField
                      label={tr('Описание')}
                      value={deal.description}
                      display={deal.description}
                      type="textarea"
                      editable={rights.edit}
                      onSave={description => save({ description })}
                      key="descr"
                    />
                  ),
                },
                ...custom.map(f => ({
                  key: 'field:' + f.id,
                  label: f.name,
                  preview:
                    f.field_type === 'select' && !filled(f.value)
                      ? tr('{0} вариантов', {
                          0: fieldChoices(f).length,
                        })
                      : f.value,
                  on: shown('field:' + f.id, f.value),
                  el: <CustomFields key={'f' + f.id} fields={[f]} onSave={onSaveField} editable={rights.edit} />,
                })),
              ];
              // не расставленные администратором: четыре постоянных — сверху в своём порядке, остальные — в конце
              const rank = k => {
                const i = fieldOrder.indexOf(k);
                if (i >= 0) return i;
                const f = fixed.findIndex(x => x.key === k);
                return f >= 0 ? -10 + f : 1000 + base.findIndex(x => x.key === k);
              };
              const items = [...base].sort((a, b) => rank(a.key) - rank(b.key));
              const hiddenCount = items.filter(x => !x.on).length;
              if (fieldLayout && canEditFields)
                return (
                  <DealFieldOrder
                    items={items}
                    onSave={onSaveFieldOrder}
                    onToggleShown={
                      onSaveFieldsShown &&
                      (key => {
                        const current = items.filter(x => x.on && !x.locked).map(x => x.key);
                        onSaveFieldsShown(current.includes(key) ? current.filter(k => k !== key) : [...current, key]);
                      })
                    }
                    onAdd={onAddDealField}
                    onClose={() => setFieldLayout(false)}
                  />
                );
              return (
                <>
                  {items.filter(x => x.on).map(x => x.el)}
                  {moreFields && items.filter(x => !x.on).map(x => x.el)}
                  {canEditFields && onAddDealField && (
                    <FieldAdd
                      label={tr('поле сделки')}
                      open={addingField}
                      onClose={() => setAddingField(false)}
                      onAdd={async (name, type, extra) => {
                        const ok = await onAddDealField(name, type, extra);
                        // новое поле пустое — раскрываем пустые, чтобы его сразу заполнить
                        if (ok !== false) setMoreFields(true);
                        return ok;
                      }}
                    />
                  )}
                  <FieldLinks
                    hidden={hiddenCount}
                    expanded={moreFields}
                    onToggle={() => setMoreFields(v => !v)}
                    onAddField={canEditFields && onAddDealField && !addingField ? () => setAddingField(true) : null}
                  >
                    {canEditFields && onSaveFieldOrder && (
                      <button
                        type="button"
                        className="deal-more-fields btn btn-ghost deal-field-layout-open"
                        onClick={() => setFieldLayout(true)}
                      >
                        <Grip size="sm" /> {tr('порядок полей')}
                      </button>
                    )}
                  </FieldLinks>
                </>
              );
            })()}
            {phone ? (
              <PhoneDealTasks
                deal={deal}
                onComplete={completeTask}
                onImportant={markImportant}
                onAdd={rights.addTask ? openTaskForm : undefined}
                onDone={() => setTab('Задачи')}
              />
            ) : (
              <>
                <DealContacts
                  deal={deal}
                  canAddField={canAddContactField}
                  canLink={rights.edit}
                  canCreate={rights.createContact}
                  canEdit={rights.editContact}
                  onOpen={onOpenContact}
                  onAdd={onAddContact}
                  onCreate={onCreateContact}
                  onRemove={onRemoveContact}
                  onSaveContact={onSaveContact}
                  onSaveContactField={onSaveContactField}
                  onAddContactField={onAddContactField}
                  contactFields={contactFields}
                  auth={currentUser}
                  commsUnseen={commsUnseen}
                  onError={onError}
                />
                <DealCompany deal={deal} onOpen={onOpenCompany} />
              </>
            )}
          </div>
        )}
        {tab === 'Задачи' && (
          <DealTasksTab
            deal={deal}
            events={activity.total + comms.items.length}
            eventsMore={comms.left}
            onComplete={completeTask}
            onImportant={markImportant}
            onAddTask={rights.addTask ? openTaskForm : undefined}
            onShowInFeed={showInFeed}
          />
        )}
        {tab === 'Файлы' && (
          <Attachments
            entityType="deal"
            entityId={deal.id}
            items={deal.attachments}
            onUploaded={onUploaded}
            onError={onError}
            canUpload={rights.upload}
          />
        )}
        {tab === 'Другие сделки' && (
          <div className="deal-related-deals">
            <h2>{tr('Другие сделки контакта и компании')}</h2>
            {related.items.length
              ? related.items.map(item => (
                  <button
                    key={item.id}
                    onClick={() => {
                      setTab('Сделка');
                      onOpenDeal(item.id);
                    }}
                  >
                    <span className="deal-related-deal-name">
                      {item.name}
                      <small>
                        #{item.id} · {item.pipeline_name}
                      </small>
                    </span>
                    <span className="deal-related-deal-stage">
                      <i style={{ background: item.stage_color }} />
                      {item.stage_name}
                    </span>
                    <b>{money(item.price)}</b>
                  </button>
                ))
              : related.ready && <p>{tr('У этого контакта и компании пока нет других сделок.')}</p>}
            <ListMore
              shown={related.items.length}
              total={related.total}
              loading={related.loading}
              onMore={related.more}
            />
          </div>
        )}
      </div>
      {!phone && <DetailResizer split={split} />}
      <div className="detail-timeline">
        <div className="timeline-head">
          <div className="deal-timeline-search">
            <Search size="md" />
            <input
              aria-label={tr('Поиск по истории')}
              value={timelineQuery}
              onChange={event => setTimelineQuery(event.target.value)}
            />
            {timelineQuery && (
              <button aria-label={tr('Очистить поиск')} onClick={() => setTimelineQuery('')}>
                <Close size="sm" />
              </button>
            )}
            <HistoryFilter
              value={timelineType}
              onChange={setTimelineType}
              options={[
                ['all', tr('Все события')],
                ['note', tr('Примечания')],
                ['task', tr('Задачи')],
                ['activity', tr('Изменения')],
                ['communication', tr('Коммуникации')],
              ]}
            />
          </div>
          {rights.addTask && (
            <button className="deal-timeline-add today-task-button btn btn-primary" onClick={openTaskForm}>
              <Add size="md" /> {tr('Поставить задачу')}
            </button>
          )}
        </div>
        <div className={'timeline-scroll' + (commsRail ? ' has-comms-rail' : '')} ref={timelineRef}>
          {pinnedNotes.length > 0 && (
            <div className="deal-pinned-notes">
              <h3>
                <Pin size="xs" /> {tr('Закреплено')}
              </h3>
              {pinnedNotes.map(item => (
                <DealNote key={item.id} note={item} onPin={rights.note ? onPinNote : undefined} formatDate={dt} />
              ))}
            </div>
          )}
          {visibleTimeline.length === 0 && pinnedNotes.length === 0 && (
            <div className="deal-timeline-empty">
              {timeline.length === 0 ? tr('История пока пуста') : tr('Ничего не найдено')}
            </div>
          )}
          {shownTimeline.map((item, index) => {
            const prev = shownTimeline[index - 1];
            const firstOfDay = index === 0 || dayKey(prev.sort_at) !== dayKey(item.sort_at);
            const newMonth = index > 0 && monthKey(prev.sort_at) !== monthKey(item.sort_at);
            const groupOpen = item.type === 'group' && openGroups.includes(item.id);
            return (
              <Fragment key={item.type + item.id}>
                {newMonth && (
                  <div className="journal-month" role="separator">
                    <span>{monthLabel(item.sort_at)}</span>
                  </div>
                )}
                <div className={'journal-row' + (firstOfDay ? ' is-new-day' : '')}>
                  {hasCommsIcon(item) ? (
                    // значок звонка или канала — в колонке даты, под днём
                    <span className="journal-day has-rail">
                      {firstOfDay && <span className="journal-day-label">{journalDay(item.sort_at)}</span>}
                      <CommsRail item={item} />
                    </span>
                  ) : (
                    <span className="journal-day">{firstOfDay ? journalDay(item.sort_at) : ''}</span>
                  )}
                  {item.type === 'urgent' ? (
                    <UrgentTask task={item} onComplete={completeTask} onImportant={markImportant} />
                  ) : item.type === 'more' ? (
                    <ActivityMore feed={{ ...activity, more: () => loadOlder(activity) }} />
                  ) : item.type === 'comms-more' ? (
                    <div className="activity-more">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => loadOlder(comms)}
                        disabled={comms.busy}
                      >
                        {comms.busy ? tr('Загружаю…') : tr('Показать более ранние звонки и сообщения')}
                      </button>
                      {comms.error && (
                        <span className="activity-more-error" role="alert">
                          {comms.error}
                        </span>
                      )}
                    </div>
                  ) : item.type === 'task' ? (
                    <DoneTask
                      task={item}
                      onReopen={onTaskReopen}
                      canReopen={can(currentUser, 'tasks.edit') && mayRescheduleTask(currentUser, item)}
                    />
                  ) : item.type === 'conversation' ? (
                    <ConversationWindow
                      conversation={item}
                      dealId={deal.id}
                      contacts={deal.contacts || []}
                      rows={comms.items}
                      owner={deal.owner_name || ''}
                      edit={rights.edit}
                      chat={canOpenChat(currentUser)}
                      onChanged={onCommsChanged}
                      onError={onError}
                      onOlder={comms.left && item.items[0].id === oldestComm?.id ? () => loadOlder(comms) : undefined}
                    />
                  ) : item.type === 'communication' && isServiceCall(item) ? (
                    <CallEntry
                      item={item}
                      dealId={deal.id}
                      edit={rights.edit}
                      upload={rights.upload}
                      onChanged={onCommsChanged}
                      onError={onError}
                      star={
                        <CommunicationStar
                          item={item}
                          onImportant={rights.edit ? onCommunicationImportant : undefined}
                        />
                      }
                    />
                  ) : item.type === 'communication' && item.kind === 'email' && item.source === 'integration' ? (
                    <MailEntry
                      item={item}
                      dealId={deal.id}
                      reply={
                        rights.edit &&
                        canOpenChat(currentUser) &&
                        mailboxes(currentUser).some(box => box.id === item.integration_id)
                      }
                      onChanged={onCommsChanged}
                      onError={onError}
                      star={
                        <CommunicationStar
                          item={item}
                          onImportant={rights.edit ? onCommunicationImportant : undefined}
                        />
                      }
                    />
                  ) : item.type === 'communication' ? (
                    <CommunicationEntry item={item} onImportant={rights.edit ? onCommunicationImportant : undefined} />
                  ) : item.type === 'note' ? (
                    <DealNote note={item} onPin={rights.note ? onPinNote : undefined} formatDate={journalTime} />
                  ) : item.type === 'group' ? (
                    <div className="timeline-item timeline-system timeline-group">
                      {(groupOpen ? item.items : [item]).map(row => (
                        <p className="journal-line" key={row.id}>
                          <time>{journalTime(row.created_at)}</time> <b>{authorLabel(row)}</b> {eventText(row.event)}
                          {row === item && (
                            <>
                              {' '}
                              <button
                                type="button"
                                className="timeline-group-toggle"
                                aria-expanded={false}
                                onClick={() => setOpenGroups(ids => [...ids, item.id])}
                              >
                                {item.items.length} {plural(item.items.length, 'правка', 'правки', 'правок')}{' '}
                                {tr('важности, показать')}
                              </button>
                            </>
                          )}
                        </p>
                      ))}
                      {groupOpen && (
                        <button
                          type="button"
                          className="timeline-group-toggle"
                          aria-expanded
                          onClick={() => setOpenGroups(ids => ids.filter(id => id !== item.id))}
                        >
                          {tr('свернуть')}
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="timeline-item timeline-system">
                      <p className="journal-line">
                        <time>{journalTime(item.created_at)}</time> <b>{authorLabel(item)}</b>{' '}
                        {systemLine(item, index, shownTimeline)}
                      </p>
                    </div>
                  )}
                </div>
              </Fragment>
            );
          })}
          {futureTasks.length > 0 && (
            // будущие задачи у формы; пока пишут в форму, сворачиваются в полоску «Задачи N · K просрочено»
            <div className="journal-row" ref={pinTasksRow}>
              <span className="journal-day" />
              <DealOpenTasks
                tasks={futureTasks}
                onComplete={completeTask}
                onImportant={markImportant}
                folded={composerActive}
                overdue={overdueCount}
              />
            </div>
          )}
          {noOpenTasks && (
            <div className="journal-row">
              <span className="journal-day" />
              <div className="deal-no-tasks">
                <span>
                  <Task size="sm" /> {tr('Сделка без задач.')}{' '}
                  {rights.addTask && (
                    <button type="button" onClick={openTaskForm}>
                      {tr('добавить')}
                    </button>
                  )}
                </span>
              </div>
            </div>
          )}
        </div>
        {overdueAway && (
          <button type="button" className="overdue-reminder" onClick={goToOverdue}>
            <b>
              {overdueCount} {plural(overdueCount, 'просроченная задача', 'просроченные задачи', 'просроченных задач')}
            </b>{' '}
            {overdueAway === 'up' ? '↑' : '↓'}
          </button>
        )}
        {canCompose(currentUser) && (
          <DealComposer
            key={deal.id}
            kinds={kinds}
            note={note}
            setNote={setNote}
            onAddNote={onAddNote}
            onAddCommunication={onAddCommunication}
            onCreateTask={onCreateTask}
            users={users}
            defaultOwnerId={deal.owner_id}
            openTaskSignal={taskSignal}
            onError={onError}
            folded={composerFolded}
            foldDraft={phone}
            onUnfold={() => setComposerFolded(false)}
            onFold={() => setComposerFolded(true)}
            onSubmitStart={() => (jumpToNew.current = true)}
            onActiveChange={setComposerActive}
            checklistAllowed={can(currentUser, 'see.notes')}
          />
        )}
      </div>
      {confirmDelete && (
        <div
          className="deal-delete-backdrop"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setConfirmDelete(false);
          }}
        >
          <section
            className="deal-delete-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-deal-title"
          >
            <h2 id="delete-deal-title">{tr('Удалить сделку?')}</h2>
            <p>
              «{deal.name}
              {tr('» исчезнет из воронки, задач и отчётов. Её можно восстановить в настройках.')}
            </p>
            {/* без причины закрытия сделку не удалить: тот же справочник, что у этапа отказа */}
            <div className="deal-delete-reason">
              <strong>{tr('ПРИЧИНА ЗАКРЫТИЯ')}</strong>
              <LossReasonList
                api={api}
                canEditReasons={canEditReasons}
                current={deleteReason}
                onError={onError}
                onPick={setDeleteReason}
              />
            </div>
            <div className="deal-delete-actions">
              {!deleteReason && <span className="deal-delete-hint">{tr('Выберите причину')}</span>}
              <button onClick={() => setConfirmDelete(false)} disabled={deleting}>
                {tr('Отмена')}
              </button>
              <button
                className="deal-delete-button btn btn-danger"
                disabled={deleting || !deleteReason}
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await onDelete(deleteReason);
                  } finally {
                    setDeleting(false);
                  }
                }}
              >
                {deleting ? tr('Удаляем…') : tr('Удалить сделку')}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
