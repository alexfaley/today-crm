// today CRM: звонки и переписка в заявке «Входящих». Звонок с незнакомого номера или сообщение
// живёт при заявке, пока её не примут: здесь строки как в ленте сделки — слева время и значок, справа звонок
// с плеером или окно переписки. Одиночный разговор открываем сразу с последних сообщений.
import { useMemo } from 'react';
import { writeChannels } from './access.js';
import { accountColors } from './DialogAccounts.jsx';
import LeadConversation from './LeadConversation.jsx';
import DialogReply from './DialogReply.jsx';
import { usePagedList } from './paged-list.js';
import { t } from './i18n.js';
import { journalTime } from './journal-date.js';
import { groupConversations, isServiceCall } from './comms-view.js';
import { CommsIcon } from './CommsParts.jsx';
import CallEntry from './CommsCall.jsx';
import ConversationWindow from './CommsThread.jsx';
import ListMore from './ListMore.jsx';
import './comms.css';

export default function InboxComms({ lead, revision, selected, auth }) {
  const leadId = lead.id;
  const list = usePagedList(`/inbox/${leadId}/communications`, { revision });
  const rows = list.items.map(row => ({ ...row, type: 'communication', sort_at: row.created_at }));
  const shown = groupConversations(rows);
  const initial = useMemo(() => ({ items: list.items, total: list.total }), [list.items, list.total]);
  const channels = writeChannels(auth);
  const channel = code => (lead.status === 'pending' ? channels.find(c => c.code === code) : null);
  const first = rows[0];
  if (!list.ready && !list.error) return null;
  if (!rows.length && !list.error) return null;
  if (
    shown.length === 1 &&
    first?.thread &&
    shown[0].type === 'conversation' &&
    (list.total === rows.length || /^tg_personal|^telegram_/.test(first.channel))
  ) {
    const item = {
      lead_id: leadId,
      thread: first.thread,
      name: lead.contact_name || lead.title,
      channel: first.channel,
      telegram_group: !!first.telegram_group,
    };
    const color = accountColors(channels, [item]).get(item.channel);
    return (
      <section className="inbox-comms dialogs-chat" style={{ '--dialog-account': color }}>
        <LeadConversation
          item={item}
          account={channel(item.channel)}
          auth={auth}
          initial={initial}
          selected={selected}
          color={color}
        />
      </section>
    );
  }
  return (
    <section className="inbox-detail-fields inbox-comms">
      <h3>{t('Звонки и переписка')}</h3>
      {shown.map(item => (
        <div className="inbox-comms-row" key={item.type + item.id}>
          <span className="inbox-comms-time">
            {journalTime((item.items ? item.items[0] : item).created_at)}
            <CommsIcon item={item} />
          </span>
          {item.type === 'conversation' ? (
            <div>
              <ConversationWindow
                conversation={item}
                rows={list.items}
                inbox
                markLead={
                  selected && item.items.some(row => row.direction === 'incoming' && !row.seen_at)
                    ? '/inbox/' + leadId
                    : null
                }
              />
              {item.items[0].thread && channel(item.items[0].channel) && (
                <DialogReply
                  user={auth.id}
                  item={{ lead_id: leadId, thread: item.items[0].thread, telegram_group: item.items[0].telegram_group }}
                  account={channel(item.items[0].channel)}
                  last={item.items.at(-1)}
                  onSent={list.reload}
                />
              )}
            </div>
          ) : isServiceCall(item) ? (
            <CallEntry item={item} />
          ) : (
            <p className="journal-line">{item.body}</p>
          )}
        </div>
      ))}
      <ListMore shown={list.items.length} total={list.total} loading={list.loading} onMore={list.more} />
      {list.error && <p className="inbox-empty">{list.error}</p>}
    </section>
  );
}
