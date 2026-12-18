import { t as tr, tn } from './i18n.js';
import TaskQuickActions from './TaskQuickActions.jsx';
import { Fragment, useContext, useEffect, useEffectEvent, useRef, useState } from 'react';
import { watchNearEnd } from './load-ahead.js';
import { PickMenu } from './PickMenu.jsx';
import { Check, Done, ChevronDown, Task, Undo, Important, Delete, Contact } from './icons.jsx';
import { emptyTaskFilter, myTaskFilter, taskPeriods } from './task-filter.js';
import { pickState, pickToggle, pickAll, matchesQuery, SEARCH_MIN } from './pick-select.js';
import { taskTypes } from './task-types.js';
import { taskBoardSchedule } from './task-time.js';
import './task-list.css';
import Select from './Select.jsx';
import DateField from './DateField.jsx';
import DateTimeField from './DateTimeField.jsx';
import { useDismiss } from './use-dismiss.js';
import { rememberTaskAnchor } from './task-anchor.js';
import { assignable } from './access.js';
import TaskInlineBlock, { BlockClose, TaskBlockContext, blockProps, useBlockOpen } from './TaskInlineBlock.jsx';
import ChecklistBadge from './ChecklistBadge.jsx';
import { RichLine } from './RichText.jsx';
import { plainText } from './rich-text-html.js';
import { plainClick } from './DealLink.jsx';
import { pathForTask } from './route.js';
import { useNewTabMenu } from './NewTabMenu.jsx';

const types = taskTypes;
// значение для <input type=datetime-local>: местное время «ГГГГ-ММ-ДДTЧЧ:ММ»
function localInput(value) {
  const moment = new Date(value);
  const shifted = moment.getTime() - moment.getTimezoneOffset() * 60_000;
  return new Date(shifted).toISOString().slice(0, 16);
}

// today CRM: быстрый фильтр над списком — выпадающий список с мультивыбором
// soleLabel — подпись кнопки вместо «название + значение» (менеджеры: «Мои задачи»); rows — свои строки над списком
// («Мои задачи», «Все менеджеры»); noAllRow убирает «Выбрать всё / Снять всё», когда его роль играют rows
export function MultiPick({ label, items, selected, onChange, soleLabel, rows, noAllRow }) {
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState(''),
    ref = useRef(null);
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);
  const searchable = items.length > SEARCH_MIN,
    view = searchable ? items.filter(([, name]) => matchesQuery(name, query)) : items;
  useDismiss(open, () => setOpen(false), ref);
  // пустой выбор = все пункты отмечены (фильтра нет); ['∅'] = сняты все
  const ids = items.map(([id]) => String(id)),
    { all, none, isOn } = pickState(ids, selected);
  const toggle = id => onChange(pickToggle(ids, selected, id));
  const names = items.filter(([id]) => !all && isOn(String(id))).map(([, name]) => name);
  return (
    <div className="task-quick-pick" ref={ref}>
      <button
        type="button"
        className={'task-quick-btn btn' + (!all || soleLabel ? ' btn-primary' : '')}
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        {soleLabel || label}
        {!all && !soleLabel && (
          <b className="btn-value">
            {none ? tr('ничего') : names.length === 1 ? names[0] : tr('{0} из {1}', { 0: names.length, 1: ids.length })}
          </b>
        )}
        <ChevronDown size="sm" />
      </button>
      {open && (
        <div className="task-quick-menu" role="listbox" aria-multiselectable="true" aria-label={label}>
          {searchable && (
            <input
              className="pick-menu-search task-quick-search"
              type="search"
              autoFocus
              placeholder={tr('Найти по имени')}
              aria-label={tr('Найти по имени')}
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          )}
          {rows?.map(row => (
            <button
              type="button"
              key={row.key}
              className={'task-quick-allrow' + (row.on ? ' selected' : '')}
              onClick={() => {
                row.onClick();
                setOpen(false);
              }}
            >
              <span className="task-quick-check">{row.on && <Check size="xs" />}</span>
              {row.label}
            </button>
          ))}
          {!noAllRow && items.length > 1 && (
            <button
              type="button"
              className={'task-quick-allrow' + (all ? ' selected' : '')}
              onClick={() => onChange(pickAll(ids, selected))}
            >
              <span className="task-quick-check">{all ? <Check size="xs" /> : !none ? '–' : ''}</span>
              {all ? tr('Снять всё') : tr('Выбрать всё')}
            </button>
          )}
          {searchable && query && !view.length && <span className="task-quick-empty">{tr('Никого не нашли')}</span>}
          {view.map(([id, name]) => (
            <button
              type="button"
              role="option"
              aria-selected={isOn(String(id))}
              key={id}
              className={isOn(String(id)) ? 'selected' : ''}
              onClick={() => toggle(id)}
            >
              <span className="task-quick-check">{isOn(String(id)) && <Check size="xs" />}</span>
              {name}
            </button>
          ))}
          {!items.length && <span className="task-quick-empty">{tr('Список пуст')}</span>}
        </div>
      )}
    </div>
  );
}

