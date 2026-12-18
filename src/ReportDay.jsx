import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { t as tr, intlLocale } from './i18n.js';
import { RichLine } from './RichText.jsx';
import { eventText } from './event-text.js';
import { parseStamp } from './deal-feed.js';
import { can, canCallService, mayRescheduleTask, ownerChoices } from './access.js';
import { taskTypes, taskTextOk } from './task-types.js';
import { addWorkdays } from './quick-tasks.js';
import { usePingDays } from './ping-days.js';
import DueTimePicker from './DueTimePicker.jsx';
import DateField from './DateField.jsx';
import { PickMenu } from './PickMenu.jsx';
import { Call, Check, Close, Add, People, Important, ChevronLeft, ChevronRight } from './icons.jsx';
import { pathForDeal, pathForEntity } from './route.js';
import DealLink, { plainClick } from './DealLink.jsx';
import { CallButton, firstPhone } from './MobileParts.jsx';
import { CallLink } from './CommsActions.jsx';
import './report-day.css';

// today CRM: «Мой день» — рабочая панель менеджера . Слева очередь дел вкладками-счётчиками, справа итог, часы дня и завтра.
// Руководитель открывает свой день, выбирает «Чей день» и видит экран сотрудника таким, каким его видит сотрудник;
// вкладка «Команда» — таблица по всем. Сервер — server/report-day.js (computeDay, computeTeam).
const nf = new Intl.NumberFormat(intlLocale());
const DAY = 86400000;
const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromKey = key => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const timeOf = d => d.toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' });
const when = (value, allDay) => {
  const d = new Date(value),
    now = new Date(),
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(),
    day = Math.floor((d.getTime() - start) / DAY);
  const time = allDay ? tr('весь день') : timeOf(d);
  if (day === 0) return time;
  if (day === -1) return tr('вчера, {0}', { 0: time });
  if (day === 1) return tr('завтра, {0}', { 0: time });
  return `${d.toLocaleDateString(intlLocale(), { day: 'numeric', month: 'short' })}, ${time}`;
};
// время из базы — UTC без «Z» (CURRENT_TIMESTAMP), parseStamp читает его правильно
const ago = value => {
  const min = Math.max(0, Math.round((Date.now() - parseStamp(value).getTime()) / 60000));
  if (min < 60) return tr('{0} мин назад', { 0: min });
  const h = Math.round(min / 60);
  if (h < 24) return tr('{0} ч назад', { 0: h });
  return tr('{0} дн назад', { 0: Math.round(h / 24) });
};
const capital = text => text.charAt(0).toUpperCase() + text.slice(1);
const periodTitle = period => {
  if (!period) return '';
  const from = fromKey(period.from),
    to = fromKey(period.to);
  if (period.kind === 'month')
    return capital(from.toLocaleDateString(intlLocale(), { month: 'long', year: 'numeric' }));
  if (period.kind === 'range' && period.from === period.to) return periodTitle({ ...period, kind: 'day' });
  if (period.kind === 'week' || period.kind === 'range')
    return `${from.toLocaleDateString(intlLocale(), { day: 'numeric', month: 'short' })} — ${to.toLocaleDateString(
      intlLocale(),
      { day: 'numeric', month: 'short' },
    )}`;
  // день другого года — с годом: «понедельник, 3 марта 2025 г.»
  const year = from.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {};
  return capital(from.toLocaleDateString(intlLocale(), { weekday: 'long', day: 'numeric', month: 'long', ...year }));
};
// подпись плана периода: «На сегодня», «На неделю», «На месяц», «На период»
const planLabel = period =>
  period === 'week'
    ? tr('На неделю')
    : period === 'month'
      ? tr('На месяц')
      : period === 'range'
        ? tr('На период')
        : tr('На сегодня');
// сдвиг выбранной даты на период назад или вперёд
const shift = (key, period, step) => {
  const d = fromKey(key);
  if (period === 'month') d.setMonth(d.getMonth() + step, 1);
  else d.setDate(d.getDate() + step * (period === 'week' ? 7 : 1));
  return dayKey(d);
};
const at10 = days => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(10, 0, 0, 0);
  return d;
};
// срок из окна срока: без времени — весь день (до 23:59), как в карточке сделки
const dueOf = (date, time) => {
  const local = fromKey(date);
  if (!time) local.setHours(23, 59, 0, 0);
  else {
    const [h, min] = time.split(':').map(Number);
    local.setHours(h, min, 0, 0);
  }
  return local;
};
const endOfToday = () => {
  const d = new Date();
  d.setHours(23, 59, 0, 0);
  return d;
};
// главная беда сотрудника — для «Чей день» и строки «Внимание»
// now — смотрим сегодняшний день; у другого дня и периода — «без действий за период»
const trouble = (row, now = true) =>
  row.overdue > 0
    ? tr('{0} просрочено', { 0: nf.format(row.overdue) })
    : row.no_task > 0
      ? tr('{0} без задач', { 0: nf.format(row.no_task) })
      : !row.actions
        ? now
          ? tr('сегодня без действий')
          : tr('без действий за период')
        : '';

// новая задача: тип, срок, исполнитель, текст; «Поставить» и ✕ — отменить
function TaskComposer({ auth, users, ownerId, title, busy, onSubmit, onCancel, submitLabel }) {
  const [draft, setDraft] = useState(() => ({
    type: 'Связаться',
    date: dayKey(at10(1)),
    time: '10:00',
    owner: String(ownerId || auth.id),
    text: title || '',
  }));
  const people = ownerChoices(auth, users, ownerId).map(u => ({ value: String(u.id), label: u.name }));
  const ok = taskTextOk(draft.text, draft.type) && !!draft.date;
  return (
    <form
      className="rd-composer"
      onSubmit={event => {
        event.preventDefault();
        if (!ok || busy) return;
        onSubmit({
          title: draft.text.trim(),
          task_type: draft.type,
          owner_id: Number(draft.owner) || undefined,
          due_at: dueOf(draft.date, draft.time).toISOString(),
          all_day: !draft.time,
        });
      }}
    >
      <div className="rd-composer-row">
        <PickMenu
          label={tr('Тип')}
          value={draft.type}
          options={taskTypes.map(type => ({ value: type, label: tr(type) }))}
          onChange={type => setDraft(d => ({ ...d, type }))}
          placement="auto"
        />
        <DueTimePicker
          date={draft.date}
          time={draft.time}
          taskType={draft.type}
          size="sm"
          placement="auto"
          onChange={({ date, time }) => setDraft(d => ({ ...d, date, time }))}
        />
        {people.length > 1 && (
          <PickMenu
            label={tr('Исполнитель')}
            value={draft.owner}
            options={people}
            onChange={owner => setDraft(d => ({ ...d, owner }))}
            placement="auto"
          />
        )}
      </div>
      <div className="rd-composer-row">
        <input
          className="field rd-composer-text"
          value={draft.text}
          placeholder={tr('Что сделать')}
          aria-label={tr('Текст задачи')}
          maxLength={500}
          autoFocus
          onChange={event => setDraft(d => ({ ...d, text: event.target.value }))}
        />
        <button className="btn btn-sm btn-primary" disabled={!ok || busy}>
          {submitLabel || tr('Поставить')}
        </button>
        <button
          type="button"
          className="btn btn-sm btn-icon"
          aria-label={tr('Отменить новую задачу')}
          title={tr('Отменить новую задачу')}
          onClick={onCancel}
        >
          <Close size="sm" />
        </button>
      </div>
    </form>
  );
}

