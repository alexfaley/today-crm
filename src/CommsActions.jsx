// today CRM: кнопки звонка и переписки из CRM. «Позвонить» остаётся ссылкой tel:, а при подключённой
// телефонии щелчок открывает меню: «Через телефонию» (POST /deals/:id/call — сервис звонит менеджеру и соединяет
// с клиентом, запись попадёт в ленту) и звонок с этого устройства. Значки WhatsApp и Telegram у телефона контакта
// открывают окно чата (src/chat-open.js). Что показать — только по /api/me через src/access.js
import { useEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { api } from './api.js';
import { telLink } from './phone-mask.js';
import { useDismiss } from './use-dismiss.js';
import { openChat } from './chat-open.js';
import { useChat } from './chat-store.js';
import { canCallService, canOpenChat, mailboxes, writeChannels } from './access.js';
import { ChannelIcon } from './CommsParts.jsx';
import './comms.css';

const STATUS_MS = 8000;

// заказ звонка через телефонию; ответ 202 — сервис уже набирает менеджера
export const requestCall = (dealId, contactId) =>
  api(`/deals/${dealId}/call`, { method: 'POST', body: contactId ? { contact_id: contactId } : {} });

// строка «Сервис звонит вам…» после заказа звонка, гаснет сама
export function useCallStatus() {
  const [text, setText] = useState('');
  useEffect(() => {
    if (!text) return undefined;
    const timer = setTimeout(() => setText(''), STATUS_MS);
    return () => clearTimeout(timer);
  }, [text]);
  return [text, () => setText(t('Сервис звонит вам: возьмите трубку, и он соединит с клиентом'))];
}

// каналы CRM в меню «Написать»: «WhatsApp — в CRM» первыми, потом мессенджеры устройства
export const crmWriteLabel = channel => t('{0} — в CRM', { 0: channel.title || channel.code });

// ссылка звонка у телефона: без телефонии — обычная tel:, с телефонией — меню из двух пунктов
export function CallLink({
  auth,
  dealId,
  contactId = null,
  phone,
  className,
  label,
  title,
  children,
  onError,
  ...rest
}) {
  const tel = telLink(phone);
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false);
  const [status, showStatus] = useCallStatus();
  const ref = useRef(null);
  useDismiss(open, () => setOpen(false), [ref], { escapeFirst: true });
  if (!canCallService(auth) || !dealId)
    return (
      <a className={className} href={tel || undefined} aria-label={label} title={title} {...rest}>
        {children}
      </a>
    );
  const viaService = async () => {
    setOpen(false);
    setBusy(true);
    try {
      await requestCall(dealId, contactId);
      showStatus();
    } catch (error) {
      onError?.(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="comms-call-pick" ref={ref}>
      <a
        className={className}
        href={tel || undefined}
        aria-label={label}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-busy={busy}
        {...rest}
        onClick={event => {
          event.preventDefault();
          setOpen(value => !value);
        }}
      >
        {children}
      </a>
      {open && (
        <span className="menu-panel comms-call-menu" role="menu" aria-label={t('Позвонить')}>
          <button type="button" role="menuitem" onClick={viaService}>
            {t('Через телефонию')}
          </button>
          {tel && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                window.location.href = tel;
              }}
            >
              {t('С этого устройства')}
            </button>
          )}
        </span>
      )}
      {status && (
        <span className="comms-call-status" role="status">
          {status}
        </span>
      )}
    </span>
  );
}

// значки каналов у телефона контакта: открывают окно чата на переписке с ним; на значке — новые сообщения. Окно
// не откроется у роли (canOpenChat) — значков нет. route — карточка контакта (не сделки): канал → { dealId, count },
// сделка, в которой открыть окно; без сделки значка канала нет
export function ChannelButtons({ auth, dealId = null, contact, unseen = null, route = null }) {
  const channels = canOpenChat(auth) ? writeChannels(auth) : [];
  // открытое окно чата на этой переписке подсвечивает значок
  const open = useChat().open;
  if (!channels.length || !contact) return null;
  return channels.map(channel => {
    const target = route ? route(channel.code) : { dealId, count: unseen?.get?.(`${contact.id}|${channel.code}`) || 0 };
    if (!target?.dealId) return null;
    const count = target.count || 0;
    const active =
      !!open &&
      Number(open.deal_id) === Number(target.dealId) &&
      Number(open.contact_id) === Number(contact.id) &&
      open.channel === channel.code;
    return (
      <button
        key={channel.code}
        type="button"
        className={'comms-channel-btn btn btn-icon btn-sm' + (active ? ' active' : '')}
        aria-pressed={active}
        aria-label={t('{0}: {1}', { 0: channel.title || channel.code, 1: contact.name })}
        title={crmWriteLabel(channel)}
        onClick={() => openChat({ deal_id: target.dealId, contact_id: contact.id, channel: channel.code })}
      >
        <ChannelIcon code={channel.code} />
        {count > 0 && <span className="comms-badge">{count > 99 ? '99+' : count}</span>}
      </button>
    );
  });
}

// письмо контакту из CRM: значок конверта открывает вкладку «Почта» окна чата; без ящика — null
export function MailButton({ auth, dealId = null, contact, unseen = null }) {
  const open = useChat().open;
  if (!dealId || !contact?.email || !canOpenChat(auth) || !mailboxes(auth).length) return null;
  const count = unseen?.get?.(`${contact.id}|email`) || 0;
  const active =
    !!open &&
    Number(open.deal_id) === Number(dealId) &&
    open.channel === 'email' &&
    Number(open.contact_id) === Number(contact.id);
  return (
    <button
      type="button"
      className={'comms-channel-btn btn btn-icon btn-sm' + (active ? ' active' : '')}
      aria-pressed={active}
      aria-label={t('Написать письмо: {0}', { 0: contact.name })}
      title={t('Письмо из CRM: {0}', { 0: contact.email })}
      onClick={() => openChat({ deal_id: dealId, contact_id: contact.id, channel: 'email' })}
    >
      <ChannelIcon code="email" />
      {count > 0 && <span className="comms-badge">{count > 99 ? '99+' : count}</span>}
    </button>
  );
}
