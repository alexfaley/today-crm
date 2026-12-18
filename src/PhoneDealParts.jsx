// today CRM, телефон: части карточки сделки (вариант «Г»). Строка «контакт · должность · бюджет»
// и три одинаковые кнопки «Позвонить / Написать / Почта»; «Написать» открывает мессенджер — у людей разные, поэтому
// список того, что есть у контакта (Telegram, WhatsApp, SMS), последний выбор — первым. Под полями — открытые задачи.
import { useState } from 'react';
import { t } from './i18n.js';
import { money } from './money.js';
import { telLink } from './phone-mask.js';
import { openTasksOrder } from './deal-feed.js';
import { OpenTaskRow } from './DealOpenTasks.jsx';
import { Add, Call, ChevronRight, Close, Email, Send } from './icons.jsx';
import { firstPhone } from './MobileParts.jsx';
import { readLocal, writeLocal } from './storage.js';
import { TELEGRAM_FIELD, WHATSAPP_FIELD } from './contact-details.js';
import { canCallService, canOpenChat, mailboxes, writeChannels } from './access.js';
import { openChat } from './chat-open.js';
import { crmWriteLabel, requestCall, useCallStatus } from './CommsActions.jsx';
import { ChannelIcon } from './CommsParts.jsx';

const LAST_MESSENGER = 'today-crm-messenger';
const field = (contact, pattern) =>
  (contact?.custom_fields || []).find(f => pattern.test(f.name || '') && String(f.value || '').trim())?.value || '';