// «Выполнить»: результат и следующий шаг по сделке. У сделки есть другая открытая задача — показываем её срок
// и следующий шаг не спрашиваем. Следующая задача — исполнителю выполненной
function CompletePanel({ task, auth, users, api, onDone, onCancel, onError }) {
  const pingDays = usePingDays();
  const [result, setResult] = useState(''),
    [custom, setCustom] = useState(false),
    [busy, setBusy] = useState(false);
  const canCreate = can(auth, 'tasks.create') && !!task.deal_id;
  const run = async next => {
    if (busy) return;
    setBusy(true);
    try {
      await api('/tasks/' + task.id, { method: 'PATCH', body: { completed: true, result: result.trim() } });
      if (next)
        await api('/tasks', {
          method: 'POST',
          body: { deal_id: task.deal_id, owner_id: task.owner_id, all_day: false, ...next },
        });
      onDone();
    } catch (error) {
      onError(error);
      setBusy(false);
    }
  };
  const step = due => ({
    title: task.deal_name || task.title || '',
    task_type: 'Связаться',
    due_at: due.toISOString(),
  });
  const askNext = canCreate && !task.deal_next_due;
  return (
    <div className="rd-complete">
      <input
        className="field"
        value={result}
        placeholder={tr('Результат: что получилось')}
        aria-label={tr('Результат задачи')}
        maxLength={5000}
        autoFocus
        onChange={event => setResult(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape') onCancel();
          if (event.key === 'Enter' && !askNext) run(null);
        }}
      />
      {task.deal_id && task.deal_next_due && (
        <p className="rep-muted">{tr('У сделки уже есть задача: {0}', { 0: when(task.deal_next_due, false) })}</p>
      )}
      {askNext && !custom && (
        <>
          <p className="rd-complete-ask">{tr('Следующий шаг по «{0}»', { 0: task.deal_name })}</p>
          <div className="rd-complete-steps">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => run(step(at10(1)))}>
              {tr('Связаться завтра')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => run(step(addWorkdays(new Date(), pingDays)))}
            >
              {tr('Через {0} р. д.', { 0: pingDays })}
            </button>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => run(step(at10(7)))}>
              {tr('Через неделю')}
            </button>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setCustom(true)}>
              {tr('Своя задача…')}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => run(null)}>
              {tr('Без следующего шага')}
            </button>
          </div>
        </>
      )}
      {askNext && custom && (
        <TaskComposer
          auth={auth}
          users={users}
          ownerId={task.owner_id}
          title={task.deal_name || ''}
          busy={busy}
          submitLabel={tr('Выполнить и поставить')}
          onSubmit={body => run(body)}
          onCancel={() => setCustom(false)}
        />
      )}
      {!askNext && (
        <div className="rd-complete-steps">
          <button type="button" className="btn btn-sm btn-success" disabled={busy} onClick={() => run(null)}>
            {tr('Готово')}
          </button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onCancel}>
            {tr('Отмена')}
          </button>
        </div>
      )}
      {askNext && !custom && (
        <button type="button" className="btn btn-sm btn-ghost rd-complete-cancel" onClick={onCancel}>
          {tr('Отмена')}
        </button>
      )}
    </div>
  );
}

