import { followTelegramLink } from './telegram.js';
// today CRM: раздел «Диалоги» — переписка в мессенджерах по всем сделкам и заявкам «Входящих» на одном экране.
// Слева список разговоров от свежих к старым (сервер отдаёт страницами: GET /api/chats, server/comms/chat-list.js):
// вкладки «Все», «Мои», «Без ответа» и отбор по аккаунту мессенджера. В середине — тот же чат, что открывается
// из сделки (src/ChatWindow.jsx, встроенным), у заявки и отдельного диалога — переписка с полем ответа. Справа — карточка клиента: сделка,
// этап, ответственный, заметки. Новые сообщения приходят через ждущий запрос (src/comms-live.js).
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { apiPage } from './api.js';
import { t } from './i18n.js';
import {
  can,
  canOpenChat,
  canConfigureTelegram,
  canManageMailings,
  ownerChoices,
  accountFilter,
  accountStatus,
  useMessengerAccounts,
} from './access.js';
import { chatKey } from './chat-store.js';
import { onCommsEvents } from './comms-live.js';
import { channelTitle } from './comms-view.js';
import { journalTime } from './journal-date.js';
import { ChannelIcon } from './CommsParts.jsx';
import { ChatWindow, MailingPage } from './screens.jsx';
import MailingPreference from './MailingPreference.jsx';
import DealTags from './DealTags.jsx';
import { currencySign, money } from './money.js';
import DialogAccounts, { accountColors, accountName } from './DialogAccounts.jsx';
import LeadConversation from './LeadConversation.jsx';
import './dialogs.css';

const TABS = [
  ['all', 'Все'],
  ['mine', 'Мои'],
  ['waiting', 'Без ответа'],
];
const NOTES_SHOWN = 5;

// Цена и успешный этап идут одним PATCH: проверка прав, история, триггеры и отмена
// те же, что при правке сделки. При смене карточки форма сбрасывается по ключу.
function Sale({ deal, stages, patch }) {
  const [amount, setAmount] = useState(null);
  const [busy, setBusy] = useState(false);
  const won = stages.find(stage => stage.pipeline_id === deal.pipeline_id && stage.kind === 'won');
  if (!won || !stages.some(stage => stage.id === deal.stage_id && stage.kind === 'active')) return null;
  if (amount === null)
    return (
      <button type="button" className="btn btn-primary btn-sm" onClick={() => setAmount(String(deal.price || ''))}>
        {t('Зафиксировать продажу')}
      </button>
    );
  const price = Number(amount);
  const valid = amount !== '' && Number.isSafeInteger(price) && price >= 0;
  return (
    <form
      className="dialogs-sale"
      onSubmit={async event => {
        event.preventDefault();
        if (!valid || busy) return;
        setBusy(true);
        if (await patch({ stage_id: won.id, price })) setAmount(null);
        setBusy(false);
      }}
    >
      <label className="dialogs-field">
        {t('Сумма продажи')} ({currencySign()})
        <input
          className="field"
          type="number"
          autoFocus
          required
          min="0"
          step="1"
          value={amount}
          onChange={event => setAmount(event.target.value)}
        />
      </label>
      <small>{t('Этап после продажи — «{0}»', { 0: won.name })}</small>
      <div>
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !valid}>
          {t('Сохранить продажу')}
        </button>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setAmount(null)}>
          {t('Отмена')}
        </button>
      </div>
    </form>
  );
}

