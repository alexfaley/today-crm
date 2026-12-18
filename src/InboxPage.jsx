import { t, intlLocale } from './i18n.js';
import { useEffect, useState } from 'react';
import { PickMenu } from './PickMenu.jsx';
import { Back, Check, Add, Search, Contact, Company, Call, Email, Globe, Document, Close, Undo } from './icons.jsx';
import './inbox.css';
import Select from './Select.jsx';
import ListMore from './ListMore.jsx';
import { usePagedList } from './paged-list.js';
import { ONE_OF_HINT, checkRequired } from './required.js';
import { assignable, canOpenChat } from './access.js';
import InboxComms from './InboxComms.jsx';
import { CallDirection, ChannelIcon } from './CommsParts.jsx';
import { parseStamp } from './deal-feed.js';

// значок источника заявки из подключения: звонок по направлению (пропущенный — красный) или канал переписки
// (comms_source в GET /api/inbox)
function SourceIcon({ source }) {
  if (!source) return null;
  return (
    <span className="inbox-list-source">
      {source.startsWith('call-') ? <CallDirection kind={source.slice(5)} /> : <ChannelIcon code={source} />}
    </span>
  );
}

// время сервера — UTC (CURRENT_TIMESTAMP): показывается в часовом поясе браузера, как в ленте сделки
function date(stamp) {
  const when = parseStamp(stamp);
  if (!when) return '';
  return when.toLocaleString(intlLocale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
// заявки вкладки и поиск — с сервера страницами по 100; revision перечитывает список (новые заявки, правки)
export default function InboxPage({
  revision,
  pendingTotal,
  selectedId,
  pipeline,
  stages,
  users,
  auth,
  api,
  onError,
  onBack,
  onCreated,
  onAccepted,
  onChanged,
  onOpenDeal,
}) {
  const sourceName = source => source?.replace(/^Telegram Personal(?= · |$)/, 'Telegram');
  const [state, setState] = useState('pending'),
    [query, setQuery] = useState(''),
    [id, setId] = useState(selectedId),
    [creating, setCreating] = useState(false),
    [busy, setBusy] = useState(false);
  const [leadTried, setLeadTried] = useState(false);
  const [form, setForm] = useState({
    title: '',
    contact_name: '',
    company_name: '',
    phone: '',
    email: '',
    website: '',
    source: '',
    message: '',
  });
  const [stageId, setStageId] = useState(stages.find(s => s.kind === 'active')?.id || ''),
    [ownerId, setOwnerId] = useState(auth.id);
  useEffect(() => {
    if (selectedId) setId(selectedId);
  }, [selectedId]);
  // этап по умолчанию: если выбранный этап пропал из воронки — первый активный
  useEffect(() => {
    setStageId(current =>
      stages.some(s => s.id === Number(current) && s.kind === 'active')
        ? current
        : stages.find(s => s.kind === 'active')?.id || '',
    );
  }, [stages]);
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const list = usePagedList(
    `/inbox?pipeline_id=${pipeline}&state=${state}${search ? '&q=' + encodeURIComponent(search) : ''}`,
    { revision },
  );
  const filtered = list.ready ? list.items : [];
  const lead = filtered.find(x => x.id === id) || filtered[0];
  const hasChat = canOpenChat(auth) && !!lead?.comms_source && lead.status !== 'accepted';
  const history = lead && (
    <section className="inbox-side">
      <h3>{t('ИСТОРИЯ ЗАЯВКИ')}</h3>
      <div className="inbox-event">
        <i />
        {t('Заявка создана')} <small>{date(lead.created_at)}</small>
      </div>
      {lead.resolved_at && (
        <div className="inbox-event">
          <i />
          {lead.status === 'accepted' ? t('Заявка принята') : t('Заявка отклонена')}{' '}
          <small>
            {date(lead.resolved_at)} · {lead.resolved_by_name || t('Сотрудник')}
          </small>
        </div>
      )}
    </section>
  );
  const run = async fn => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };
  const create = e => {
    e.preventDefault();
    // хотя бы одно поле контакта: пусто всё — подсвечиваем их после «Сохранить»
    if (![form.contact_name, form.company_name, form.phone, form.email].some(x => x.trim())) {
      setLeadTried(true);
      return checkRequired(e.currentTarget);
    }
    run(async () => {
      await api('/inbox', { method: 'POST', body: { ...form, pipeline_id: pipeline } });
      setCreating(false);
      setForm({
        title: '',
        contact_name: '',
        company_name: '',
        phone: '',
        email: '',
        website: '',
        source: '',
        message: '',
      });
      setState('pending');
      await onCreated();
    });
  };
  const accept = () =>
    run(async () => {
      const result = await api('/inbox/' + lead.id + '/accept', {
        method: 'POST',
        body: { stage_id: Number(stageId), owner_id: Number(ownerId) },
      });
      await onAccepted(result.deal_id);
    });
  const reject = () =>
    run(async () => {
      await api('/inbox/' + lead.id + '/reject', { method: 'POST' });
      setId(null);
      await onChanged();
    });
  // заявка «под подозрением» настоящая — в «Новые» (подозрительные не выбрасываются)
  const notSpam = () =>
    run(async () => {
      await api('/inbox/' + lead.id + '/not-spam', { method: 'POST' });
      setId(null);
      setState('pending');
      await onChanged();
    });
  const restore = () =>
    run(async () => {
      await api('/inbox/' + lead.id + '/restore', { method: 'POST' });
      setId(null);
      setState('pending');
      await onChanged();
    });
  return (
    <div className="inbox-page">
      <header className="inbox-toolbar">
        <button onClick={onBack}>
          <Back size="md" /> {t('СДЕЛКИ')}
        </button>
        <h1>{t('ВХОДЯЩИЕ')}</h1>
        <span>
          {t('Новые')} · {new Intl.NumberFormat(intlLocale()).format(pendingTotal)}
        </span>
        <button className="btn btn-primary" onClick={() => setCreating(true)}>
          <Add size="sm" /> {t('НОВАЯ ЗАЯВКА')}
        </button>
      </header>
      <div
        className={
          'inbox-layout' +
          (hasChat ? ' has-conversation' : '') +
          (hasChat && id === lead.id ? ' showing-conversation' : '')
        }
      >
        <aside className="inbox-list">
          {/* рядом с перепиской вкладки — общие кнопки .btn (src/ui.css) в своём контейнере: правила .inbox-tabs button
              для обычного вида их не трогают */}
          <div className={hasChat ? 'inbox-chat-tabs' : 'inbox-tabs'} role="tablist">
            {[
              ['pending', t('Новые')],
              ['suspicious', t('Под подозрением')],
              ['accepted', t('Принятые')],
              ['rejected', t('Отклонённые')],
            ].map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={state === key}
                className={
                  hasChat ? 'btn btn-sm' + (state === key ? ' btn-primary' : '') : state === key ? 'active' : ''
                }
                onClick={() => {
                  setState(key);
                  setId(null);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="inbox-search">
            <Search size="sm" />
            <input placeholder={t('Поиск заявок')} value={query} onChange={e => setQuery(e.target.value)} />
          </label>
          <div className="inbox-list-scroll">
            {filtered.map(item => (
              <button
                className={'inbox-list-item ' + (lead?.id === item.id ? 'active' : '')}
                key={item.id}
                onClick={() => setId(item.id)}
              >
                <span className="inbox-list-date">
                  <SourceIcon source={item.comms_source} />
                  {date(item.created_at)}
                </span>
                <b>{item.title}</b>
                <span>{item.contact_name || item.company_name || item.email || item.phone}</span>
                <small>
                  {sourceName(item.source) || t('Без источника')}
                  {item.repeats > 0 && t(' · повторов: {0}', { 0: item.repeats })}
                </small>
              </button>
            ))}
            <ListMore shown={filtered.length} total={list.total} loading={list.loading} onMore={list.more} />
            {list.error && <p className="inbox-empty">{list.error}</p>}
            {list.ready && filtered.length === 0 && (
              <p className="inbox-empty">
                {query
                  ? t('Заявки не найдены')
                  : state === 'pending'
                    ? t('Новых заявок нет')
                    : state === 'suspicious'
                      ? t('Подозрительных заявок нет')
                      : t('Список пуст')}
              </p>
            )}
          </div>
        </aside>
        {lead ? (
          <>
            <section className="inbox-detail">
              {hasChat && (
                <button className="btn inbox-back" onClick={() => setId(null)}>
                  ← {t('ВХОДЯЩИЕ')}
                </button>
              )}
              <div className="inbox-detail-hero">
                <div className="inbox-detail-id">
                  {t('ЗАЯВКА #')}
                  {lead.id} · {date(lead.created_at)}
                </div>
                <h2>{lead.title}</h2>
                <div className="inbox-status">
                  {lead.status === 'pending'
                    ? t('Ждёт разбора')
                    : lead.status === 'accepted'
                      ? t('Принята')
                      : t('Отклонена')}
                </div>
              </div>
              {lead.status === 'pending' && lead.suspicious && (
                <div className="inbox-suspicious" role="note">
                  <span>
                    <b>{t('Под подозрением:')}</b> {lead.suspicious}
                    {t('. Похоже на спам, но заявка сохранена — проверьте её.')}
                  </span>
                  <button className="btn btn-sm" onClick={notSpam} disabled={busy}>
                    {t('Это не спам')}
                  </button>
                </div>
              )}
              {lead.repeats > 0 && (
                <p className="inbox-repeats">
                  {t('Эту заявку отправили ещё')} {lead.repeats} {t('раз за 10 минут, последний раз —')}{' '}
                  {date(lead.last_repeat_at)}.
                </p>
              )}
              <div className="inbox-detail-fields">
                <h3>{t('ОСНОВНОЕ')}</h3>
                {[
                  [Contact, t('Имя лида'), lead.contact_name],
                  [Company, t('Компания'), lead.company_name],
                  [Call, 'Телефон', lead.phone],
                  [Email, 'Email', lead.email],
                  [Globe, t('Сайт'), lead.website],
                  [Document, t('Источник'), sourceName(lead.source)],
                ].map(
                  ([Icon, label, value]) =>
                    value && (
                      <div className="inbox-field" key={label}>
                        <Icon size="sm" />
                        <span>{label}</span>
                        <strong>{value}</strong>
                      </div>
                    ),
                )}
                {lead.message && (
                  <div className="inbox-message">
                    <span>{t('Примечание')}</span>
                    <p>{lead.message}</p>
                  </div>
                )}
              </div>

              {lead.status === 'pending' && (
                <div className="inbox-accept-form">
                  <h3>{t('ПРИНЯТЬ В СДЕЛКУ')}</h3>
                  <label>
                    {t('Этап')}
                    <Select value={stageId} onChange={e => setStageId(e.target.value)}>
                      {stages
                        .filter(s => s.kind === 'active')
                        .map(s => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                    </Select>
                  </label>
                  <label>
                    {t('Ответственный')}
                    <PickMenu
                      field
                      label={t('Ответственный')}
                      placement="auto"
                      value={String(ownerId)}
                      options={assignable(users, ownerId).map(u => ({ value: String(u.id), label: u.name }))}
                      onChange={v => setOwnerId(String(v))}
                    />
                  </label>
                  <div className="inbox-actions">
                    <button className="inbox-reject" onClick={reject} disabled={busy}>
                      {t('Отклонить')}
                    </button>
                    <button className="btn btn-primary" onClick={accept} disabled={busy || !stageId}>
                      <Check size="sm" /> {t('ПРИНЯТЬ')}
                    </button>
                  </div>
                </div>
              )}
              {lead.status === 'rejected' && (
                <button className="inbox-reopen btn" onClick={restore} disabled={busy}>
                  <Undo size="sm" /> {t('Восстановить заявку')}
                </button>
              )}
              {lead.status === 'accepted' && lead.deal_id && (
                <button data-deal={lead.deal_id} className="inbox-reopen btn" onClick={() => onOpenDeal(lead.deal_id)}>
                  {t('Открыть сделку #')}
                  {lead.deal_id}
                </button>
              )}
              {hasChat && history}
            </section>
            {hasChat && (
              <InboxComms key={lead.id} lead={lead} auth={auth} revision={revision} selected={id === lead.id} />
            )}
            {!hasChat && history}
          </>
        ) : (
          <div className="inbox-blank">{t('Выберите заявку в списке')}</div>
        )}
      </div>
      {creating && (
        <div
          className="modal-backdrop"
          onMouseDown={e => {
            if (e.target === e.currentTarget) setCreating(false);
          }}
        >
          <div className="modal">
            <div className="modal-head">
              <h2>{t('Новая заявка')}</h2>
              <button onClick={() => setCreating(false)}>
                <Close size="md" />
              </button>
            </div>
            <form className="modal-form" onSubmit={create}>
              {[
                [t('Название заявки'), 'title'],
                [t('Имя лида'), 'contact_name'],
                [t('Компания'), 'company_name'],
                ['Телефон', 'phone'],
                ['Email', 'email'],
                [t('Сайт'), 'website'],
                [t('Источник'), 'source'],
              ].map(([label, key]) => (
                <label key={key}>
                  {label}
                  <input
                    className={'field' + (key === 'title' ? ' required-hint' : '')}
                    value={form[key]}
                    onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))}
                    required={key === 'title'}
                    data-one-of={['contact_name', 'company_name', 'phone', 'email'].includes(key) ? 'lead' : undefined}
                    type={key === 'email' ? 'email' : 'text'}
                    maxLength={255}
                  />
                </label>
              ))}
              <label>
                {t('Примечание')}
                <textarea
                  className="field"
                  value={form.message}
                  onChange={e => setForm(f => ({ ...f, message: e.target.value }))}
                />
              </label>
              {leadTried && ![form.contact_name, form.company_name, form.phone, form.email].some(x => x.trim()) && (
                <p className="one-of-hint" role="alert">
                  {ONE_OF_HINT}
                </p>
              )}
              <div className="modal-actions">
                <button type="button" onClick={() => setCreating(false)}>
                  {t('Отмена')}
                </button>
                <button className="btn btn-primary" disabled={busy}>
                  {t('СОЗДАТЬ ЗАЯВКУ')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