// ник Telegram из поля контакта: «@nick», «t.me/nick», «https://t.me/nick»
export const telegramNick = raw =>
  String(raw || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^(t\.me|telegram\.me)\//i, '')
    .replace(/^@/, '')
    .split(/[/?\s]/)[0];

// куда можно написать контакту
export function messengers(contact) {
  const out = [];
  const nick = telegramNick(field(contact, TELEGRAM_FIELD));
  if (nick) out.push({ key: 'telegram', label: 'Telegram', href: `https://t.me/${nick}` });
  const phone = firstPhone(contact?.phone).replace(/[^\d]/g, '');
  const whatsapp = field(contact, WHATSAPP_FIELD).replace(/[^\d]/g, '') || phone;
  if (whatsapp) out.push({ key: 'whatsapp', label: 'WhatsApp', href: `https://wa.me/${whatsapp}` });
  if (phone) out.push({ key: 'sms', label: t('SMS'), href: `sms:+${phone}` });
  const last = readLocal(LAST_MESSENGER) || '';
  return out.sort((a, b) => (b.key === last) - (a.key === last));
}

// кнопки связи для любой карточки: человек или компания, телефон, почта, куда написать.
// comms — звонки и переписка из CRM: { auth, dealId, contactId, onError }. «Позвонить» остаётся tel:,
// при подключённой телефонии открывает меню «Через телефонию» / «С этого телефона»; «Написать» — сначала каналы CRM.
// «Почта» — письмо из CRM в окне чата, когда у сотрудника есть ящик для писем; без ящика — mailto.
// mailChat — { auth, dealId, contactId } для карточки контакта (сделка, где открыть окно); у сделки — comms
export function PhoneActions({ who, phone, email, write, info, comms = null, mailChat = null }) {
  const [sheet, setSheet] = useState(false),
    [callSheet, setCallSheet] = useState(false);
  const [status, showStatus] = useCallStatus();
  const call = telLink(firstPhone(phone));
  const viaService = !!comms?.dealId && canCallService(comms.auth);
  const crm = comms?.dealId ? writeChannels(comms.auth) : [];
  const ways = write.length + crm.length;
  const callService = async () => {
    setCallSheet(false);
    try {
      await requestCall(comms.dealId, comms.contactId);
      showStatus();
    } catch (error) {
      comms.onError?.(error);
    }
  };
  const mail = String(email || '')
    .trim()
    .replace(/[\r\n?#]/g, '');
  const mailTo = mailChat || comms;
  const crmMail = !!mail && !!mailTo?.dealId && canOpenChat(mailTo.auth) && mailboxes(mailTo.auth).length > 0;
  return (
    <div className="phone-contact">
      {info && <p className="phone-contact-line">{info}</p>}
      <div className="phone-actions">
        <a
          className={'phone-action is-main' + (call || viaService ? '' : ' is-off')}
          href={call || undefined}
          aria-disabled={!call && !viaService}
          onClick={event => {
            if (!viaService) return;
            event.preventDefault();
            setCallSheet(true);
          }}
        >
          <Call size="md" />
          {t('Позвонить')}
        </a>
        <button
          type="button"
          className={'phone-action' + (ways ? '' : ' is-off')}
          disabled={!ways}
          onClick={() => setSheet(true)}
        >
          <Send size="md" />
          {t('Написать')}
        </button>
        {crmMail ? (
          <button
            type="button"
            className="phone-action"
            onClick={() => openChat({ deal_id: mailTo.dealId, contact_id: mailTo.contactId ?? null, channel: 'email' })}
          >
            <Email size="md" />
            {t('Почта')}
          </button>
        ) : (
          <a
            className={'phone-action' + (mail ? '' : ' is-off')}
            href={mail ? `mailto:${mail}` : undefined}
            aria-disabled={!mail}
          >
            <Email size="md" />
            {t('Почта')}
          </a>
        )}
      </div>
      {status && (
        <p className="phone-comms-status" role="status">
          {status}
        </p>
      )}
      {callSheet && (
        <div className="phone-sheet-backdrop" onClick={() => setCallSheet(false)}>
          <div
            className="phone-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={t('Позвонить')}
            onClick={e => e.stopPropagation()}
          >
            <div className="phone-sheet-head">
              <b>{t('Позвонить: {0}', { 0: who || '' })}</b>
              <button type="button" aria-label={t('Закрыть')} onClick={() => setCallSheet(false)}>
                <Close size="md" />
              </button>
            </div>
            <button type="button" className="phone-sheet-item is-action" onClick={callService}>
              <span>
                {t('Через телефонию')}
                <small>{t('сервис соединит, запись попадёт в ленту')}</small>
              </span>
              <ChevronRight size="sm" />
            </button>
            {call && (
              <a className="phone-sheet-item" href={call} onClick={() => setCallSheet(false)}>
                {t('С этого телефона')}
                <ChevronRight size="sm" />
              </a>
            )}
          </div>
        </div>
      )}
      {sheet && (
        <div className="phone-sheet-backdrop" onClick={() => setSheet(false)}>
          <div
            className="phone-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={t('Написать')}
            onClick={e => e.stopPropagation()}
          >
            <div className="phone-sheet-head">
              <b>{t('Написать: {0}', { 0: who || '' })}</b>
              <button type="button" aria-label={t('Закрыть')} onClick={() => setSheet(false)}>
                <Close size="md" />
              </button>
            </div>
            {crm.map(channel => (
              <button
                key={'crm-' + channel.code}
                type="button"
                className="phone-sheet-item is-action"
                onClick={() => {
                  setSheet(false);
                  openChat({ deal_id: comms.dealId, contact_id: comms.contactId ?? null, channel: channel.code });
                }}
              >
                <span className="comms-menu-item">
                  <ChannelIcon code={channel.code} />
                  {crmWriteLabel(channel)}
                </span>
                <ChevronRight size="sm" />
              </button>
            ))}
            {write.map(m => (
              <a
                key={m.key}
                className="phone-sheet-item"
                href={m.href}
                target={m.key === 'sms' ? undefined : '_blank'}
                rel="noreferrer"
                onClick={() => {
                  writeLocal(LAST_MESSENGER, m.key);
                  setSheet(false);
                }}
              >
                {m.label}
                <ChevronRight size="sm" />
              </a>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function PhoneContactBar({ deal, auth = null, onError }) {
  const contact = (deal.contacts || []).find(c => c.id === deal.contact_id) || (deal.contacts || [])[0] || null;
  const info = [contact?.name || deal.company_name, contact?.position, deal.price ? money(deal.price) : '']
    .filter(Boolean)
    .join(' · ');
  return (
    <PhoneActions
      who={contact?.name || ''}
      phone={contact?.phone || deal.company_phone}
      email={contact?.email || deal.company_email}
      write={messengers(contact)}
      info={info}
      comms={{ auth, dealId: deal.id, contactId: contact?.id ?? null, onError }}
    />
  );
}

// открытые задачи под полями сделки, контакта, компании: «Готово» с результатом, «+ задача»,
// «Завершённые · N» — во вкладку «Задачи»
export function PhoneDealTasks({ deal, tasks = deal?.tasks || [], onComplete, onImportant, onAdd, onDone }) {
  const open = openTasksOrder(tasks).filter(task => !task.completed_at);
  const done = tasks.filter(task => task.completed_at).length;
  return (
    <section className="phone-tasks">
      <h3>
        {t('Задачи · {0}', { 0: open.length })}
        {onAdd && (
          <button type="button" onClick={onAdd}>
            <Add size="sm" /> {t('задача')}
          </button>
        )}
      </h3>
      {open.length ? (
        <ul className="open-tasks phone-task-list">
          {open.map(task => (
            <OpenTaskRow key={task.id} task={task} compact onComplete={onComplete} onImportant={onImportant} />
          ))}
        </ul>
      ) : (
        <p className="phone-tasks-empty">{t('Открытых задач нет.')}</p>
      )}
      {done > 0 && (
        <button type="button" className="phone-tasks-done" onClick={onDone}>
          {t('Завершённые · {0}', { 0: done })} <ChevronRight size="sm" />
        </button>
      )}
    </section>
  );
}