// «Фамилия Имя Отчество» в узкой колонке — без отчества, полное имя в подсказке
const shortName = name => {
  const words = String(name || '')
    .trim()
    .split(/\s+/);
  return words.length === 3 ? words.slice(0, 2).join(' ') : String(name || '');
};
// щелчок по строке: не по кнопке, ссылке в тексте и не при выделении текста
const rowClick = (event, open) => {
  if (event.target.closest('button, a, input, textarea, .rd-actions')) return;
  if (String(window.getSelection?.() || '')) return;
  open();
};
// ↑ и ↓ на названии сделки ведут к соседней строке отчёта, Enter открывает её быстрое окно
const rowKeys = event => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const all = [...document.querySelectorAll('.rd-client')];
  const next = all[all.indexOf(event.currentTarget) + (event.key === 'ArrowDown' ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  next.focus();
};
// ссылка с адресом сделки: Cmd-щелчок и средняя кнопка открывают сделку в новой вкладке, обычный щелчок — быстрое окно

// строка задачи — колонки «срок · тип · сделка · имя · задача · действия»: клиент —
// название сделки, как на доске, юрлицо — в подсказке; щелчок по строке открывает быстрое окно сделки
// doneAt — вкладка «Сделано»: вместо срока время выполнения
function TaskItem({ task, late, ctx, open, onOpen, doneAt = false }) {
  const { auth, onDeal, onEntity } = ctx;
  // выполненная задача — в плане прошедшего дня: отметка вместо действий
  const done = !!task.completed_at;
  const canDone = !done && can(auth, 'tasks.edit'),
    canMove = canDone && mayRescheduleTask(auth, task),
    quick = !!(task.deal_id && ctx.onQuickDeal);
  const shown = !!(task.deal_id && ctx.quickDealId === task.deal_id);
  // строка открывает: у сделки — быстрое окно (повторно — закрывает) или страницу сделки; у контакта и компании — карточку
  const openRow = task.deal_id
    ? () =>
        quick
          ? ctx.onQuickDeal(shown ? null : task.deal_id, late ? 'overdue' : 'all', task.id, false)
          : onDeal(task.deal_id)
    : task.contact_id
      ? () => onEntity?.('contact', task.contact_id)
      : task.company_id
        ? () => onEntity?.('company', task.company_id)
        : null;
  // настоящий адрес и у контакта с компанией: «Открыть в новой вкладке» работает у любой строки
  const taskHref = task.deal_id
    ? pathForDeal(task.deal_id)
    : task.contact_id
      ? pathForEntity('contact', task.contact_id)
      : task.company_id
        ? pathForEntity('company', task.company_id)
        : undefined;
  const client = task.deal_id ? task.deal_name : task.contact_id ? task.contact_name : task.company_name;
  const person = task.deal_id ? task.deal_contact_name : null;
  const [moving, setMoving] = useState(false);
  const tomorrow = async () => {
    if (moving) return;
    setMoving(true);
    try {
      await ctx.api('/tasks/' + task.id, {
        method: 'PATCH',
        body: { due_at: at10(1).toISOString(), all_day: false, duration_minutes: task.duration_minutes || 0 },
      });
      ctx.reload();
    } catch (error) {
      ctx.onError(error);
      setMoving(false);
    }
  };
  return (
    <li
      className={
        'rd-item' +
        (open || shown ? ' is-open' : '') +
        (done ? ' is-done' : '') +
        (task.important && !done ? ' is-important' : '')
      }
      data-quick-deal={quick || undefined}
    >
      <div
        className={'rd-row rd-task' + (openRow ? ' is-link' : '')}
        onClick={openRow ? e => rowClick(e, openRow) : undefined}
      >
        <span className={'rd-when' + (late && !done ? ' bad' : '') + (done ? ' done' : '')}>
          {done && <Check size="sm" />}
          {doneAt && task.completed_at
            ? when(task.completed_at, false)
            : task.due_at
              ? when(task.due_at, task.all_day)
              : '—'}
        </span>
        <b className="rd-type">
          {!!task.important && (
            <Important className="rd-star" size="xs" fill="currentColor" aria-label={tr('Важная')} />
          )}
          {tr(task.task_type)}
        </b>
        <span className="rd-cut">
          {openRow ? (
            <a
              className="rd-client"
              href={taskHref}
              tabIndex={0}
              title={task.deal_company_name || undefined}
              onKeyDown={event => {
                rowKeys(event);
              }}
              onClick={event => {
                if (!plainClick(event)) return;
                event.preventDefault();
                openRow();
              }}
            >
              {client || '—'}
            </a>
          ) : (
            '—'
          )}
        </span>
        <span className="rd-cut" title={person || undefined}>
          {shortName(person)}
        </span>
        <span className="rd-cut rd-text" title={task.title || undefined}>
          {task.title && task.title !== task.task_type ? <RichLine text={task.title} /> : ''}
        </span>
        <span className="rd-actions">
          {canDone && (
            <button
              type="button"
              className="btn btn-sm"
              aria-expanded={open}
              onClick={() =>
                // у задачи сделки «Выполнить» открывает быстрое окно сделки сразу с полем результата — как со счётчика
                // на доске; задача без сделки — короткая панель здесь же
                quick ? ctx.onQuickDeal(task.deal_id, late ? 'overdue' : 'all', task.id) : onOpen(open ? null : task.id)
              }
            >
              <Check size="sm" />
              {tr('Выполнить')}
            </button>
          )}
          {canMove && (
            <button type="button" className="btn btn-sm btn-ghost" disabled={moving} onClick={tomorrow}>
              {tr('→ Завтра')}
            </button>
          )}
          {/* компьютер: «Позвонить» — когда подключена телефония, меню «Через телефонию» */}
          {!ctx.phone && canCallService(auth) && task.deal_id && firstPhone(task.contact_phone) && (
            <CallLink
              auth={auth}
              dealId={task.deal_id}
              contactId={task.contact_id || null}
              phone={firstPhone(task.contact_phone)}
              className="btn btn-sm btn-icon"
              label={tr('Позвонить: {0}', { 0: person || client })}
              title={tr('Позвонить')}
              onError={ctx.onError}
            >
              <Call size="sm" />
            </CallLink>
          )}
        </span>
        {/* телефон: трубка справа у строки */}
        {ctx.phone && <CallButton phone={task.contact_phone} label={person || client} />}
      </div>
      {open && (
        <CompletePanel
          task={task}
          auth={auth}
          users={ctx.users}
          api={ctx.api}
          onError={ctx.onError}
          onCancel={() => onOpen(null)}
          onDone={() => {
            onOpen(null);
            ctx.reload();
          }}
        />
      )}
    </li>
  );
}

function NoTaskItem({ deal, ctx, ownerId, open, onOpen }) {
  const [busy, setBusy] = useState(false);
  const canCreate = can(ctx.auth, 'tasks.create');
  const shown = ctx.quickDealId === deal.id;
  const openRow = () => (ctx.onQuickDeal ? ctx.onQuickDeal(shown ? null : deal.id, 'all') : ctx.onDeal(deal.id));
  return (
    <li
      className={'rd-item' + (open || ctx.quickDealId === deal.id ? ' is-open' : '')}
      data-quick-deal={ctx.onQuickDeal ? true : undefined}
    >
      {/* щелчок по строке — быстрое окно сделки «Задач нет» с кнопками следующего шага */}
      {/* те же колонки, что у задач: давность · (тип пуст) · сделка · имя · этап · действия */}
      <div className="rd-row rd-task is-link" onClick={event => rowClick(event, openRow)}>
        <span className="rd-when">{ago(deal.updated_at)}</span>
        <span />
        <span className="rd-cut">
          <a
            className="rd-client"
            data-deal={deal.id}
            href={pathForDeal(deal.id)}
            onKeyDown={rowKeys}
            onClick={event => {
              if (!plainClick(event)) return;
              event.preventDefault();
              openRow();
            }}
          >
            {deal.name}
          </a>
        </span>
        <span className="rd-cut" title={deal.contact_name || undefined}>
          {shortName(deal.contact_name)}
        </span>
        <span className="rd-cut rd-muted">{deal.stage}</span>
        {canCreate && (
          <span className="rd-actions">
            <button
              type="button"
              className="btn btn-sm"
              aria-expanded={open}
              onClick={() => (ctx.onQuickDeal ? ctx.onQuickDeal(deal.id, 'all') : onOpen(open ? null : deal.id))}
            >
              <Add size="sm" />
              {tr('задача')}
            </button>
          </span>
        )}
      </div>
      {open && (
        <TaskComposer
          auth={ctx.auth}
          users={ctx.users}
          ownerId={ownerId}
          title={deal.name}
          busy={busy}
          onCancel={() => onOpen(null)}
          onSubmit={async body => {
            setBusy(true);
            try {
              await ctx.api('/tasks', { method: 'POST', body: { deal_id: deal.id, ...body } });
              onOpen(null);
              ctx.reload();
            } catch (error) {
              ctx.onError(error);
              setBusy(false);
            }
          }}
        />
      )}
    </li>
  );
}

const AGES = [
  ['today', () => tr('Сегодня')],
  ['yesterday', () => tr('Вчера')],
  ['week', () => tr('За неделю')],
  ['older', () => tr('Давно')],
];

function Queue({ data, chip: asked, setChip, ctx, period, hour = null, onHour }) {
  const [open, setOpen] = useState(null),
    [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false);
  // день не сегодня (вчера, из календаря) — «План дня»; у прошедшего в нём и выполненные задачи
  const past = !!data.period?.past,
    planDay = period === 'day' && data.period?.from !== dayKey(new Date());
  // слепок прошедшего дня: план, сделано, его действия и чужие изменения в его сделках — без дел
  // «на сейчас» (важные, просрочено, заявки, без задач): к тому дню они не относятся
  const snapshot = past && period === 'day';
  const periodLabel = planDay ? tr('План дня') : past ? tr('План') : planLabel(period);
  const now = [
    ['important', tr('Важные'), data.important.total],
    ['overdue', tr('Просрочено'), data.overdue.total, 'bad'],
    ['requests', tr('Новые заявки'), data.requests.total],
    ['no_task', tr('Без задач'), data.no_task.total],
    ['changes', tr('Изменилось'), data.changes.total],
    // выполненные за период — последней вкладкой
    ['done', tr('Сделано'), data.done?.total ?? 0],
  ];
  // подсказки при наведении
  const tips = {
    done: period === 'day' ? tr('Задачи, выполненные в этот день') : tr('Задачи, выполненные за этот период'),
    actions: tr('Что сотрудник сам сделал в сделках в этот день'),
  };
  const plan = ['today', periodLabel, data.today.total];
  // его действия за день — у прошедшего дня и сегодня (будущий день ещё пуст); щелчок по часу открывает их
  const actions = ['actions', tr('Действия'), data.actions?.total ?? 0];
  const isToday = period === 'day' && !planDay;
  // у другого дня и прошедшего периода план первым, остальное — дела на сейчас, за чертой «Сейчас»
  const chips = snapshot
    ? [plan, now[5], actions, now[4]]
    : planDay || past
      ? [plan, ['sep'], ...now]
      : [...now.slice(0, 2), plan, ...now.slice(2), ...(isToday && data.work ? [actions] : [])];
  // вкладки, которой на этом экране нет (была открыта до перехода на прошедший день), — план
  const chip = chips.some(([k]) => k === asked) ? asked : 'today';
  const key = what => `day.${data.owner?.id}.${what}`;
  const more = (block, drill) =>
    block.total > block.items.length && (
      <li className="rd-more">
        {tr('и ещё {0}', { 0: nf.format(block.total - block.items.length) })}
        {drill && !ctx.phone && (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => ctx.onDrill(key(drill))}>
            {tr('Все сделки списком')}
          </button>
        )}
      </li>
    );
  const tasks = (items, late, doneAt = false) =>
    items.map(task => (
      <TaskItem
        key={task.id}
        task={task}
        late={late}
        ctx={ctx}
        open={open === task.id}
        onOpen={setOpen}
        doneAt={doneAt}
      />
    ));
  // «Перенести все на сегодня» — срок меняет администратор или сам исполнитель (mayRescheduleTask)
  const canBulk =
    can(ctx.auth, 'tasks.edit') &&
    data.overdue.ids?.length > 0 &&
    mayRescheduleTask(ctx.auth, { owner_id: data.owner?.id });
  const moveAll = async () => {
    setBusy(true);
    try {
      await ctx.api('/tasks/bulk', {
        method: 'POST',
        body: { ids: data.overdue.ids, action: 'date', due_at: endOfToday().toISOString(), all_day: true },
      });
      setConfirm(false);
      ctx.reload();
    } catch (error) {
      ctx.onError(error);
    } finally {
      setBusy(false);
    }
  };
  const empty = text => <p className="rep-muted rd-empty">{text}</p>;
  let body;
  if (chip === 'important')
    body = data.important.total ? (
      <ul className="rd-list">
        {tasks(data.important.items, false)}
        {more(data.important)}
      </ul>
    ) : (
      empty(tr('Важных задач нет.'))
    );
  else if (chip === 'overdue')
    body = data.overdue.total ? (
      <>
        {canBulk && (
          <div className="rd-bulk">
            {confirm ? (
              <>
                <span>
                  {tr('Перенести просроченные ({0}) на сегодня, весь день?', { 0: nf.format(data.overdue.ids.length) })}
                </span>
                <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={moveAll}>
                  {tr('Перенести')}
                </button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirm(false)}>
                  {tr('Отмена')}
                </button>
              </>
            ) : (
              <button type="button" className="btn btn-sm" onClick={() => setConfirm(true)}>
                {tr('Перенести все {0} на сегодня', { 0: nf.format(data.overdue.ids.length) })}
              </button>
            )}
          </div>
        )}
        {AGES.map(([age, label]) => {
          const items = data.overdue.items.filter(task => task.age === age);
          if (!data.overdue.buckets[age]) return null;
          return (
            <div key={age} className="rd-group">
              <h3>
                {label()} <span className="rep-muted">{nf.format(data.overdue.buckets[age])}</span>
              </h3>
              <ul className="rd-list">{tasks(items, true)}</ul>
            </div>
          );
        })}
        <ul className="rd-list">{more(data.overdue, 'overdue')}</ul>
      </>
    ) : (
      empty(tr('Просроченных задач нет.'))
    );
  else if (chip === 'today')
    body = data.today.total ? (
      <ul className="rd-list">
        {tasks(data.today.items, past)}
        {more(data.today, period === 'day' ? 'today' : null)}
      </ul>
    ) : (
      empty(
        past
          ? tr('В этот день задач не было.')
          : planDay
            ? tr('На этот день задач нет.')
            : tr('Открытых задач на этот период больше нет.'),
      )
    );
  else if (chip === 'done')
    body = data.done?.total ? (
      <ul className="rd-list">
        {tasks(data.done.items, false, true)}
        {more(data.done)}
      </ul>
    ) : (
      empty(tr('Выполненных задач за этот период нет.'))
    );
  else if (chip === 'actions') {
    // час из «Работы по часам»; часы московские
    const inHour = a => hour == null || (parseStamp(a.created_at).getUTCHours() + 3) % 24 === hour;
    const items = (data.actions?.items || []).filter(inHour);
    body = data.actions?.total ? (
      <>
        {hour != null && (
          <p className="rep-muted rd-note rd-hour-note">
            {tr('Действия с {0} до {1}', { 0: `${pad(hour)}:00`, 1: `${pad((hour + 1) % 24)}:00` })}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => onHour?.(null)}>
              {tr('Все за день')}
            </button>
          </p>
        )}
        <ul className="rd-list">
          {items.map(a => (
            <li key={a.id} className="rd-item">
              <div className="rd-row">
                <span className="rd-when">{timeOf(parseStamp(a.created_at))}</span>
                <span className="rd-what">
                  {eventText(a.event)}
                  {a.deal_name && (
                    <DealLink id={a.deal_id} className="rd-link" onOpen={ctx.onDeal}>
                      {a.deal_name}
                    </DealLink>
                  )}
                </span>
              </div>
            </li>
          ))}
          {hour == null && more(data.actions)}
        </ul>
        {hour != null && items.length === 0 && empty(tr('В этот час действий в видимых вам сделках нет.'))}
      </>
    ) : (
      empty(tr('В этот день действий в сделках не было.'))
    );
  } else if (chip === 'requests')
    body = data.requests.total ? (
      <ul className="rd-list">
        {data.requests.items.map(r => (
          <li key={r.id} className="rd-item">
            <button
              type="button"
              className="rd-row rd-row-button"
              onClick={() => ctx.onOpenInbox?.(r.pipeline_id, r.id)}
            >
              <span className="rd-when">{ago(r.created_at)}</span>
              <span className="rd-what">
                <b>{r.title}</b>
                {[r.contact_name, r.company_name, r.source].filter(Boolean).length > 0 &&
                  ` · ${[r.contact_name, r.company_name, r.source].filter(Boolean).join(', ')}`}
              </span>
              <small className="rd-muted">{r.pipeline}</small>
            </button>
          </li>
        ))}
        {more(data.requests)}
      </ul>
    ) : (
      empty(tr('Новых заявок нет.'))
    );
  else if (chip === 'no_task')
    body = data.no_task.total ? (
      <>
        <p className="rep-muted rd-note">
          {tr('Открытые сделки без следующего шага; дольше всех без движения — сверху')}
        </p>
        <ul className="rd-list">
          {data.no_task.items.map(deal => (
            <NoTaskItem
              key={deal.id}
              deal={deal}
              ctx={ctx}
              ownerId={data.owner?.id}
              open={open === 'deal' + deal.id}
              onOpen={id => setOpen(id == null ? null : 'deal' + id)}
            />
          ))}
          {more(data.no_task, 'no_task')}
        </ul>
      </>
    ) : (
      empty(tr('У всех открытых сделок есть задача.'))
    );
  else
    body = data.changes.total ? (
      <>
        <p className="rep-muted rd-note">
          {data.changes.span === 'period'
            ? tr('Что за период в этих сделках сделали другие люди и автоматика')
            : tr('Что за сутки в этих сделках сделали другие люди и автоматика')}
        </p>
        <ul className="rd-list">
          {data.changes.items.map(c => (
            <li key={c.id} className="rd-item">
              <div className="rd-row">
                <span className="rd-when">{snapshot ? timeOf(parseStamp(c.created_at)) : ago(c.created_at)}</span>
                <span className="rd-what">
                  <b>{c.author || tr('Система')}</b> · {eventText(c.event)}
                  <DealLink id={c.deal_id} className="rd-link" onOpen={ctx.onDeal}>
                    {c.deal_name}
                  </DealLink>
                </span>
              </div>
            </li>
          ))}
          {more(data.changes, 'changes')}
        </ul>
      </>
    ) : (
      empty(
        data.changes.span === 'period'
          ? tr('За период в этих сделках чужих изменений не было.')
          : tr('За сутки в этих сделках чужих изменений не было.'),
      )
    );
  return (
    <section className="rd-queue rep-panel">
      <div className="rd-chips" role="tablist" aria-label={tr('Очередь дел')}>
        {chips.map(([k, label, n, tone]) =>
          k === 'sep' ? (
            <span key="sep" className="rd-chips-sep">
              {tr('Сейчас')}:
            </span>
          ) : (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={chip === k}
              className={
                'btn btn-sm rd-chip' +
                (chip === k ? ' btn-primary' : '') +
                (tips[k] ? ' has-tip tip-below tip-end' : '')
              }
              data-tip={tips[k]}
              onClick={() => {
                setChip(k);
                setOpen(null);
              }}
            >
              {label}
              <b className={'btn-count' + (tone === 'bad' && n > 0 ? ' rd-count-bad' : '')}>{nf.format(n)}</b>
            </button>
          ),
        )}
      </div>
      <div className="rd-scroll">{body}</div>
    </section>
  );
}

