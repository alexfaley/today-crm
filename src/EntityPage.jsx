import { money } from './money.js';
import { t, intlLocale } from './i18n.js';
import { RichLine } from './RichText.jsx';
import { useEffect, useState } from 'react';
import HistoryFilter from './HistoryFilter.jsx';
import { Back, Check, Document, Email, Call, Add, Search, Contact, Close, More } from './icons.jsx';
import CustomFields from './CustomFields.jsx';
import Attachments from './Attachments.jsx';
import InlineField from './InlineField.jsx';
import DetailResizer, { useDetailSplit } from './DetailResizer.jsx';
import EntityHistory from './EntityHistory.jsx';
import { useActivityFeed } from './activity-feed.js';
import { TaskBlockContext, TaskToggle } from './TaskInlineBlock.jsx';
import { isUpcomingTask, taskBoardSchedule } from './task-time.js';
import './entity-page.css';
import './deal-timeline.css';
import { telLink } from './phone-mask.js';
import DealTasksTab from './DealTasksTab.jsx';
import { PhoneActions, PhoneDealTasks, messengers } from './PhoneDealParts.jsx';
import { ChannelButtons, MailButton } from './CommsActions.jsx';
import { assignable, can, canOpenChat, mailboxes, mayRescheduleTask } from './access.js';

// телефон (как карточка сделки): кнопки «Позвонить / Написать / Почта», под полями открытые задачи,
// лента — во вкладке «История», «Все поля» и «Удалить» — в меню ⋯
const PHONE_TABS = ['Основное', 'Сделки', 'Задачи', 'История', 'Файлы'];
const PHONE_TAB_KEYS = { Основное: 'main', Сделки: 'deals', Задачи: 'tasks', История: 'history', Файлы: 'files' };

function formatDate(value) {
  if (!value) return '—';
  const when = new Date(value.replace(' ', 'T'));
  return when.toLocaleDateString(intlLocale(), { year: 'numeric', month: '2-digit', day: '2-digit' });
}

// задача раскрывается блоком под строкой (TaskInlineBlock): права — как на других экранах (карточка сделки, «Задачи»):
// срок и «Вернуть в работу» — tasks.edit и mayRescheduleTask, удаление — canDeleteTask; currentUser — и для пунктов
export default function EntityPage(props) {
  const { currentUser, canDeleteTask, onTaskChanged, onTaskEdit, onTaskDelete } = props;
  const taskBlock = {
    auth: currentUser,
    rights: task => ({
      canPatch: can(currentUser, 'tasks.edit') && mayRescheduleTask(currentUser, task),
      canReopen: can(currentUser, 'tasks.edit') && mayRescheduleTask(currentUser, task),
      canDelete: !!canDeleteTask,
      // «Выполнить», «Важная задача» и «Изменить задачу» — PATCH /tasks/:id (tasks.edit)
      canComplete: can(currentUser, 'tasks.edit'),
    }),
    onChanged: onTaskChanged,
    onEdit: can(currentUser, 'tasks.edit') ? onTaskEdit : undefined,
    onDelete: onTaskDelete,
  };
  return (
    <TaskBlockContext.Provider value={taskBlock}>
      <EntityPageBody {...props} />
    </TaskBlockContext.Provider>
  );
}

// значок канала на карточке контакта (окно чата): сделка, где переписка с контактом в этом канале, и её
// новые (comms_chat сервера); переписки ещё нет — свежая сделка контакта
const contactChatTarget = (entity, code) => {
  const found = (entity.comms_chat || []).find(item => item.channel === code);
  return found ? { dealId: found.deal_id, count: found.unseen } : { dealId: entity.deals?.[0]?.id ?? null, count: 0 };
};

