import { t } from './i18n.js';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { ChevronDown, Email, Call, Add, Close } from './icons.jsx';
import InlineField from './InlineField.jsx';
import CustomFields from './CustomFields.jsx';
import './deal-contacts.css';
import DealContactCreate from './DealContactCreate.jsx';
import { formatCount, useRecordSearch } from './record-search.js';
import './record-picker.css';
import { CallLink, ChannelButtons, MailButton } from './CommsActions.jsx';
import { canOpenChat, mailboxes } from './access.js';
import FieldAdd, { FieldLinks } from './FieldAdd.jsx';

export default function DealContacts({
  deal,
  canAddField = false,
  // права по маршрутам (dealCardRights): связать контакт со сделкой — deals.edit, создать — ещё contacts.create,
  // править поля контакта — contacts.edit; по умолчанию всё открыто, решает вызывающий
  canLink = true,
  canCreate = true,
  canEdit = true,
  onOpen,
  onAdd,
  onCreate,
  onRemove,
  onSaveContact,
  onSaveContactField,
  onAddContactField,
  contactFields = [],
  // звонки и переписка из CRM: auth — права из /api/me (src/access.js), commsUnseen — новые сообщения
  // по «контакт|канал»
  auth = null,
  commsUnseen = null,
  onError,
}) {
  // почта подключена: письмо пишется из CRM (значок конверта), иначе ссылка mailto
  const hasMailbox = canOpenChat(auth) && mailboxes(auth).length > 0;
  // у какого контакта открыта строка «новое поле» (FieldAdd)
  const [addingFor, setAddingFor] = useState(null);
  const [moreIds, setMoreIds] = useState([]);
  const [adding, setAdding] = useState(false),
    [search, setSearch] = useState(''),
    [busy, setBusy] = useState(false);
  // «+ Добавить» сразу открывает форму нового контакта; выбор существующего — по ссылке в ней
  const [creating, setCreating] = useState(false);
  const [expandedId, setExpandedId] = useState(deal.contact_id);
  const linked = useMemo(() => deal.contacts ?? [], [deal.contacts]);
  useEffect(() => {
    setExpandedId(deal.contact_id);
  }, [deal.id, deal.contact_id]);
  // поиск по всей базе на сервере; уже привязанные к сделке не показываем
  const found = useRecordSearch('contact', search, adding && !creating);
  const linkedIds = new Set(linked.map(item => item.id));
  const options = found.items.filter(contact => !linkedIds.has(contact.id));
  const add = async id => {
    setBusy(true);
    try {
      if (await onAdd(id)) {
        setAdding(false);
        setSearch('');
      }
    } finally {
      setBusy(false);
    }
  };
  const create = async data => {
    setBusy(true);
    try {
      if (await onCreate(data)) {
        setAdding(false);
        setCreating(false);
        setSearch('');
      }
    } finally {
      setBusy(false);
    }
  };
  const remove = async id => {
    setBusy(true);
    try {
      await onRemove(id);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="deal-contacts">
      <div className="deal-contacts-head">
        <h2>
          {t('КОНТАКТЫ')} <span>{linked.length}</span>
        </h2>
        {canLink && (
          <button
            onClick={() => {
              setCreating(!adding && canCreate);
              setAdding(open => !open);
            }}
          >
            <Add size="sm" /> {t('Добавить')}
          </button>
        )}
      </div>
      {linked.map(contact => {
        const expanded = expandedId === contact.id;
        return (
          <div className={'deal-contact' + (expanded ? ' is-expanded' : '')} key={contact.id}>
            <div className="deal-contact-top">
              <button
                className="deal-contact-expand"
                aria-label={t('{0} данные: {1}', { 0: expanded ? t('Свернуть') : t('Показать'), 1: contact.name })}
                aria-expanded={expanded}
                onClick={() => setExpandedId(expanded ? null : contact.id)}
              >
                <ChevronDown size="sm" />
              </button>
              <button className="deal-contact-open" onClick={() => onOpen(contact.id)}>
                {/* значка у контакта нет: имя и компания читаются и без него */}
                <span>
                  <b>{contact.name}</b>
                  <small>
                    {contact.company_name || contact.position || t('Контакт')}
                    {contact.id === deal.contact_id ? t(' · основной') : ''}
                  </small>
                </span>
              </button>
              <div className="deal-contact-actions">
                {(contact.phone || contact.work_phone) && (
                  <CallLink
                    auth={auth}
                    dealId={deal.id}
                    contactId={contact.id}
                    phone={contact.phone || contact.work_phone}
                    label={t('Позвонить: {0}', { 0: contact.name })}
                    title={[contact.phone, contact.work_phone].filter(Boolean).join(', ')}
                    onError={onError}
                  >
                    <Call size="sm" />
                  </CallLink>
                )}
                <ChannelButtons auth={auth} dealId={deal.id} contact={contact} unseen={commsUnseen} />
                <MailButton auth={auth} dealId={deal.id} contact={contact} unseen={commsUnseen} />
                {contact.email && !hasMailbox && (
                  <a
                    href={`mailto:${contact.email.replace(/[\r\n?#]/g, '')}`}
                    aria-label={t('Написать письмо: {0}', { 0: contact.name })}
                    title={contact.email}
                  >
                    <Email size="sm" />
                  </a>
                )}
                {canLink && (
                  <button
                    className="deal-contact-remove btn btn-icon btn-sm"
                    aria-label={t('Убрать связь с {0}', { 0: contact.name })}
                    title={t('Убрать из сделки')}
                    disabled={busy}
                    onClick={() => remove(contact.id)}
                  >
                    <Close size="sm" />
                  </button>
                )}
              </div>
            </div>
            {expanded &&
              (() => {
                // Поля контакта в одном постоянном порядке («сделай красиво и логично»): имя,
                // компания, телефоны, почта, должность, свои поля. Компания, мобильный и почта видны всегда, остальное —
                // когда заполнено; пустое — под «ещё N». Имя — первым, когда раскрыто (в шапке оно и так есть).
                const filled = v => v != null && String(v).trim() !== '';
                const more = moreIds.includes(contact.id);
                const rows = [
                  // имя и фамилия отдельно; пустые оба нельзя — контакт останется без имени
                  {
                    key: 'first_name',
                    on: false,
                    el: (
                      <InlineField
                        editable={canEdit}
                        label={t('Имя')}
                        value={contact.first_name ?? contact.name}
                        onSave={first =>
                          first.trim() || (contact.last_name || '').trim()
                            ? onSaveContact(contact.id, {
                                first_name: first.trim(),
                                last_name: contact.last_name || '',
                              })
                            : false
                        }
                      />
                    ),
                  },
                  {
                    key: 'last_name',
                    on: false,
                    el: (
                      <InlineField
                        editable={canEdit}
                        label={t('Фамилия')}
                        value={contact.last_name || ''}
                        onSave={last =>
                          last.trim() || (contact.first_name ?? contact.name).trim()
                            ? onSaveContact(contact.id, {
                                first_name: contact.first_name ?? contact.name,
                                last_name: last.trim(),
                              })
                            : false
                        }
                      />
                    ),
                  },
                  {
                    key: 'company',
                    on: true,
                    el: (
                      <InlineField
                        editable={canEdit}
                        label={t('Компания')}
                        value={contact.company_id || ''}
                        display={contact.company_name}
                        kind="company"
                        onSave={company_id => onSaveContact(contact.id, { company_id: company_id || null })}
                      />
                    ),
                  },
                  {
                    key: 'phone',
                    on: true,
                    el: (
                      <InlineField
                        editable={canEdit}
                        label={t('Мобильный')}
                        type="phone"
                        value={contact.phone}
                        onSave={phone => onSaveContact(contact.id, { phone })}
                      />
                    ),
                  },
                  {
                    key: 'work_phone',
                    on: filled(contact.work_phone),
                    el: (
                      <InlineField
                        editable={canEdit}
                        label={t('Рабочий')}
                        type="work-phone"
                        value={contact.work_phone}
                        onSave={work_phone => onSaveContact(contact.id, { work_phone })}
                      />
                    ),
                  },
                  {
                    key: 'email',
                    on: true,
                    el: (
                      <InlineField
                        editable={canEdit}
                        label="Email"
                        type="email"
                        value={contact.email}
                        onSave={email => onSaveContact(contact.id, { email })}
                      />
                    ),
                  },
                  {
                    key: 'email2',
                    on: filled(contact.email2),
                    el: (
                      <InlineField
                        editable={canEdit}
                        label={t('Почта 2')}
                        type="email"
                        value={contact.email2}
                        onSave={email2 => onSaveContact(contact.id, { email2 })}
                      />
                    ),
                  },
                  {
                    key: 'email3',
                    on: filled(contact.email3),
                    el: (
                      <InlineField
                        editable={canEdit}
                        label={t('Почта 3')}
                        type={/[,;]/.test(contact.email3 || '') ? 'text' : 'email'}
                        value={contact.email3}
                        onSave={email3 => onSaveContact(contact.id, { email3 })}
                      />
                    ),
                  },
                  {
                    key: 'position',
                    on: filled(contact.position),
                    el: (
                      <InlineField
                        editable={canEdit}
                        label={t('Должность')}
                        value={contact.position}
                        onSave={position => onSaveContact(contact.id, { position })}
                      />
                    ),
                  },
                  ...(contact.custom_fields || []).map(field => ({
                    key: `field:${field.id}`,
                    on: filled(field.value),
                    el: (
                      <CustomFields
                        fields={[field]}
                        editable={canEdit}
                        onSave={(f, value) => onSaveContactField(f, contact.id, value)}
                      />
                    ),
                  })),
                ];
                const hiddenCount = rows.filter(row => !row.on).length;
                const toggle = () =>
                  setMoreIds(ids => (more ? ids.filter(id => id !== contact.id) : [...ids, contact.id]));
                return (
                  <div className="deal-contact-details deal-contact-edit">
                    {rows
                      .filter(row => row.on || more)
                      .map(row => (
                        <Fragment key={row.key}>{row.el}</Fragment>
                      ))}
                    {canAddField && (
                      <FieldAdd
                        label={t('поле контакта')}
                        open={addingFor === contact.id}
                        onClose={() => setAddingFor(null)}
                        onAdd={async (name, type, extra) => {
                          const ok = await onAddContactField(name, type, extra);
                          // новое поле пустое — раскрываем пустые, чтобы его сразу заполнить
                          if (ok !== false && !more) setMoreIds(ids => [...ids, contact.id]);
                          return ok;
                        }}
                      />
                    )}
                    <FieldLinks
                      hidden={hiddenCount}
                      expanded={more}
                      onToggle={toggle}
                      onAddField={canAddField && addingFor !== contact.id ? () => setAddingFor(contact.id) : null}
                    />
                  </div>
                );
              })()}
          </div>
        );
      })}
      {linked.length === 0 && <p>{t('Контакты не привязаны')}</p>}
      {adding && creating && (
        <DealContactCreate
          deal={deal}
          contactFields={contactFields}
          busy={busy}
          onCreate={create}
          onCancel={() => {
            setAdding(false);
            setCreating(false);
          }}
          onPickExisting={() => setCreating(false)}
          onAddField={canAddField ? (name, type, extra) => onAddContactField(name, type, extra) : null}
        />
      )}
      {adding && !creating && (
        <div className="deal-contact-picker">
          <input
            className="field"
            autoFocus
            placeholder={t('Найти контакт')}
            value={search}
            onChange={event => setSearch(event.target.value)}
            aria-label={t('Найти контакт')}
          />
          <div
            onScroll={event => {
              const el = event.currentTarget;
              if (el.scrollHeight - el.scrollTop - el.clientHeight < 80 && !found.loading) found.more();
            }}
          >
            {options.map(contact => (
              <button key={contact.id} disabled={busy} onClick={() => add(contact.id)}>
                <b>{contact.name}</b>
                <small>
                  {[contact.company_name, contact.phone || contact.work_phone || contact.email]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </button>
            ))}
            {!options.length && !found.loading && <span>{found.error || t('Подходящих контактов нет')}</span>}
            {found.total > 0 && (
              <div className="record-picker-foot">
                <span>
                  {found.next != null
                    ? t('Показано {0} из {1}', { 0: formatCount(found.items.length), 1: formatCount(found.total) })
                    : t('Всего {0}', { 0: formatCount(found.total) })}
                </span>
                {found.next != null && (
                  <button type="button" disabled={found.loading} onClick={found.more}>
                    {found.loading ? t('Загружаем…') : t('Ещё')}
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="deal-contact-picker-actions">
            {canCreate && (
              <button className="deal-contact-create-trigger" onClick={() => setCreating(true)} disabled={busy}>
                <Add size="xs" /> {t('Создать новый контакт')}
              </button>
            )}
            <button type="button" className="btn btn-sm" onClick={() => setAdding(false)}>
              {t('Отмена')}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