// today CRM: быстрый фильтр по сроку задачи — мультивыбор периодов и свои даты; задача подходит, если срок попадает в любой из них
const shortDate = (v, withYear) =>
  v ? `${v.slice(8, 10)}.${v.slice(5, 7)}${withYear ? '.' + v.slice(2, 4) : ''}` : '…';
const periodsWord = n => tn(n, 'период', 'периода', 'периодов');
function DatePick({ periods = [], from, to, onChange }) {
  const [open, setOpen] = useState(false),
    [custom, setCustom] = useState(!!(from || to)),
    ref = useRef(null);
  useDismiss(open, () => setOpen(false), ref);
  useEffect(() => {
    if (from || to) setCustom(true);
  }, [from, to]);
  const keys = taskPeriods.map(([k]) => k),
    picked = keys.filter(k => periods.includes(k)),
    all = picked.length === keys.length;
  const year = String(new Date().getFullYear()),
    withYear = [from, to].some(v => v && v.slice(0, 4) !== year) || (from && to && from.slice(0, 4) !== to.slice(0, 4));
  const range =
    from || to
      ? from === to
        ? shortDate(from, withYear)
        : `${shortDate(from, withYear)} – ${shortDate(to, withYear)}`
      : '';
  const parts = [...taskPeriods.filter(([k]) => picked.includes(k)).map(([, n]) => n), ...(range ? [range] : [])];
  const label = !parts.length
    ? ''
    : parts.length <= 2
      ? parts.join(', ')
      : `${parts.length} ${periodsWord(parts.length)}`;
  const set = next => onChange({ duePeriods: picked, dueFrom: from, dueTo: to, ...next });
  const toggle = k =>
    set({
      duePeriods: picked.includes(k) ? picked.filter(v => v !== k) : keys.filter(v => v === k || picked.includes(v)),
    });
  const clear = () => {
    setCustom(false);
    onChange({ duePeriods: [], dueFrom: '', dueTo: '' });
  };
  return (
    <div className="task-quick-pick" ref={ref}>
      <button
        type="button"
        className={'task-quick-btn btn' + (parts.length ? ' btn-primary' : '')}
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        {tr('Дата')}
        {label && <b className="btn-value">{label}</b>}
        <ChevronDown size="sm" />
      </button>
      {open && (
        <div
          className="task-quick-menu task-date-menu"
          role="listbox"
          aria-multiselectable="true"
          aria-label={tr('Срок задачи')}
        >
          <button
            type="button"
            className={'task-quick-allrow' + (all ? ' selected' : '')}
            onClick={() => (all ? clear() : set({ duePeriods: keys }))}
          >
            <span className="task-quick-check">{all ? <Check size="xs" /> : picked.length || custom ? '–' : ''}</span>
            {all ? tr('Снять всё') : tr('Выбрать всё')}
          </button>
          {taskPeriods.map(([k, name]) => {
            const on = picked.includes(k);
            return (
              <button
                type="button"
                role="option"
                aria-selected={on}
                key={k}
                className={on ? 'selected' : ''}
                onClick={() => toggle(k)}
              >
                <span className="task-quick-check">{on && <Check size="xs" />}</span>
                {name}
              </button>
            );
          })}
          <button
            type="button"
            role="option"
            aria-selected={custom}
            className={custom ? 'selected' : ''}
            onClick={() => {
              if (custom) {
                setCustom(false);
                if (from || to) set({ dueFrom: '', dueTo: '' });
              } else setCustom(true);
            }}
          >
            <span className="task-quick-check">{custom && <Check size="xs" />}</span>
            {tr('Свои даты')}
          </button>
          {custom && (
            <div className="task-date-range">
              <label>
                {tr('с')}
                <DateField
                  value={from}
                  max={to || undefined}
                  clearable
                  ariaLabel={tr('Срок с')}
                  onChange={value => set({ dueFrom: value })}
                />
              </label>
              <label>
                {tr('по')}
                <DateField
                  value={to}
                  min={from || undefined}
                  clearable
                  ariaLabel={tr('Срок по')}
                  onChange={value => set({ dueTo: value })}
                />
              </label>
            </div>
          )}
          {(parts.length > 0 || custom) && (
            <button
              type="button"
              className="task-quick-clear"
              onClick={() => {
                clear();
                setOpen(false);
              }}
            >
              {tr('Сбросить')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// конец списка: следующая страница подгружается заранее, пока до конца ещё листать (load-ahead.js); «Показано N из M»
function MoreRows({ shown, total, loading, onMore }) {
  const ref = useRef(null);
  const more = useEffectEvent(() => onMore?.());
  useEffect(() => {
    if (shown >= total || !ref.current) return;
    return watchNearEnd(ref.current, () => more());
  }, [shown, total]);
  return (
    <div className="tc-task-more" ref={ref} role="status">
      {shown < total ? (
        <>
          {tr('Показано')} {shown} {tr('из')} {total}
          <button type="button" className="btn btn-ghost btn-sm" disabled={loading} onClick={() => onMore?.()}>
            {loading ? tr('Загружаем…') : tr('Ещё')}
          </button>
        </>
      ) : (
        tr('Всего {0}', { 0: total })
      )}
    </div>
  );
}

// total — сколько задач по фильтру на сервере; onMore — следующая страница (подгружается при прокрутке до конца)
export default function TaskList({
  tasks,
  total = tasks.length,
  loading = false,
  onMore,
  emptyHints = [],
  state,
  setState,
  search,
  filter,
  users,
  currentUserId,
  onInspect,
  onDeal,
  onEntity,
  onBulk,
  canDelete,
  canEdit,
  onFilter,
  pipelines = [],
  showOwnerFilter,
  api,
  onQuickChanged,
  onQuickDeal,
  onError,
}) {
  const f = { ...emptyTaskFilter, ...filter },
    setF = (field, value) => onFilter?.({ ...f, [field]: value });
  const quickActive = !!(
    f.important ||
    f.dueFrom ||
    f.dueTo ||
    f.duePeriods?.length ||
    f.types.length ||
    f.pipelines.length ||
    (f.owners.length && !(f.owners.length === 1 && String(f.owners[0]) === String(currentUserId)))
  );
  const [selected, setSelected] = useState([]),
    [action, setAction] = useState(''),
    [busy, setBusy] = useState(false);
  const [markImportant, setMarkImportant] = useState(true),
    [owner, setOwner] = useState(currentUserId),
    [type, setType] = useState('Связаться'),
    [date, setDate] = useState(localInput(new Date())),
    [duration, setDuration] = useState(30),
    [allDay, setAllDay] = useState(false),
    [result, setResult] = useState('');
  useEffect(() => {
    setSelected([]);
    setAction('');
  }, [state, search, filter]);
  // щелчок по сроку, типу или тексту раскрывает блок задачи под строкой (TaskInlineBlock); onInspect — корзина (окно
  // «Вернуть задачу»). Счётчик пунктов в строке — с сервера, пока блок не сообщил свежий
  const block = useContext(TaskBlockContext);
  const [openId, setOpenId, toggleRef, close] = useBlockOpen();
  const [liveCounts, setLiveCounts] = useState({});
  // пустой словарь не меняем: новый {} на каждой загрузке перерисовывал бы весь список ещё раз
  useEffect(() => setLiveCounts(c => (Object.keys(c).length ? {} : c)), [tasks]);
  // toggleRef — кнопка, которой раскрыли: на неё вернётся фокус, когда блок свернут
  const inspect = (task, event) => {
    if (onInspect) return onInspect(task);
    if (event) toggleRef.current = event.currentTarget;
    setOpenId(openId === task.id ? null : task.id);
  };
  const mineOn = f.owners.length === 1 && String(f.owners[0]) === String(currentUserId);
  const selectedSet = new Set(selected),
    allSelected = tasks.length > 0 && tasks.every(task => selectedSet.has(task.id));
  const toggle = id =>
    setSelected(current => (current.includes(id) ? current.filter(value => value !== id) : [...current, id]));
  const pickAction = value => {
    setAction(value);
    setResult('');
  };
  async function submit(event) {
    event.preventDefault();
    if (!selected.length) return;
    const body = { ids: selected, action };
    if (action === 'owner') body.owner_id = Number(owner);
    if (action === 'type') body.task_type = type;
    if (action === 'date')
      Object.assign(body, {
        due_at: new Date(date).toISOString(),
        duration_minutes: allDay ? 0 : Number(duration),
        all_day: allDay,
      });
    if (action === 'complete') body.result = result.trim();
    if (action === 'important') body.important = markImportant;
    setBusy(true);
    try {
      if (await onBulk(body)) {
        setSelected([]);
        setAction('');
      }
    } finally {
      setBusy(false);
    }
  }
  // правая кнопка по строке — «Открыть в новой вкладке» (src/NewTabMenu.jsx); «Объект» — сама ссылка
  const [newTabMenu, newTabMenuElement] = useNewTabMenu();
  const openTarget = task => {
    if (task.deal_id) {
      rememberTaskAnchor(task.id);
      onDeal(task.deal_id);
    } else if (task.company_id) onEntity('company', task.company_id);
    else if (task.contact_id) onEntity('contact', task.contact_id);
  };
  return (
    <div className="tc-task-list-wrap">
      <div className="tc-task-state task-quick-bar">
        {onFilter &&
          (showOwnerFilter ? (
            <MultiPick
              label={tr('Менеджеры')}
              soleLabel={mineOn ? tr('Мои задачи') : undefined}
              items={users.map(u => [String(u.id), u.name])}
              selected={f.owners}
              onChange={value => setF('owners', value)}
              noAllRow
              rows={[
                {
                  key: 'mine',
                  label: tr('Мои задачи'),
                  on: mineOn,
                  onClick: () => setF('owners', [String(currentUserId)]),
                },
                { key: 'all', label: tr('Все менеджеры'), on: !f.owners.length, onClick: () => setF('owners', []) },
              ]}
            />
          ) : (
            // видящему только свои задачи выбирать некого: подпись без меню
            <button type="button" className="task-quick-btn btn btn-primary" disabled>
              {tr('Мои задачи')}
            </button>
          ))}
        <div className="task-quick-tabs btn-group" role="tablist" aria-label={tr('Состояние задач')}>
          {[
            ['open', tr('Активные')],
            ['overdue', tr('Просроченные')],
            ['today', tr('На сегодня')],
            ['done', tr('Завершённые')],
            ['all', tr('Все')],
          ].map(([value, label]) => (
            <button
              key={value}
              role="tab"
              aria-selected={state === value}
              className={'btn' + (state === value ? ' btn-primary' : '')}
              onClick={() => setState(value)}
            >
              {label}
            </button>
          ))}
        </div>
        {onFilter && (
          <>
            <button
              type="button"
              className={'task-quick-btn task-quick-important btn' + (f.important ? ' btn-success' : '')}
              aria-pressed={f.important}
              onClick={() => setF('important', !f.important)}
            >
              <Important size="sm" fill={f.important ? 'currentColor' : 'none'} />
              {tr('Важные задачи')}
            </button>
            <DatePick
              periods={f.duePeriods || []}
              from={f.dueFrom}
              to={f.dueTo}
              onChange={next => onFilter?.({ ...f, ...next })}
            />
            <MultiPick
              label={tr('Тип задачи')}
              items={[...new Set([...taskTypes, ...tasks.map(t => t.task_type || 'Связаться')])].map(type => [
                type,
                tr(type),
              ])}
              selected={f.types}
              onChange={value => setF('types', value)}
            />
            <MultiPick
              label={tr('Воронка')}
              items={pipelines.map(p => [String(p.id), p.name])}
              selected={f.pipelines}
              onChange={value => setF('pipelines', value)}
            />
          </>
        )}
      </div>
      <div className="tc-task-scroll">
        <div className="tc-task-table">
          {selected.length ? (
            <div className="tc-task-bulk">
              <label>
                <input
                  type="checkbox"
                  className="check"
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? [] : tasks.map(task => task.id))}
                  aria-label={tr('Выбрать все задачи')}
                />
              </label>
              {!tasks.filter(task => selectedSet.has(task.id)).some(task => task.completed_at) && canEdit && (
                <button onClick={() => pickAction('complete')}>
                  <Done size="sm" /> {tr('закрыть задачи')}
                </button>
              )}
              {canDelete && (
                <button onClick={() => pickAction('delete')}>
                  <Delete size="sm" /> {tr('удалить')}
                </button>
              )}
              {canEdit && (
                <>
                  <button onClick={() => pickAction('owner')}>
                    <Contact size="sm" /> {tr('сменить ответственного')}
                  </button>
                  <button onClick={() => pickAction('date')}>
                    <Task size="sm" /> {tr('изм. дату выполнения')}
                  </button>
                  <button onClick={() => pickAction('type')}>
                    <Undo size="sm" /> {tr('изм. тип задачи')}
                  </button>
                  <button onClick={() => pickAction('important')}>
                    <Important size="sm" /> {tr('важная')}
                  </button>
                </>
              )}
              <span>
                {tr('Выбрано')} {selected.length}
              </span>
            </div>
          ) : (
            <div className="tc-task-row tc-task-head">
              <label>
                <input
                  type="checkbox"
                  className="check"
                  checked={false}
                  onChange={() => setSelected(tasks.map(task => task.id))}
                  aria-label={tr('Выбрать все задачи')}
                />
              </label>
              <span>{tr('ДАТА ИСПОЛНЕНИЯ')}</span>
              <span>{tr('ОТВЕТСТВЕННЫЙ')}</span>
              <span>{tr('ОБЪЕКТ')}</span>
              <span>{tr('ТИП ЗАДАЧИ')}</span>
              <span>{tr('ТЕКСТ ЗАДАЧИ')}</span>
              <span>{tr('РЕЗУЛЬТАТ')}</span>
              <span className="tc-task-actions-head">{tr('ДЕЙСТВИЯ')}</span>
            </div>
          )}
          {action && selected.length > 0 && (
            <form className="tc-task-bulk-form" onSubmit={submit}>
              <strong>
                {action === 'delete'
                  ? tr('Удалить {0} задач?', { 0: selected.length })
                  : action === 'complete'
                    ? tr('Результат выполнения')
                    : action === 'owner'
                      ? tr('Новый ответственный')
                      : action === 'date'
                        ? tr('Новая дата выполнения')
                        : action === 'important'
                          ? tr('Отметка «важная»')
                          : tr('Новый тип задачи')}
              </strong>
              {action === 'important' && (
                <Select
                  className="field"
                  value={markImportant ? '1' : '0'}
                  onChange={event => setMarkImportant(event.target.value === '1')}
                >
                  <option value="1">{tr('Отметить важными')}</option>
                  <option value="0">{tr('Снять отметку')}</option>
                </Select>
              )}
              {action === 'complete' && (
                <input
                  className="field"
                  value={result}
                  onChange={event => setResult(event.target.value)}
                  placeholder={tr('Результат выполнения (необязательно)')}
                  maxLength={5000}
                  autoFocus
                />
              )}
              {action === 'owner' && (
                <PickMenu
                  field
                  label={tr('Ответственный')}
                  placement="auto"
                  value={String(owner)}
                  options={assignable(users).map(u => ({ value: String(u.id), label: u.name }))}
                  onChange={v => setOwner(String(v))}
                />
              )}
              {action === 'type' && (
                <Select className="field" value={type} onChange={event => setType(event.target.value)}>
                  {types.map(value => (
                    <option key={value}>{value}</option>
                  ))}
                </Select>
              )}
              {action === 'date' && (
                <>
                  <DateTimeField
                    value={date}
                    required
                    withTime={!allDay}
                    ariaLabel={tr('Новый срок')}
                    onChange={setDate}
                  />
                  <label>
                    <input
                      className="check"
                      type="checkbox"
                      checked={allDay}
                      onChange={event => setAllDay(event.target.checked)}
                    />{' '}
                    {tr('Весь день')}
                  </label>
                  {!allDay && (
                    <Select className="field" value={duration} onChange={event => setDuration(event.target.value)}>
                      <option value="0">{tr('Без интервала')}</option>
                      <option value="15">{tr('15 минут')}</option>
                      <option value="30">{tr('30 минут')}</option>
                      <option value="60">{tr('1 час')}</option>
                    </Select>
                  )}
                </>
              )}
              <button type="submit" disabled={busy}>
                {busy ? tr('Сохраняем…') : action === 'delete' ? tr('Удалить') : tr('Применить')}
              </button>
              <button type="button" onClick={() => setAction('')} disabled={busy}>
                {tr('Отмена')}
              </button>
            </form>
          )}
          {tasks.map(task => {
            const expanded = !onInspect && !!block && openId === task.id;
            const counts = liveCounts[task.id] || {
              total: Number(task.checklist_total) || 0,
              done: Number(task.checklist_done) || 0,
            };
            return (
              <Fragment key={task.id}>
                <div
                  className={
                    'tc-task-row tc-task-data ' +
                    (task.due_at && new Date(task.due_at) < new Date() && !task.completed_at ? 'overdue' : '') +
                    (task.important ? ' is-important' : '') +
                    (expanded ? ' task-row-open' : '')
                  }
                  data-task-id={task.id}
                  onContextMenu={event => newTabMenu(event, pathForTask(task))}
                >
                  <label>
                    <input
                      type="checkbox"
                      className="check"
                      checked={selectedSet.has(task.id)}
                      onChange={() => toggle(task.id)}
                      aria-label={tr('Выбрать задачу {0}', { 0: plainText(task.title) })}
                    />
                  </label>
                  <button onClick={event => inspect(task, event)} aria-expanded={onInspect ? undefined : expanded}>
                    {taskBoardSchedule(task).replace(', ', ' ')}
                  </button>
                  <span title={task.owner_name || ''}>{task.owner_name || '—'}</span>
                  {/* настоящая ссылка: меню браузера «Открыть в новой вкладке», Cmd/Ctrl-щелчок и средняя кнопка */}
                  {pathForTask(task) ? (
                    <a
                      className="tc-task-object"
                      href={pathForTask(task)}
                      data-deal={task.deal_id || undefined}
                      onClick={event => {
                        if (!plainClick(event)) return;
                        event.preventDefault();
                        openTarget(task);
                      }}
                    >
                      {task.deal_name || task.company_name || task.contact_name || '—'}
                    </a>
                  ) : (
                    <button className="tc-task-object" disabled>
                      {task.deal_name || task.company_name || task.contact_name || '—'}
                    </button>
                  )}
                  <button onClick={event => inspect(task, event)}>
                    <span className="tc-task-kind-icon">
                      {task.task_type === 'Встреча' ? '▣' : task.task_type === 'Письмо' ? '✉' : '◔'}
                    </span>{' '}
                    {tr(task.task_type || 'Связаться')}
                  </button>
                  <button
                    className="tc-task-title"
                    onClick={event => inspect(task, event)}
                    title={plainText(task.title)}
                  >
                    {!!task.important && (
                      <Important
                        className="task-important-star"
                        size="xs"
                        fill="currentColor"
                        aria-label={tr('Важная')}
                      />
                    )}
                    <RichLine className="tc-task-title-text" text={task.title || '—'} />
                    <ChecklistBadge {...counts} />
                  </button>
                  <span title={task.completion_result || ''}>{task.completion_result || ''}</span>
                  {/* быстрые действия по щелчку: выполнить, перенести, панель сделки; у пинга — «Пинганул».
                      У раскрытой задачи на их месте «×» блока */}
                  <span className="tc-task-actions">
                    {expanded && <BlockClose onClose={close} />}
                    {api && !expanded && (
                      <TaskQuickActions
                        task={task}
                        api={api}
                        onChanged={onQuickChanged}
                        onError={onError}
                        onOpenDeal={onQuickDeal}
                      />
                    )}
                  </span>
                </div>
                {expanded && (
                  <div className="tc-task-inline">
                    <TaskInlineBlock
                      task={task}
                      {...blockProps(block, task)}
                      onClose={close}
                      onCounts={next => setLiveCounts(current => ({ ...current, [task.id]: next }))}
                    />
                  </div>
                )}
              </Fragment>
            );
          })}
          {tasks.length > 0 && <MoreRows shown={tasks.length} total={total} loading={loading} onMore={onMore} />}
          {!tasks.length && (
            <div className="tc-task-empty">
              {quickActive || emptyHints.length ? (
                <>
                  {quickActive ? tr('По выбранным фильтрам задач нет') : tr('Здесь задач нет')}
                  {emptyHints.length > 0 && (
                    <div className="task-empty-hints">
                      {emptyHints.map(h => (
                        <button
                          type="button"
                          key={h.state}
                          className="task-quick-reset btn btn-ghost"
                          onClick={() => setState(h.state)}
                        >
                          {tr('Показать')} {h.label}: {h.count}
                        </button>
                      ))}
                    </div>
                  )}
                  {quickActive && (
                    <button
                      type="button"
                      className="task-quick-reset btn btn-ghost"
                      onClick={() => {
                        onFilter?.(myTaskFilter(currentUserId));
                        setState('open');
                      }}
                    >
                      {tr('Сбросить фильтры')}
                    </button>
                  )}
                </>
              ) : (
                tr('Задач нет')
              )}
            </div>
          )}
        </div>
      </div>
      {newTabMenuElement}
    </div>
  );
}
