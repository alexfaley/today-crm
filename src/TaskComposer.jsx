import { t } from './i18n.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import DueTimePicker from './DueTimePicker.jsx';
import { ownerDayTasks } from './owner-day-tasks.js';
import { PickMenu } from './PickMenu.jsx';
import { Check, Search } from './icons.jsx';
import { RichInput } from './RichText.jsx';
import './task-composer.css';
import { taskTypes, textOptionalTypes } from './task-types.js';
import ChecklistDraft, { ChecklistButton, useChecklistDraft } from './ChecklistDraft.jsx';
import TaskChecklist from './TaskChecklist.jsx';
import { useDismiss } from './use-dismiss.js';
import { assignable, can, canEditChecklist } from './access.js';

const localDate = value => {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const tomorrow = () => {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(23, 59, 0, 0);
  return localDate(date);
};
// initial (задача из списка или карточки) несёт имена связей: deal_name, contact_name, company_name
export default function TaskComposer({ initial, users, currentUser, onClose, onSave }) {
  const [entity, setEntity] = useState(() =>
    initial?.deal_id
      ? { kind: 'deal', id: initial.deal_id, name: initial.deal_name || t('Сделка #{0}', { 0: initial.deal_id }) }
      : initial?.contact_id
        ? {
            kind: 'contact',
            id: initial.contact_id,
            name: initial.contact_name || t('Контакт #{0}', { 0: initial.contact_id }),
          }
        : initial?.company_id
          ? {
              kind: 'company',
              id: initial.company_id,
              name: initial.company_name || t('Компания #{0}', { 0: initial.company_id }),
            }
          : null,
  );
  const [query, setQuery] = useState(''),
    [searchOpen, setSearchOpen] = useState(false),
    entityRef = useRef(null);
  // Esc здесь закрывает всё окно задачи, поэтому подсказки закрывает только щелчок мимо
  useDismiss(searchOpen, () => setSearchOpen(false), entityRef, { escape: false });
  const [title, setTitle] = useState(initial?.title || ''),
    [type, setType] = useState(initial?.task_type || 'Связаться'),
    [owner, setOwner] = useState(initial?.owner_id || currentUser.id);
  const [due, setDue] = useState(initial?.due_at ? localDate(initial.due_at) : tomorrow()),
    [allDay, setAllDay] = useState(initial?.id ? !!initial.all_day : true),
    [duration, setDuration] = useState(Number(initial?.duration_minutes) || 30),
    [busy, setBusy] = useState(false),
    [tried, setTried] = useState(false),
    formRef = useRef(null),
    textRef = useRef(null);
  useEffect(() => textRef.current?.focus(), []);
  const checklist = useChecklistDraft();
  // связь ищем по всей базе на сервере: сделки всех воронок, контакты, компании
  const [found, setFound] = useState({ items: [], more: 0 });
  useEffect(() => {
    const text = query.trim();
    if (!searchOpen || text.length < 2) {
      setFound({ items: [], more: 0 });
      return;
    }
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const r = await api('/search?limit=8&q=' + encodeURIComponent(text));
        if (!alive) return;
        const items = [
          ...r.deals.map(item => ({
            kind: 'deal',
            id: item.id,
            name: item.name,
            subtitle: t('Сделка · {0}', { 0: item.pipeline_name }),
          })),
          ...r.contacts.map(item => ({
            kind: 'contact',
            id: item.id,
            name: item.name,
            subtitle: [t('Контакт'), item.company_name, item.phone].filter(Boolean).join(' · '),
          })),
          ...r.companies.map(item => ({ kind: 'company', id: item.id, name: item.name, subtitle: t('Компания') })),
        ];
        const total = (r.totals?.deals || 0) + (r.totals?.contacts || 0) + (r.totals?.companies || 0);
        setFound({ items, more: Math.max(0, total - items.length) });
      } catch {
        if (alive) setFound({ items: [], more: 0 });
      }
    }, 200);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, searchOpen]);
  const matches = found.items;
  // срок — то же окно, что в карточке сделки (DueTimePicker): быстрые варианты, календарь, расписание, ввод с клавиатуры
  const pickDue = ({ date, time }) => {
    if (!date) return;
    setDue(`${date}T${time || '23:59'}`);
    setAllDay(!time);
    if (time && !duration) setDuration(30);
  };
  const dayTasks = useCallback(day => ownerDayTasks(owner, day), [owner]);
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (!title.trim() && !textOptionalTypes.includes(type)) {
      setTried(true);
      return;
    }
    setBusy(true);
    try {
      const local = new Date(due);
      if (allDay) local.setHours(23, 59, 0, 0);
      const data = {
        ...initial,
        title: title.trim(),
        task_type: type,
        owner_id: Number(owner),
        due_at: local.toISOString(),
        duration_minutes: allDay ? 0 : duration,
        all_day: allDay,
        deal_id: entity?.kind === 'deal' ? entity.id : null,
        contact_id: entity?.kind === 'contact' ? entity.id : null,
        company_id: entity?.kind === 'company' ? entity.id : null,
      };
      // у новой задачи пункты уходят с ней; у существующей блок пишет в базу сразу (TaskChecklist)
      if (!initial?.id && checklist.current().length) data.checklist = checklist.current();
      await onSave(data);
    } finally {
      setBusy(false);
    }
  }
  const types = [...new Set([...taskTypes, type])];
  return (
    <div
      className="task-composer-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form
        className="task-composer"
        ref={formRef}
        onSubmit={submit}
        noValidate
        role="dialog"
        aria-modal="true"
        aria-label={initial?.id ? t('Изменить задачу') : t('Новая задача')}
      >
        <div className="task-composer-entity" ref={entityRef}>
          {entity ? (
            <div className="task-composer-selected">
              <Check size="sm" />
              <span>{entity.name}</span>
              {/* крестик «отвязать» убран: связь задачи здесь не меняют */}
              <small>
                {entity.kind === 'deal' ? t('Сделка') : entity.kind === 'contact' ? t('Контакт') : t('Компания')}
              </small>
            </div>
          ) : (
            <>
              <Search size="sm" />
              <input
                aria-label={t('Контакт, сделка или компания')}
                placeholder={t('Контакт, сделка или компания')}
                value={query}
                onFocus={() => setSearchOpen(true)}
                onChange={event => {
                  setQuery(event.target.value);
                  setSearchOpen(true);
                }}
              />
              {searchOpen && query.trim() && (
                <div className="task-composer-results">
                  {matches.length ? (
                    matches.map(item => (
                      <button
                        key={`${item.kind}-${item.id}`}
                        type="button"
                        onClick={() => {
                          setEntity(item);
                          setQuery('');
                          setSearchOpen(false);
                        }}
                      >
                        <span>{item.name}</span>
                        <small>{item.subtitle}</small>
                      </button>
                    ))
                  ) : (
                    <p>{query.trim().length < 2 ? t('Введите хотя бы две буквы') : t('Ничего не найдено')}</p>
                  )}
                  {found.more > 0 && (
                    <p>
                      {t('Ещё')} {found.more}
                      {t(': уточните запрос — имя, телефон или почта')}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
        <div className="task-composer-body">
          <RichInput
            inputRef={textRef}
            list={false}
            value={title}
            onChange={setTitle}
            ariaLabel={t('Что нужно сделать')}
            placeholder={textOptionalTypes.includes(type) ? t('Можно без текста') : t('Что нужно сделать?')}
            missing={tried && !title.trim() && !textOptionalTypes.includes(type)}
            onSubmit={() => formRef.current?.requestSubmit()}
            // срок, исполнитель и тип — в строке кнопок оформления, [Ж] и «Чек-лист» справа, как в карточке сделки
            toolbarLead={
              <div className="task-composer-row">
                <DueTimePicker
                  date={due.slice(0, 10)}
                  time={allDay ? '' : due.slice(11, 16)}
                  taskType={type}
                  dayTasks={dayTasks}
                  placement="auto"
                  buttonClassName="task-composer-date"
                  duration={duration}
                  onDurationChange={setDuration}
                  onChange={pickDue}
                />
                <span>{t('для')}</span>
                <PickMenu
                  label={t('Ответственный')}
                  className="task-composer-owner-pick"
                  buttonClassName="task-composer-owner"
                  placement="auto"
                  value={String(owner)}
                  options={assignable(users, owner).map(u => ({ value: String(u.id), label: u.name }))}
                  onChange={v => setOwner(String(v))}
                />
                <span>:</span>
                <PickMenu
                  label={t('Тип задачи')}
                  className="pick-type"
                  placement="auto"
                  value={type}
                  options={types.map(item => ({ value: item, label: t(item) }))}
                  onChange={setType}
                />
              </div>
            }
            toolbarExtra={
              !initial?.id && can(currentUser, 'see.notes') ? (
                <ChecklistButton on={checklist.on} onToggle={() => checklist.toggle(title, setTitle)} />
              ) : null
            }
            below={
              initial?.id ? (
                <div className="task-composer-ck">
                  <TaskChecklist task={initial} editable={canEditChecklist(currentUser) && !initial.completed_at} />
                </div>
              ) : checklist.on ? (
                <ChecklistDraft
                  items={checklist.items}
                  onChange={checklist.setItems}
                  onSubmit={() => formRef.current?.requestSubmit()}
                />
              ) : null
            }
          />
          <div className="task-composer-actions">
            <button className="task-composer-submit btn btn-primary" disabled={busy}>
              {busy ? t('Сохраняем…') : initial?.id ? t('Сохранить') : t('Поставить')}
            </button>
            <button type="button" onClick={onClose} disabled={busy}>
              {t('Отменить')}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
