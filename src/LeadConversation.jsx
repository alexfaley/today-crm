// В разделе «Диалоги» показываем только выбранный разговор. Полная лента звонков и событий остаётся в заявке.
import { useEffect, useRef, useState } from 'react';
import DialogReply from './DialogReply.jsx';
import { onCommsEvents } from './comms-live.js';
import { api, apiPage } from './api.js';
import { t } from './i18n.js';
import { DialogIdentity } from './DialogAccounts.jsx';
import { channelBrand } from './channel-brand.js';
import { can, accountStatus } from './access.js';
import { channelTitle } from './comms-view.js';
import { ChannelIcon } from './CommsParts.jsx';
import ConversationWindow from './CommsThread.jsx';
import './dialogs.css';
import { followTelegramLink } from './telegram.js';

const size = 100;

export default function LeadConversation({
  item,
  account,
  color,
  auth,
  onChange,
  onOpen,
  onSeen,
  onCreated,
  selected = true,
  initial,
}) {
  const [{ rows, before }, setPage] = useState({ rows: [], before: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const run = useRef(0);
  const place = item.chat_id ? '/chats/' + item.chat_id : '/inbox/' + item.lead_id;
  const path = place + '/communications?';
  const [revision, reload] = useState(0);
  const [creating, setCreating] = useState(false);
  const create = async () => {
    setCreating(true);
    try {
      const result = await api(place + '/lead', { method: 'POST', body: { thread: item.thread } });
      onCreated(result.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setCreating(false);
    }
  };
  useEffect(
    () =>
      onCommsEvents(({ reset, events }) => {
        if (
          reset ||
          events.some(
            e => (item.chat_id ? e.chat_id === item.chat_id : e.inbox_lead_id === item.lead_id) && e.what !== 'seen',
          )
        )
          reload(n => n + 1);
      }),
    [item.chat_id, item.lead_id],
  );
  // Входящие отдают старые сообщения первыми. Для длинного разговора сразу открываем последнюю страницу.
  useEffect(() => {
    const mine = ++run.current;
    const controller = new AbortController();
    const page = offset => apiPage(path + 'limit=' + size + '&offset=' + offset, { signal: controller.signal });
    async function read() {
      try {
        const first = initial && !revision ? initial : await page(0);
        const offset = Math.max(0, first.total - size);
        const last = offset ? await page(offset) : first;
        if (controller.signal.aborted || mine !== run.current) return;
        setPage(old => {
          // При обновлении хвоста сохраняем уже открытые страницы, если между ними нет разрыва.
          if (!old.rows.length || offset <= old.before || old.before + old.rows.length < offset)
            return { rows: last.items, before: offset };
          return { rows: [...old.rows.slice(0, offset - old.before), ...last.items], before: old.before };
        });
        setError('');
      } catch (e) {
        if (!controller.signal.aborted && mine === run.current) setError(e.message);
      } finally {
        if (!controller.signal.aborted && mine === run.current) setLoading(false);
      }
    }
    read();
    return () => {
      controller.abort();
    };
  }, [path, item.last_id, revision, initial]);
  const earlier = async () => {
    if (loading || !before) return;
    const mine = ++run.current;
    const offset = Math.max(0, before - size);
    setLoading(true);
    try {
      const data = await apiPage(path + 'limit=' + (before - offset) + '&offset=' + offset);
      if (mine !== run.current) return;
      setPage(old => ({ rows: [...data.items, ...old.rows], before: offset }));
      setError('');
    } catch (e) {
      if (mine === run.current) setError(e.message);
    } finally {
      if (mine === run.current) setLoading(false);
    }
  };
  const messages = rows.filter(row => row.kind === 'message' && row.thread === item.thread);
  const channel = item.channel_title || account?.title || channelTitle(item.channel);
  return (
    <div className="dialogs-lead">
      <header className="dialogs-lead-head">
        <ChannelIcon code={item.channel} />
        <div>
          <h2>{item.name || item.lead_title || channel}</h2>
          <span>
            {channelBrand(item.channel) === 'telegram' ? 'Telegram' : channel}
            {account?.status && ' · ' + accountStatus(account)}
          </span>
          {account?.status === 'reauth' && (
            <a href="/settings#telegram" onClick={followTelegramLink}>
              {t('Владельцу нужно подключить аккаунт заново')}
            </a>
          )}
        </div>
        <DialogIdentity title={channel} color={color} />
        {onOpen && item.lead_id && (
          <button type="button" className="btn btn-sm" onClick={onOpen}>
            {t('Открыть заявку')}
          </button>
        )}
        {onCreated && item.chat_id && can(auth, 'deals.create') && (
          <button type="button" className="btn btn-sm" disabled={creating} onClick={create}>
            {t('Создать заявку')}
          </button>
        )}
        {before > 0 && (
          <button className="btn btn-sm" type="button" onClick={earlier} disabled={loading}>
            {t('↑ раньше')}
          </button>
        )}
      </header>
      {error && (
        <p className="dialogs-note" role="alert">
          {error}
        </p>
      )}
      {messages.length ? (
        <ConversationWindow
          expanded
          inbox
          markLead={
            selected && item.unseen !== 0 && messages.some(row => row.direction === 'incoming' && !row.seen_at)
              ? place
              : null
          }
          onSeen={onSeen}
          conversation={{ items: messages }}
          rows={messages}
          onOlder={before && !loading ? earlier : undefined}
        />
      ) : (
        <p className="dialogs-note" role="status">
          {loading ? t('Загрузка…') : t('Переписки пока нет')}
        </p>
      )}
      {messages.length > 0 && (
        <DialogReply
          user={auth.id}
          item={item}
          account={account}
          last={messages.at(-1)}
          onSent={row => {
            setPage(old => (old.rows.some(r => r.id === row.id) ? old : { ...old, rows: [...old.rows, row] }));
            reload(n => n + 1);
            onChange?.();
          }}
        />
      )}
    </div>
  );
}