function EntityPageBody({
  currentUser = null,
  phone = false,
  entity,
  kind,
  users,
  onBack,
  onEdit,
  onUpdate,
  onDelete,
  onDeal,
  onRelated,
  onSaveField,
  onUploaded,
  onError,
  onAddNote,
  onTask,
  onTaskComplete,
  onTaskImportant,
}) {
  const [menu, setMenu] = useState(false);
  // письмо контакту из CRM: есть ящик для писем и сделка, где открыть окно; иначе ссылка mailto
  const mailTarget = kind === 'contact' && entity.email ? contactChatTarget(entity, 'email') : null;
  const mailChat =
    mailTarget?.dealId && canOpenChat(currentUser) && mailboxes(currentUser).length > 0 ? mailTarget : null;
  const split = useDetailSplit();
  const [tab, setTab] = useState('Основное');
  const [note, setNote] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const [name, setName] = useState(entity.name);
  const [editingTitle, setEditingTitle] = useState(false);
  // у контакта имя и фамилия — два поля
  const [person, setPerson] = useState({ first: entity.first_name ?? entity.name, last: entity.last_name || '' });
  // изменения карточки страницами: последние приходят с карточкой, более ранние — по кнопке в ленте
  const activity = useActivityFeed(
    `/${kind === 'contact' ? 'contacts' : 'companies'}/${entity.id}/activity`,
    entity.activity,
    entity.activity_total,
  );
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyType, setHistoryType] = useState('all');
  useEffect(() => {
    setName(entity.name);
    setPerson({ first: entity.first_name ?? entity.name, last: entity.last_name || '' });
    setEditingTitle(false);
  }, [entity.id, entity.name, entity.first_name, entity.last_name]);
  useEffect(() => setTab('Основное'), [entity.id]);
  useEffect(() => {
    setHistoryQuery('');
    setHistoryType('all');
  }, [entity.id, kind]);
  const title = kind === 'contact' ? t('Контакт') : t('Компания');
  const save = (field, value) => {
    const patch = {};
    patch[field] = value;
    return onUpdate(patch);
  };
  const saveName = async () => {
    if (kind === 'contact') {
      if (!person.first.trim() && !person.last.trim()) return;
      const ok = await onUpdate({ first_name: person.first.trim(), last_name: person.last.trim() });
      if (ok !== false) setEditingTitle(false);
      return;
    }
    if (!name.trim()) return;
    const ok = await save('name', name.trim());
    if (ok !== false) setEditingTitle(false);
  };
  const titleKeys = event => {
    if (event.key === 'Escape') setEditingTitle(false);
    if (event.key === 'Enter') saveName();
  };
  const upcomingTasks = (entity.tasks || [])
    .filter(task => isUpcomingTask(task))
    .sort((a, b) => new Date(a.due_at) - new Date(b.due_at));
  const openTasks = (entity.tasks || []).filter(task => !task.completed_at);
  const historyFiltered = historyType !== 'all' || historyQuery.trim() !== '';
  return (
    <div
      ref={split.layoutRef}
      className={
        'detail-layout entity-detail resizable-detail' +
        (phone ? ' is-phone phone-tab-' + (PHONE_TAB_KEYS[tab] || 'main') : '')
      }
      style={phone ? undefined : split.style}
    >
      <div className="detail-left">
        <div className="detail-hero">
          <div className="detail-heading">
            <button onClick={onBack} aria-label={t('Назад')}>
              <Back size="md" />
            </button>
            {editingTitle ? (
              <div className={'deal-title-edit' + (kind === 'contact' ? ' entity-person-edit' : '')}>
                {kind === 'contact' ? (
                  <>
                    <input
                      className="field"
                      autoFocus
                      aria-label={t('Имя')}
                      placeholder={t('Имя')}
                      value={person.first}
                      onChange={event => setPerson(p => ({ ...p, first: event.target.value }))}
                      onKeyDown={titleKeys}
                    />
                    <input
                      className="field"
                      aria-label={t('Фамилия')}
                      placeholder={t('Фамилия')}
                      value={person.last}
                      onChange={event => setPerson(p => ({ ...p, last: event.target.value }))}
                      onKeyDown={titleKeys}
                    />
                  </>
                ) : (
                  <input
                    className="field"
                    autoFocus
                    aria-label={t('Название')}
                    value={name}
                    onChange={event => setName(event.target.value)}
                    onKeyDown={titleKeys}
                  />
                )}
                <button aria-label={t('Сохранить название')} onClick={saveName}>
                  <Check size="sm" />
                </button>
              </div>
            ) : (
              <h1 onClick={() => setEditingTitle(true)} title={t('Изменить название')}>
                {entity.name}
              </h1>
            )}
            {phone && (
              <span className="deal-hero-actions">
                <button
                  type="button"
                  aria-label={kind === 'contact' ? t('Действия с контактом') : t('Действия с компанией')}
                  onClick={() => setMenu(v => !v)}
                >
                  <More size="md" />
                </button>
                {menu && (
                  <div className="menu-panel phone-hero-menu" role="menu">
                    <button
                      onClick={() => {
                        setMenu(false);
                        onEdit();
                      }}
                    >
                      {t('Все поля')}
                    </button>
                    <button
                      onClick={() => {
                        setMenu(false);
                        onTask();
                      }}
                    >
                      {t('Создать задачу')}
                    </button>
                    <button
                      className="menu-danger"
                      onClick={() => {
                        setMenu(false);
                        setAskDelete(true);
                      }}
                    >
                      {t('Удалить')}
                    </button>
                  </div>
                )}
              </span>
            )}
          </div>
          <div className="detail-id">
            {title} · #{entity.id} <span className="entity-header-tags">{entity.tags || t('#ТЕГИРОВАТЬ')}</span>
          </div>
          {phone && (
            <PhoneActions
              who={entity.name}
              phone={entity.phone || entity.work_phone}
              email={entity.email}
              write={messengers(entity)}
              mailChat={mailChat && { auth: currentUser, dealId: mailChat.dealId, contactId: entity.id }}
              info={(kind === 'contact' ? [entity.position, entity.company_name] : [entity.address || entity.website])
                .filter(Boolean)
                .join(' · ')}
            />
          )}
          {!phone && (entity.phone || entity.work_phone || entity.email || entity.comms_chat?.length > 0) && (
            <div className="entity-quick-actions">
              {(entity.phone || entity.work_phone) && (
                <a href={telLink(entity.phone || entity.work_phone)} title={entity.phone || entity.work_phone}>
                  <Call size="sm" /> {t('Позвонить')}
                </a>
              )}
              {kind === 'contact' && (
                <ChannelButtons auth={currentUser} contact={entity} route={code => contactChatTarget(entity, code)} />
              )}
              {mailChat && (
                <MailButton
                  auth={currentUser}
                  dealId={mailChat.dealId}
                  contact={entity}
                  unseen={new Map([[`${entity.id}|email`, mailChat.count]])}
                />
              )}
              {entity.email && !mailChat && (
                <a href={`mailto:${entity.email.replace(/[\r\n?#]/g, '')}`}>
                  <Email size="sm" /> {t('Написать')}
                </a>
              )}
            </div>
          )}
          <div className="detail-tabs">
            {phone ? (
              PHONE_TABS.map(name => (
                <button key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>
                  {t(name)}
                  {name === 'Сделки' && entity.deals?.length > 0 && <b className="tab-count">{entity.deals.length}</b>}
                  {name === 'Задачи' && openTasks.length > 0 && <b className="tab-count">{openTasks.length}</b>}
                </button>
              ))
            ) : (
              <>
                <button className={tab === 'Основное' ? 'active' : ''} onClick={() => setTab('Основное')}>
                  {t('Основное')}
                </button>
                <button className={tab === 'Сделки' ? 'active' : ''} onClick={() => setTab('Сделки')}>
                  {t('Сделки')}
                </button>
                <button className={tab === 'Файлы' ? 'active' : ''} onClick={() => setTab('Файлы')}>
                  {t('Файлы')}
                </button>
                <button onClick={onEdit}>{t('Ещё поля')}</button>
                <button onClick={() => setAskDelete(true)}>{t('Удалить')}</button>
              </>
            )}
          </div>
        </div>
        {tab === 'Основное' && (
          <div className="detail-fields deal-inline-fields">
            <InlineField
              label={t('Ответственный')}
              value={entity.owner_id}
              display={entity.owner_name}
              options={assignable(users, entity.owner_id)}
              type="select"
              onSave={value => save('owner_id', value)}
            />
            <InlineField
              label={kind === 'contact' ? t('Должность') : t('Сайт')}
              value={kind === 'contact' ? entity.position : entity.website}
              onSave={value => save(kind === 'contact' ? 'position' : 'website', value)}
            />
            {kind === 'company' && (
              <InlineField label={t('Адрес')} value={entity.address} onSave={value => save('address', value)} />
            )}
            {kind === 'contact' ? (
              <>
                <InlineField
                  label={t('Мобильный')}
                  type="phone"
                  value={entity.phone}
                  onSave={value => save('phone', value)}
                />
                <InlineField
                  label={t('Рабочий')}
                  type="work-phone"
                  value={entity.work_phone}
                  onSave={value => save('work_phone', value)}
                />
              </>
            ) : (
              <InlineField label={t('Телефон')} value={entity.phone} onSave={value => save('phone', value)} />
            )}
            <InlineField
              label="Email"
              type={kind === 'contact' ? 'email' : 'text'}
              value={entity.email}
              onSave={value => save('email', value)}
            />
            {/* «Почта 2» и «Почта 3» видны, когда заполнены; пустые добавляются в окне «Все поля» */}
            {entity.email2 && (
              <InlineField
                label={t('Почта 2')}
                type={kind === 'contact' ? 'email' : 'text'}
                value={entity.email2}
                onSave={value => save('email2', value)}
              />
            )}
            {entity.email3 && (
              <InlineField
                label={t('Почта 3')}
                type={kind === 'contact' && !/[,;]/.test(entity.email3) ? 'email' : 'text'}
                value={entity.email3}
                onSave={value => save('email3', value)}
              />
            )}
            {kind === 'contact' && (
              <InlineField
                label={t('Компания')}
                value={entity.company_id}
                display={entity.company_name}
                kind="company"
                onSave={value => save('company_id', value)}
                onOpen={entity.company_id ? () => onRelated('company', entity.company_id) : undefined}
              />
            )}
            <InlineField label={t('Теги')} value={entity.tags} onSave={value => save('tags', value)} />
            <InlineField
              label={t('Примечание')}
              value={entity.notes}
              type="textarea"
              onSave={value => save('notes', value)}
            />
            <div className="field-row">
              <span>{t('Создан')}</span>
              <b>{formatDate(entity.created_at)}</b>
            </div>
            <CustomFields fields={entity.custom_fields} onSave={onSaveField} />
            <button className="edit-fields" onClick={onEdit}>
              {t('Все поля')}
            </button>
          </div>
        )}
        {tab === 'Сделки' && (
          <div className="entity-deals-tab">
            <h2>
              {t('Сделки ·')} {entity.deals?.length || 0}
            </h2>
            {entity.deals?.map(deal => (
              <button data-deal={deal.id} className="entity-deal" key={deal.id} onClick={() => onDeal(deal.id)}>
                <Document size="md" />
                <span>
                  <b>{deal.name}</b>
                  <small>
                    {deal.stage_name} · {deal.owner_name || '—'}
                  </small>
                </span>
                <strong>{money(deal.price)}</strong>
              </button>
            ))}
            {!entity.deals?.length && <p>{t('Сделок пока нет')}</p>}
          </div>
        )}
        {tab === 'Файлы' && (
          <Attachments
            entityType={kind}
            entityId={entity.id}
            items={entity.attachments}
            onUploaded={onUploaded}
            onError={onError}
          />
        )}
        {phone && tab === 'Основное' && (
          <PhoneDealTasks
            tasks={entity.tasks || []}
            onComplete={onTaskComplete}
            onImportant={onTaskImportant}
            onAdd={onTask}
            onDone={() => setTab('Задачи')}
          />
        )}
        {tab === 'Задачи' && (
          <DealTasksTab
            deal={{ tasks: entity.tasks || [] }}
            meta={false}
            onComplete={onTaskComplete}
            onImportant={onTaskImportant}
            onAddTask={onTask}
          />
        )}
        {tab === 'Основное' && kind === 'company' && (
          <section className="entity-related">
            <h2>
              {t('Контакты ·')} {entity.contacts?.length || 0}
            </h2>
            {entity.contacts?.map(contact => (
              <button key={contact.id} onClick={() => onRelated('contact', contact.id)}>
                <Contact size="sm" />
                {contact.name}
              </button>
            ))}
          </section>
        )}
      </div>
      {!phone && <DetailResizer split={split} />}
      <div className="detail-timeline">
        <div className="timeline-head">
          <div className="deal-timeline-search">
            <Search size="md" />
            <input
              aria-label={t('Поиск по истории')}
              value={historyQuery}
              onChange={event => setHistoryQuery(event.target.value)}
            />
            {historyQuery && (
              <button aria-label={t('Очистить поиск')} onClick={() => setHistoryQuery('')}>
                <Close size="sm" />
              </button>
            )}
            <HistoryFilter
              value={historyType}
              onChange={setHistoryType}
              options={[
                ['all', t('Все события')],
                ['note', t('Примечания')],
                ['task', t('Задачи')],
                ['event', t('Изменения')],
              ]}
            />
          </div>
          <button className="entity-add-task btn btn-primary" onClick={onTask}>
            <Add size="sm" /> {t('Задача')}
          </button>
        </div>
        <div className="timeline-scroll">
          <EntityHistory entity={entity} feed={activity} kind={kind} query={historyQuery} type={historyType} />
        </div>
        {!historyFiltered && upcomingTasks.length > 0 && (
          <div className="deal-upcoming-tasks" aria-label={t('Предстоящие задачи')}>
            {upcomingTasks.map(task => (
              <TaskToggle key={task.id} task={task}>
                <span className="deal-upcoming-circle">◯</span>
                <span>
                  {taskBoardSchedule(task)} {t('для')} {task.owner_name || t('ответственного')}
                </span>
                {task.deal_name && <em className="entity-upcoming-deal">{task.deal_name}</em>}
                <strong>{t(task.task_type || 'Связаться')}</strong>
                {task.title && (
                  <span>
                    — <RichLine text={task.title} />
                  </span>
                )}
              </TaskToggle>
            ))}
          </div>
        )}
        <form
          className="note-compose"
          onSubmit={async event => {
            event.preventDefault();
            if (!note.trim()) return;
            const saved = await onAddNote(note);
            if (saved) setNote('');
          }}
        >
          <textarea
            className="field"
            placeholder={t('Добавить заметку…')}
            value={note}
            onChange={event => setNote(event.target.value)}
          />
          <button className="btn btn-primary" disabled={!note.trim()}>
            <Add size="sm" /> {t('Добавить')}
          </button>
        </form>
      </div>
      {askDelete && (
        <div
          className="entity-field-backdrop"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setAskDelete(false);
          }}
        >
          <section
            className="entity-field-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-label={t('Удалить ') + title.toLowerCase()}
          >
            <h2>
              {t('Удалить')} {title.toLowerCase()}?
            </h2>
            <p>
              «{entity.name}
              {t('» исчезнет из рабочих списков. Запись и её историю можно вернуть через корзину в настройках.')}
            </p>
            <footer>
              <button disabled={isDeleting} onClick={() => setAskDelete(false)}>
                {t('Отмена')}
              </button>
              <button
                className="btn btn-primary"
                disabled={isDeleting}
                onClick={async () => {
                  setIsDeleting(true);
                  try {
                    await onDelete();
                  } catch (error) {
                    onError(error);
                    setIsDeleting(false);
                  }
                }}
              >
                {isDeleting ? t('Удаляем…') : t('Переместить в корзину')}
              </button>
            </footer>
          </section>
        </div>
      )}
    </div>
  );
}