function Timeline({ data, onPickDay }) {
  const line = data.timeline;
  if (line.kind === 'days') {
    const top = Math.max(1, ...line.days.map(d => d.done + d.open));
    return (
      <section className="rep-panel rd-side-block">
        <h2>{tr('По дням')}</h2>
        <ul className="rd-days">
          {line.days.map(d => (
            <li key={d.day}>
              <button type="button" className="rd-day" onClick={() => onPickDay(d.day)} title={tr('Открыть день')}>
                <span className="rd-day-name">
                  {/* «Вт, 1 дек.» — с месяцем: у своих дат и месяца дни из разных месяцев */}
                  {fromKey(d.day).toLocaleDateString(intlLocale(), {
                    weekday: 'short',
                    day: 'numeric',
                    month: 'short',
                  })}
                </span>
                <span className="rd-bar">
                  <i className="rd-bar-done" style={{ width: `${(d.done / top) * 100}%` }} />
                  <i className="rd-bar-open" style={{ width: `${(d.open / top) * 100}%` }} />
                </span>
                <span className="rd-muted">
                  {nf.format(d.done)}/{nf.format(d.done + d.open)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    );
  }
  const byHour = new Map();
  for (const task of line.items) {
    const h = new Date(task.due_at).getHours();
    byHour.set(h, [...(byHour.get(h) || []), task]);
  }
  // только часы с задачами и нынешний час
  const nowHour = new Date().getHours(),
    isToday = data.period?.from === dayKey(new Date());
  const rows = [...new Set([...byHour.keys(), ...(isToday ? [nowHour] : [])])].sort((a, b) => a - b);
  return (
    <section className="rep-panel rd-side-block">
      <h2>{isToday ? tr('Сегодня по часам') : tr('День по часам')}</h2>
      {byHour.size === 0 && <p className="rep-muted">{tr('Задач со временем нет.')}</p>}
      {byHour.size > 0 && (
        <ul className="rd-hours">
          {rows.map(h => (
            <li key={h} className={isToday && h === nowHour ? 'is-now' : ''}>
              <span className="rd-hour">{isToday && h === nowHour ? tr('сейчас') : `${pad(h)}:00`}</span>
              <span className="rd-hour-tasks">
                {(byHour.get(h) || []).map(task => (
                  <span key={task.id} className={'rd-slot' + (task.done ? ' is-done' : '')} title={task.title || ''}>
                    {timeOf(new Date(task.due_at))} {tr(task.task_type)}
                    {task.deal_name ? ` · ${task.deal_name}` : ''}
                  </span>
                ))}
              </span>
            </li>
          ))}
        </ul>
      )}
      {line.untimed > 0 && <p className="rep-muted">{tr('Без времени: {0}', { 0: nf.format(line.untimed) })}</p>}
    </section>
  );
}

// работа по часам (слепок дня): первое и последнее действие и действия в каждом часе от первого
// до последнего — видно и начало дня, и перерывы. Часы — московские, как в отчётах
function WorkHours({ work, hour, onHour }) {
  const used = work.hours.flatMap((n, h) => (n ? [h] : []));
  const top = Math.max(1, ...work.hours);
  return (
    <section className="rep-panel rd-side-block">
      <h2>{tr('Работа по часам')}</h2>
      {used.length === 0 ? (
        <p className="rep-muted">{tr('Действий в сделках не было.')}</p>
      ) : (
        <>
          <p className="rd-work-edge">
            {tr('Первое действие: {0}', { 0: timeOf(new Date(work.first)) })}
            {' · '}
            {tr('последнее: {0}', { 0: timeOf(new Date(work.last)) })}
          </p>
          <ul className="rd-work">
            {Array.from({ length: used.at(-1) - used[0] + 1 }, (_, i) => used[0] + i).map(h => (
              <li key={h}>
                <button
                  type="button"
                  className={'rd-work-row' + (hour === h ? ' is-on' : '')}
                  aria-pressed={hour === h}
                  aria-label={tr('Действия с {0} до {1}', { 0: `${pad(h)}:00`, 1: `${pad((h + 1) % 24)}:00` })}
                  disabled={!work.hours[h]}
                  onClick={() => onHour(hour === h ? null : h)}
                >
                  <span className="rd-muted">{pad(h)}:00</span>
                  <span className="rd-bar">
                    <i className="rd-bar-done" style={{ width: `${(work.hours[h] / top) * 100}%` }} />
                  </span>
                  <span className="rd-muted">{nf.format(work.hours[h])}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Side({ data, period, onPickDay, ctx, hour, onHour }) {
  const s = data.summary;
  const nextTitle =
    period === 'week' ? tr('Следующая неделя') : period === 'month' ? tr('Следующий месяц') : tr('Завтра');
  return (
    <aside className="rd-side">
      <section className="rep-panel rd-side-block">
        <h2>{period === 'day' ? tr('Итог дня') : tr('Итог периода')}</h2>
        <div className="rd-sum">
          <div>
            <b>{nf.format(s.done)}</b>
            <span>{tr('выполнено')}</span>
          </div>
          <div>
            <b>{nf.format(s.left)}</b>
            <span>{data.period?.past ? tr('не выполнено') : tr('осталось')}</span>
          </div>
          <div>
            <b>{nf.format(s.actions)}</b>
            <span>{tr('действий в сделках')}</span>
          </div>
        </div>
        {s.yesterday != null && (
          <p className="rep-muted">{tr('Вчера к этому часу выполнено: {0}', { 0: nf.format(s.yesterday) })}</p>
        )}
      </section>
      {period === 'day' && data.work && data.period?.from <= dayKey(new Date()) && (
        <WorkHours work={data.work} hour={hour} onHour={onHour} />
      )}
      <Timeline data={data} onPickDay={onPickDay} />
      {!data.period?.past && period !== 'range' && (
        <section className="rep-panel rd-side-block">
          <h2>
            {nextTitle} <span className="rep-muted">{nf.format(data.next.total)}</span>
          </h2>
          {data.next.total ? (
            <ul className="rd-next">
              {data.next.items.slice(0, 8).map(task => (
                <li key={task.id}>
                  <span className="rd-when">{when(task.due_at, task.all_day)}</span>
                  <span className="rd-what">
                    {tr(task.task_type)}
                    {task.deal_name && (
                      <DealLink id={task.deal_id} className="rd-link" onOpen={ctx.onDeal}>
                        {task.deal_name}
                      </DealLink>
                    )}
                  </span>
                </li>
              ))}
              {data.next.total > 8 && (
                <li className="rep-muted">{tr('и ещё {0}', { 0: nf.format(data.next.total - 8) })}</li>
              )}
            </ul>
          ) : (
            <p className="rep-muted">{tr('Задач пока нет.')}</p>
          )}
        </section>
      )}
    </aside>
  );
}

// «Команда»: последнее действие, действия по часам, выполнено из запланированного, просрочено, на сегодня, без задач
function TeamTable({ team, period, onOpen }) {
  if (!team) return <p className="rep-muted rep-pad">{tr('Загружаем отчёт…')}</p>;
  const top = Math.max(1, ...team.rows.flatMap(r => r.hours.slice(8, 21)));
  const now = team.period?.kind === 'day' && team.period.from === dayKey(new Date());
  const attention = team.rows.filter(r => trouble(r, now));
  return (
    <section className="rep-panel rd-team">
      {attention.length > 0 && (
        <p className="rd-attention">
          <b>{tr('Внимание')}:</b> {attention.map(r => `${r.name} — ${trouble(r, now)}`).join('; ')}
        </p>
      )}
      <div className="rd-team-wrap">
        <table className="rd-team-table">
          <thead>
            <tr>
              <th>{tr('Сотрудник')}</th>
              <th>{tr('Последнее действие')}</th>
              <th>{tr('Действия по часам')}</th>
              <th>{tr('Выполнено')}</th>
              <th>{tr('Просрочено')}</th>
              <th>{team.period?.past ? tr('План') : planLabel(period)}</th>
              <th>{tr('Без задач')}</th>
            </tr>
          </thead>
          <tbody>
            {team.rows.map(r => (
              <tr
                key={r.id}
                tabIndex={0}
                onClick={() => onOpen(r.id)}
                onKeyDown={e => e.key === 'Enter' && onOpen(r.id)}
              >
                <td>
                  <b>{r.name}</b>
                </td>
                <td className="rd-team-last">
                  {r.last ? (
                    <>
                      <span className="rep-muted">{ago(r.last.created_at)}</span> {eventText(r.last.event)}
                      {r.last.deal_name ? ` · ${r.last.deal_name}` : ''}
                    </>
                  ) : (
                    <span className="rep-muted">—</span>
                  )}
                </td>
                <td>
                  <span
                    className="rd-spark"
                    title={
                      period === 'day'
                        ? tr('Действий за день: {0}', { 0: nf.format(r.actions) })
                        : tr('Действий за период: {0}', { 0: nf.format(r.actions) })
                    }
                  >
                    {r.hours.slice(8, 21).map((n, i) => (
                      <i
                        key={i}
                        style={{ height: `${Math.max(n ? 15 : 4, (n / top) * 100)}%` }}
                        className={n ? 'on' : ''}
                      />
                    ))}
                  </span>
                </td>
                <td>
                  {nf.format(r.done)}/{nf.format(r.done + r.today)}
                </td>
                <td className={r.overdue ? 'bad' : ''}>{nf.format(r.overdue)}</td>
                <td>{nf.format(r.today)}</td>
                <td>{nf.format(r.no_task)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// период из сохранённого отчёта: относительный («yesterday», «today», «week», «month») или свои даты from — to
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
function savedSpan(saved) {
  const p = saved?.period;
  if (p === 'week' || p === 'month') return { period: p, date: '', dateTo: '', custom: false };
  if (p === 'yesterday')
    return { period: 'day', date: shift(dayKey(new Date()), 'day', -1), dateTo: '', custom: false };
  if (p === 'custom' && DAY_KEY_RE.test(saved.from || '') && DAY_KEY_RE.test(saved.to || '')) {
    const [from, to] = saved.from <= saved.to ? [saved.from, saved.to] : [saved.to, saved.from];
    return from === to
      ? { period: 'day', date: from === dayKey(new Date()) ? '' : from, dateTo: '', custom: true }
      : { period: 'range', date: from, dateTo: to, custom: true };
  }
  return { period: 'day', date: '', dateTo: '', custom: false };
}

export default function DayTab({
  pipelinePick,
  api,
  auth,
  users,
  pipelineIds,
  onDeal,
  onEntity,
  onDrill,
  onOpenInbox,
  onError,
  // быстрое окно сделки, как у счётчика задач на доске; нет — на телефоне и без прав
  onQuickDeal,
  // сделка, открытая в быстром окне: её строки подсвечены
  quickDealId = null,
  // ревизия сделок из оболочки: быстрое окно что-то поменяло — день перечитывается
  revision = 0,
  // телефон (MobileDay.jsx): только свой день и только сегодня — строка итога и очередь дел,
  // без выбора воронок, сотрудника, периода, «Команды», часов и «Завтра»
  phone = false,
  // сохранённый отчёт «Мой день»: вид, сотрудник и период; onState — текущие, для «Сохранить отчёт»
  initial = null,
  onState,
  onStep,
}) {
  const canTeam = !phone && can(auth, 'reports.compare');
  const start = savedSpan(initial);
  const [view, setView] = useState(canTeam && initial?.view === 'team' ? 'team' : 'day'),
    [who, setWho] = useState(canTeam && initial?.who ? String(initial.who) : ''),
    [period, setPeriod] = useState(start.period),
    [date, setDate] = useState(start.date),
    [dateTo, setDateTo] = useState(start.dateTo), // последний день своих дат
    [custom, setCustom] = useState(start.custom), // нажаты «Свои даты»
    [chip, setChip] = useState(null),
    [data, setData] = useState(null),
    [team, setTeam] = useState(null),
    [loading, setLoading] = useState(false),
    [rev, setRev] = useState(0);
  const today = dayKey(new Date()),
    yesterday = shift(today, 'day', -1);
  // какая кнопка периода горит; день не вчера и не сегодня (из «Дней» недели) — тоже «Свои даты»
  const choice =
    custom || period === 'range'
      ? 'custom'
      : period !== 'day'
        ? period
        : !date
          ? 'today'
          : date === yesterday
            ? 'yesterday'
            : 'custom';
  const spanFrom = date || today,
    spanTo = period === 'range' ? dateTo : spanFrom;
  // что сохранит «Сохранить отчёт»: «Вчера», «Сегодня», «Неделя», «Месяц» — относительно дня открытия, свои даты — как есть
  const keep = useEffectEvent(state => onState?.(state));
  useEffect(() => {
    keep({
      view,
      ...(who ? { who } : {}),
      period: choice,
      ...(choice === 'custom' ? { from: spanFrom, to: spanTo } : {}),
    });
  }, [view, who, choice, spanFrom, spanTo]);
  // свои даты: один день — обычный день, иначе период «с — по»
  const setSpan = (a, b) => {
    const [from, to] = a <= b ? [a, b] : [b, a];
    const one = from === to;
    setPeriod(one ? 'day' : 'range');
    setDate(one && from === today ? '' : from);
    setDateTo(one ? '' : to);
    setChip(one && from === today ? null : 'today');
  };
  const pipes = pipelineIds.join(',');
  // период — общий у «Рабочего дня» и «Команды»
  const span = { period, ...(date ? { date } : {}), ...(period === 'range' ? { to: dateTo } : {}) };
  const spanKey = new URLSearchParams(span).toString();
  const q = new URLSearchParams({
    pipeline_ids: pipes,
    ...(who && canTeam ? { owner_id: who } : {}),
    ...span,
  }).toString();
  const fail = useEffectEvent(error => onError(error));
  // «Команда» (список «Чей день» и вкладка) — после дня, не вместе с ним: у человека один тяжёлый запрос
  // (server/heavy-pool.js), второй получил бы 429. «Команда» тяжелее дня (на 200 000 сделок — сотни миллисекунд
  // на Mac): перезапрос — когда сменились воронки или открыли вкладку «Команда», после «Выполнить» — нет
  const teamKey = useRef('');
  const [teamRev, setTeamRev] = useState(0);
  useEffect(() => {
    if (!pipes) return undefined;
    let live = true;
    setLoading(true);
    const key = `${pipes}|${spanKey}|${teamRev}`;
    api('/reports/day?' + q)
      .then(r => {
        if (!live) return null;
        setData(r);
        // первая вкладка — где есть что делать: просрочено, потом важные, потом задачи периода
        setChip(current => current || (r.overdue.total ? 'overdue' : r.important.total ? 'important' : 'today'));
        if (!canTeam || teamKey.current === key) return null;
        return api('/reports/team?' + new URLSearchParams({ pipeline_ids: pipes, ...span })).then(team => {
          if (!live) return;
          teamKey.current = key;
          setTeam(team);
        });
      })
      .catch(error => live && fail(error))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // span входит в q и spanKey
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, q, rev, revision, pipes, canTeam, teamRev, spanKey]);
  const reload = () => setRev(v => v + 1);
  // выбранный час «Работы по часам» — у этого дня и сотрудника; сменился день или сотрудник — час сбрасывается
  const [hourPick, setHourPick] = useState(null);
  const hour = hourPick?.q === q ? hourPick.h : null;
  const pickHour = h => setHourPick(h == null ? null : { q, h });
  const ctx = useMemo(
    () => ({
      api,
      auth,
      users,
      onDeal,
      onEntity,
      onError,
      onOpenInbox,
      onQuickDeal,
      quickDealId,
      reload,
      phone,
      onDrill: key => onDrill?.(key, q),
    }),
    // reload и onDrill зависят только от q
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, auth, users, onDeal, onEntity, onError, onOpenInbox, onQuickDeal, quickDealId, q, phone],
  );
  const scrollTop = useRef(null);
  const openPerson = id => {
    setWho(String(id) === String(auth.id) ? '' : String(id));
    setView('day');
    setChip(null);
    scrollTop.current?.scrollIntoView({ block: 'nearest' });
  };
  const mine = !who || who === String(auth.id);
  // смотрящий — первым; его нет в «Команде» (служебная учётка в настройках отчётов) — свой день всё равно в списке
  const teamRows = team?.rows || [];
  const rows =
    teamRows.length && !teamRows.some(r => String(r.id) === String(auth.id))
      ? [{ id: auth.id, name: auth.name, done: 0, today: 0, overdue: 0, self: true }, ...teamRows]
      : teamRows;
  // выбор сотрудника: поле «Сотрудник: …», в списке поиск по имени и у каждого — выполнено из задач на сегодня и просрочка
  const current = rows.find(r => String(r.id) === (who || String(auth.id)));
  const nameOf = r => (String(r.id) === String(auth.id) ? tr('Мой день') : r.name);
  const people = canTeam && rows.length > 1 && (
    <PickMenu
      field
      className="rd-who-pick"
      label={tr('Чей день')}
      value={who || String(auth.id)}
      placement="down"
      searchMin={6}
      buttonLabel={
        <>
          <People size="sm" />
          <span className="rd-muted">{tr('Сотрудник')}:</span>{' '}
          <b>{current ? nameOf(current) : data?.owner?.name || '—'}</b>
        </>
      }
      options={rows.map(r => ({
        value: String(r.id),
        label: nameOf(r),
        // свой день служебной учётки: цифр «Команды» по нему нет
        note: r.self ? null : (
          <>
            <span title={tr('Выполнено из задач на сегодня')}>
              {nf.format(r.done)}/{nf.format(r.done + r.today)}
            </span>
            {r.overdue > 0 && (
              <b className="rd-person-late" title={tr('Просрочено')}>
                {nf.format(r.overdue)}
              </b>
            )}
          </>
        ),
      }))}
      onChange={openPerson}
    />
  );
  if (phone)
    return (
      <div className="rd rd-phone">
        {!pipes ? (
          <p className="rep-muted rep-pad">{tr('Выберите воронку')}</p>
        ) : !data ? (
          <p className="rep-muted rep-pad">{tr('Загружаем отчёт…')}</p>
        ) : (
          <>
            <p className="rd-phone-sum">
              <span>
                <b>{nf.format(data.summary.done)}</b> {tr('выполнено')}
              </span>
              <span>
                <b>{nf.format(data.summary.left)}</b> {tr('осталось')}
              </span>
              <span>
                <b>{nf.format(data.summary.actions)}</b> {tr('действий в сделках')}
              </span>
            </p>
            <Queue data={data} chip={chip || 'today'} setChip={setChip} ctx={ctx} period="day" />
          </>
        )}
      </div>
    );
  return (
    <div className="rd" ref={scrollTop}>
      <div className="rd-toolbar">
        {pipelinePick}
        {canTeam && (
          <div className="rep-seg btn-group" role="group" aria-label={tr('Вид')}>
            <button type="button" className={'btn' + (view === 'day' ? ' active' : '')} onClick={() => setView('day')}>
              {tr('Рабочий день')}
            </button>
            <button
              type="button"
              className={'btn' + (view === 'team' ? ' active' : '')}
              onClick={() => {
                setView('team');
                setTeamRev(v => v + 1);
              }}
            >
              {tr('Команда')}
            </button>
          </div>
        )}
        {view === 'day' && people}
        {/* период одной группой: вчера, сегодня, неделя, месяц и «Свои даты» с полями «с — по»,
            как в остальных отчётах; один день — одна дата в обоих полях */}
        <div className="rep-seg btn-group rd-period" role="group" aria-label={tr('Период')}>
          {[
            ['yesterday', tr('Вчера')],
            ['today', tr('Сегодня')],
            ['week', tr('Неделя')],
            ['month', tr('Месяц')],
          ].map(([k, label]) => (
            <button
              key={k}
              type="button"
              className={'btn' + (choice === k ? ' active' : '')}
              onClick={() => {
                setCustom(false);
                setPeriod(k === 'week' || k === 'month' ? k : 'day');
                setDate(k === 'yesterday' ? yesterday : '');
                setDateTo('');
                // у сегодняшнего дня вкладку выбирает загрузка (где есть что делать), у остальных — план периода
                setChip(k === 'today' ? null : 'today');
              }}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className={'btn' + (choice === 'custom' ? ' active' : '')}
            onClick={() => {
              setCustom(true);
              // поля начинаются с того, что на экране: выбранный день, неделя или месяц
              if (data?.period) setSpan(data.period.from, data.period.to);
            }}
          >
            {tr('Свои даты')}
          </button>
        </div>
        {choice === 'custom' && (
          <div className="rep-dates">
            <DateField
              value={spanFrom}
              max={spanTo}
              ariaLabel={tr('Период с')}
              onChange={v => v && setSpan(v, spanTo)}
            />
            —
            <DateField
              value={spanTo}
              min={spanFrom}
              ariaLabel={tr('Период по')}
              onChange={v => v && setSpan(spanFrom, v)}
            />
          </div>
        )}
        {loading && <span className="rd-muted">{tr('Считаем…')}</span>}
      </div>
      {/* воронки сняты: строка фильтров остаётся, чтобы отметить снова */}
      {!pipes ? (
        <p className="rep-muted rep-pad">{tr('Выберите воронку')}</p>
      ) : view === 'team' ? (
        <>
          {team?.period && (
            <div className="rd-who">
              <span>{periodTitle(team.period)}</span>
            </div>
          )}
          <TeamTable team={team} period={period} onOpen={openPerson} />
        </>
      ) : !data ? (
        <p className="rep-muted rep-pad">{tr('Загружаем отчёт…')}</p>
      ) : (
        <>
          <div className={'rd-who' + (mine ? '' : ' is-other')}>
            <span>
              {mine ? data.owner?.name : tr('Экран сотрудника: {0}', { 0: data.owner?.name || '—' })}
              {' · '}
              {periodTitle(data.period)}
            </span>
            {/* соседние дни стрелками (слепок дня): листать дни сотрудника без календаря */}
            {period === 'day' && (
              <span className="rd-day-step">
                {[
                  [-1, tr('Предыдущий день'), <ChevronLeft key="l" size="sm" />],
                  [1, tr('Следующий день'), <ChevronRight key="r" size="sm" />],
                ].map(([step, label, icon]) => (
                  <button
                    key={step}
                    type="button"
                    className="btn btn-sm btn-icon has-tip tip-below"
                    aria-label={label}
                    data-tip={label}
                    onClick={() => {
                      const day = shift(spanFrom, 'day', step);
                      setDate(day === today ? '' : day);
                      setChip(day === today ? null : 'today');
                    }}
                  >
                    {icon}
                  </button>
                ))}
              </span>
            )}
            {!mine && (
              <button type="button" className="btn btn-sm" onClick={() => openPerson(auth.id)}>
                {tr('К своему дню')}
              </button>
            )}
          </div>
          <div className="rd-grid">
            <Queue
              data={data}
              chip={chip || 'today'}
              setChip={setChip}
              ctx={ctx}
              period={period}
              hour={hour}
              onHour={pickHour}
            />
            <Side
              data={data}
              period={period}
              ctx={ctx}
              hour={hour}
              onHour={h => {
                pickHour(h);
                if (h != null) setChip('actions');
              }}
              onPickDay={day => {
                // день из «По дням» — переход: «Назад» вернёт прежний период
                onStep?.();
                setPeriod('day');
                setDate(day === today ? '' : day);
                setDateTo('');
              }}
            />
          </div>
        </>
      )}
    </div>
  );
}