// карточка клиента: сделка разговора целиком (GET /api/deals/:id) и этапы её воронки
function DealCard({ dealId, thread, revision, api, auth, users, onOpenDeal, onStage, onChanged, onError }) {
  const [deal, setDeal] = useState(null),
    [stages, setStages] = useState([]),
    [note, setNote] = useState(''),
    [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    api('/deals/' + dealId)
      .then(async card => {
        const list = await api('/stages?pipeline_id=' + card.pipeline_id);
        if (alive) {
          setDeal(card);
          setStages(list);
        }
      })
      .catch(error => alive && onError?.(error));
    return () => {
      alive = false;
    };
    // revision — карточку перечитать после правки
  }, [dealId, revision, api, onError]);
  // чужая карточка на миг после смены разговора не показывается
  if (!deal || deal.id !== dealId) return <p className="dialogs-note">{t('Загрузка…')}</p>;
  const editable = can(auth, 'deals.edit');
  const patch = async body => {
    try {
      await api('/deals/' + dealId, { method: 'PATCH', body });
      onChanged();
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    }
  };
  const saveNote = async event => {
    event.preventDefault();
    const body = note.trim();
    if (!body || saving) return;
    setSaving(true);
    try {
      await api(`/deals/${dealId}/notes`, { method: 'POST', body: { body } });
      setNote('');
      onChanged();
    } catch (error) {
      onError?.(error);
    } finally {
      setSaving(false);
    }
  };
  const owners = ownerChoices(auth, users, deal.owner_id);
  return (
    <>
      <h3>{deal.contact_name || deal.name}</h3>
      {editable && thread && (
        <MailingPreference key={thread} api={api} dealId={dealId} thread={thread} onError={onError} />
      )}
      <button type="button" className="btn btn-sm dialogs-open" onClick={() => onOpenDeal(dealId)}>
        {t('Открыть сделку')}
      </button>
      <dl className="dialogs-fields">
        <dt>{t('Сделка')}</dt>
        <dd>{deal.name}</dd>
        {deal.company_name && (
          <>
            <dt>{t('Компания')}</dt>
            <dd>{deal.company_name}</dd>
          </>
        )}
        <dt>{t('Воронка')}</dt>
        <dd>{deal.pipeline_name}</dd>
        <dt>{t('Бюджет')}</dt>
        <dd>{money(deal.price)}</dd>
      </dl>
      {editable && <Sale deal={deal} stages={stages} patch={patch} />}
      {(editable || deal.tags) && (
        <div className="dialogs-tags">
          <span>{t('Теги')}</span>
          <DealTags
            value={deal.tags}
            editable={editable}
            api={api}
            onError={onError}
            onSave={tags => patch({ tags })}
          />
        </div>
      )}
      <label className="dialogs-field">
        {t('Этап')}
        <select
          className="field"
          value={deal.stage_id}
          disabled={!editable}
          onChange={async event => {
            const stage = stages.find(item => item.id === Number(event.target.value));
            // проигранный этап спрашивает причину своим окном (quickStage в src/main.jsx)
            if (stage && (await onStage(deal, stage))) onChanged();
          }}
        >
          {stages.map(stage => (
            <option key={stage.id} value={stage.id}>
              {stage.name}
            </option>
          ))}
        </select>
      </label>
      <label className="dialogs-field">
        {t('Ответственный')}
        <select
          className="field"
          value={deal.owner_id ?? ''}
          disabled={!editable || !owners.length}
          onChange={event => patch({ owner_id: Number(event.target.value) })}
        >
          {deal.owner_id == null && <option value="">{t('Не назначен')}</option>}
          {deal.owner_id != null && !owners.some(user => user.id === deal.owner_id) && (
            <option value={deal.owner_id}>{deal.owner_name}</option>
          )}
          {owners.map(user => (
            <option key={user.id} value={user.id}>
              {user.name}
            </option>
          ))}
        </select>
      </label>
      {can(auth, 'notes.create') && (
        <form className="dialogs-note-form" onSubmit={saveNote}>
          <label className="dialogs-field">
            {t('Заметка для команды')}
            <textarea
              className="field"
              rows={3}
              maxLength={10000}
              value={note}
              placeholder={t('Клиент её не увидит')}
              onChange={event => setNote(event.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-sm" disabled={!note.trim() || saving}>
            {t('Сохранить заметку')}
          </button>
        </form>
      )}
      {(deal.notes || []).length > 0 && (
        <ul className="dialogs-notes">
          {deal.notes.slice(0, NOTES_SHOWN).map(item => (
            <li key={item.id}>
              <small>
                {journalTime(item.created_at)}
                {item.author ? ' · ' + item.author : ''}
              </small>
              <span>{item.body}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export default function DialogsPage({ api, auth, users, onOpenDeal, onOpenLead, onStage, onError }) {
  const [mailings, setMailings] = useState(false);
  const [tab, setTab] = useState('all'),
    [selectedChannel, setChannel] = useState(() => new URLSearchParams(location.search).get('channel') || ''),
    [search, setSearch] = useState(''),
    [q, setQ] = useState(''),
    [items, setItems] = useState([]),
    [before, setBefore] = useState(null),
    [ready, setReady] = useState(false),
    [loading, setLoading] = useState(false),
    [selected, setSelected] = useState(null),
    // какая вкладка разговоров сделки открыта во встроенном окне чата
    [picked, setPicked] = useState(null),
    [cardRevision, setCardRevision] = useState(0);
  const accounts = useMessengerAccounts(auth, api);
  const channels = accounts.channels;
  const colors = useMemo(() => accountColors(channels, items), [channels, items]);
  const channel = accountFilter(channels, selectedChannel);
  const query = new URLSearchParams({ tab, ...(channel && { channel }), ...(q && { q }) }).toString();
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), search.trim() ? 300 : 0);
    return () => clearTimeout(timer);
  }, [search]);
  const run = useRef(0);

  // первая страница: при смене вкладки и аккаунта — с чистого списка, при новом сообщении — поверх показанного
  const load = useCallback(
    async fresh => {
      const mine = ++run.current;
      if (fresh) {
        setReady(false);
        setItems([]);
        setBefore(null);
      }
      try {
        const page = await apiPage('/chats?' + query);
        if (mine !== run.current) return;
        setItems(page.items);
        setBefore(page.before);
      } catch (error) {
        if (mine === run.current) onError?.(error);
      } finally {
        if (mine === run.current) setReady(true);
      }
    },
    [query, onError],
  );
  useEffect(() => {
    load(true);
  }, [load]);
  const more = async () => {
    if (!before || loading) return;
    setLoading(true);
    const mine = run.current;
    try {
      const page = await apiPage(`/chats?${query}&before=${before}`);
      if (mine !== run.current) return;
      setItems(list => [...list, ...page.items.filter(item => !list.some(old => old.id === item.id))]);
      setBefore(page.before);
    } catch (error) {
      onError?.(error);
    } finally {
      setLoading(false);
    }
  };
  // новое сообщение, прочтение, принятие заявки — список перечитывается, не чаще раза в секунду
  const refresh = useEffectEvent(() => load(false));
  useEffect(() => {
    let timer = null;
    const off = onCommsEvents(() => {
      timer ??= setTimeout(() => {
        timer = null;
        refresh();
      }, 1000);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, []);

  const current = items.find(item => item.id === selected) || null;
  const open = item => {
    setSelected(item.id);
    setPicked(null);
  };
  const seen = useCallback((place, thread, through) => {
    setItems(rows =>
      rows.map(row =>
        (row.chat_id ? '/chats/' + row.chat_id : '/inbox/' + row.lead_id) === place &&
        row.thread === thread &&
        row.last_id <= through
          ? { ...row, unseen: 0 }
          : row,
      ),
    );
  }, []);
  const describe = useCallback(patch => setPicked(old => ({ ...old, ...patch })), []);
  const target =
    current?.deal_id != null
      ? (() => {
          const base = { deal_id: current.deal_id, thread: current.thread, ...picked };
          return { ...base, key: chatKey(base) };
        })()
      : null;

  if (mailings && canManageMailings(auth))
    return <MailingPage api={api} users={users} onError={onError} onBack={() => setMailings(false)} />;
  return (
    <div className={'dialogs-page' + (current ? ' has-dialog' : '') + (current?.deal_id == null ? ' is-wide' : '')}>
      <aside className="dialogs-list" aria-label={t('Диалоги')}>
        <div className="dialogs-filters">
          <input
            type="search"
            className="field"
            aria-label={t('Поиск диалогов')}
            placeholder={t('Поиск диалогов')}
            value={search}
            maxLength={120}
            onChange={event => setSearch(event.target.value)}
          />
          {q && (
            <small>
              {q.length < 2
                ? t('Введите хотя бы две буквы')
                : t('До 500 совпадений каждого вида. Если диалога нет, уточните запрос.')}
            </small>
          )}
          <div className="btn-group" role="tablist" aria-label={t('Какие диалоги показать')}>
            {TABS.map(([code, title]) => (
              <button
                key={code}
                type="button"
                role="tab"
                aria-selected={tab === code}
                className={'btn btn-sm' + (tab === code ? ' btn-primary' : '')}
                onClick={() => setTab(code)}
              >
                {t(title)}
              </button>
            ))}
          </div>
          {channels.length > 0 && (
            <DialogAccounts colors={colors} channels={channels} channel={channel} onSelect={setChannel} />
          )}
          {(canConfigureTelegram(auth) || canManageMailings(auth)) && (
            <div className="dialogs-actions">
              {canConfigureTelegram(auth) && (
                <a className="btn btn-sm" href="/settings#telegram" onClick={followTelegramLink}>
                  {t('Настроить Telegram')}
                </a>
              )}
              {canManageMailings(auth) && (
                <button type="button" className="btn btn-sm" onClick={() => setMailings(true)}>
                  {t('Рассылки')}
                </button>
              )}
            </div>
          )}
        </div>
        <ul className="dialogs-rows">
          {items.map(item => (
            <li key={item.id}>
              <button
                type="button"
                className={'dialogs-row' + (item.id === selected ? ' is-open' : '')}
                aria-current={item.id === selected}
                onClick={() => open(item)}
              >
                <span className="dialogs-row-head">
                  <ChannelIcon code={item.channel} />
                  <b>{item.name || item.deal_name || item.lead_title || channelTitle(item.channel)}</b>
                  <time>{journalTime(item.last_at)}</time>
                  {item.unseen > 0 && <span className="dialogs-badge">{item.unseen > 99 ? '99+' : item.unseen}</span>}
                </span>
                <span className="dialogs-row-text">
                  {item.last_direction === 'outgoing' ? t('Вы: ') : ''}
                  {item.last_text || t('Нет текста')}
                </span>
                <small className="dialogs-row-meta">
                  <i aria-hidden="true" style={{ backgroundColor: colors.get(item.channel) }} />
                  <b>{accountName(item.channel_title || channelTitle(item.channel))}</b>
                  {[
                    accountStatus(channels.find(c => c.code === item.channel && c.status !== 'online')),
                    item.lead_id != null ? t('Заявка во «Входящих»') : item.stage_name,
                    item.owner_name,
                  ]
                    .filter(Boolean)
                    .map(part => ' · ' + part)
                    .join('')}
                </small>
              </button>
            </li>
          ))}
        </ul>
        {!ready && (
          <p className="dialogs-note" role="status">
            {t('Загрузка…')}
          </p>
        )}
        {ready && !items.length && q.length !== 1 && (
          <p className="dialogs-note">
            {tab === 'all' && !q && canConfigureTelegram(auth)
              ? t('Здесь появятся новые сообщения и загруженная история.')
              : tab === 'all' && !channel && !q
                ? t('Переписки пока нет')
                : t('Таких диалогов нет')}
          </p>
        )}
        {before && (
          <button type="button" className="btn btn-sm dialogs-more" disabled={loading} onClick={more}>
            {t('Показать ещё')}
          </button>
        )}
      </aside>

      <section
        className="dialogs-chat"
        aria-label={t('Переписка')}
        style={{ '--dialog-account': colors.get(picked?.channel || current?.channel) }}
      >
        {current && (
          <button className="btn dialogs-back" type="button" onClick={() => setSelected(null)}>
            ← {t('Диалоги')}
          </button>
        )}
        {!current && <p className="dialogs-note">{t('Выберите диалог слева')}</p>}
        {target && canOpenChat(auth) && (
          <ChatWindow
            key={current.deal_id}
            target={target}
            auth={auth}
            embedded
            accounts={accounts}
            dialogColors={colors}
            origin={current}
            onDescribe={describe}
            onOpenDeal={onOpenDeal}
            onError={onError}
          />
        )}
        {(current?.lead_id != null || current?.chat_id != null) && (
          <LeadConversation
            key={current.id}
            item={current}
            account={channels.find(c => c.code === current.channel)}
            color={colors.get(current.channel)}
            onSeen={seen}
            auth={auth}
            onChange={() => load(false)}
            onCreated={id => {
              setItems(rows =>
                rows.map(r =>
                  r.id === current.id ? { ...r, id: '-' + id + ':' + r.thread, chat_id: null, lead_id: id } : r,
                ),
              );
              setSelected(prev => (prev === current.id ? '-' + id + ':' + current.thread : prev));
              load(false);
            }}
            onOpen={() => onOpenLead(current.lead_id, current.pipeline_id)}
          />
        )}
      </section>

      {current?.deal_id != null && (
        <aside className="dialogs-card" aria-label={t('Карточка клиента')}>
          <DealCard
            key={current.deal_id}
            thread={target?.thread}
            dealId={current.deal_id}
            revision={cardRevision}
            api={api}
            auth={auth}
            users={users}
            onOpenDeal={onOpenDeal}
            onStage={onStage}
            onChanged={() => {
              setCardRevision(value => value + 1);
              load(false);
            }}
            onError={onError}
          />
        </aside>
      )}
    </div>
  );
}
