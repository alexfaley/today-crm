// today CRM: письма из почтового подключения. В ленте — письмо карточкой: тема, «от → кому», копия,
// начало текста, свёрнутая цитата «›», файлы, «Ответить», «Ответить всем», «Письмо целиком». Полоса слева: зелёная —
// входящее, синяя — наше. В окне чата (вкладка «Почта») — цепочка писем и поле ответа с «Кому», «Копия», «Тема».
// Письмо показываем только текстом: HTML письма сервер превращает в текст, ссылки и картинки из письма не грузятся
import { useState } from 'react';
import { t } from './i18n.js';
import { api } from './api.js';
import { journalTime } from './journal-date.js';
import { openChat } from './chat-open.js';
import Select from './Select.jsx';
import { dayLabel, timeOf, tickOf } from './comms-view.js';
import {
  parseAddressInput,
  peopleText,
  personName,
  personText,
  quoteLine,
  replyPeople,
  replySubject,
  splitQuote,
  threadNote,
} from './mail-view.js';
import AttachmentThumbs from './AttachmentThumbs.jsx';
import { Email, Refresh } from './icons.jsx';
import './comms.css';

// тело письма: своё и свёрнутая цитата «›»; full — письмо целиком. Блоки — div: правила абзацев ленты не трогают письмо
function MailText({ row, full }) {
  const { own, quote } = splitQuote(row.body);
  return (
    <>
      {full ? (
        <div className="comms-mail-text is-full">{row.body}</div>
      ) : (
        <>
          {own && <div className="comms-mail-text">{own}</div>}
          {quote && (
            <div className="comms-mail-quote" title={t('Цитата прежнего письма')}>
              › {quoteLine(quote)}
            </div>
          )}
        </>
      )}
      <AttachmentThumbs files={row.attachments || []} />
    </>
  );
}
// «Письмо целиком» нужно, когда есть цитата или длинный текст
const hasMore = row => {
  const { own, quote } = splitQuote(row.body);
  return !!quote || own.length > 300 || own.split('\n').length > 6;
};
function MoreButton({ row, full, onFull }) {
  if (!full && !hasMore(row)) return null;
  return (
    <button type="button" className="comms-mail-more" aria-expanded={full} onClick={onFull}>
      {full ? t('Свернуть письмо') : t('Письмо целиком')}
    </button>
  );
}

function MailFail({ row, onRetry, retrying }) {
  if (row.direction !== 'outgoing' || row.status !== 'failed') return null;
  return (
    <div className="comms-fail">
      <span>{t('не отправлено: {0}', { 0: row.error_text || t('ошибка почты') })}</span>
      {onRetry && (
        <button type="button" className="btn btn-sm" disabled={retrying} onClick={() => onRetry(row)}>
          <Refresh size="sm" /> {t('Повторить')}
        </button>
      )}
    </div>
  );
}

// начало своего текста письма для строки ленты: первая непустая строка; длину режет строка ленты (многоточие)
const peek = row => ((splitQuote(row.body).own || '').split('\n').find(text => text.trim()) || '').trim();

// письмо в ленте сделки. reply — можно ответить и повторить неотправленное (есть ящик и право писать в сделку);
// «Повторить» — тот же маршрут, что в окне чата
export default function MailEntry({ item: row, dealId, reply = false, star = null, onChanged, onError }) {
  const [full, setFull] = useState(false);
  // письмо в ленте — одной строкой: тема и начало текста; карточка с ответом — по щелчку
  const [open, setOpen] = useState(false);
  const [fixed, setFixed] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const item = fixed?.id === row.id && fixed.base === row ? { ...row, ...fixed.next } : row;
  const retry = async () => {
    setRetrying(true);
    try {
      const next = await api(`/deals/${dealId}/communications/${row.id}/retry`, { method: 'POST' });
      setFixed({ id: row.id, base: row, next });
      await onChanged?.();
    } catch (error) {
      onError?.(error);
    } finally {
      setRetrying(false);
    }
  };
  const mail = item.mail || {};
  const incoming = item.direction === 'incoming';
  const note = threadNote(item);
  const tick = !incoming && item.status && item.status !== 'sent' ? tickOf(item.status) : null;
  const answer = all =>
    openChat({ deal_id: dealId, channel: 'email', thread: item.thread || null, reply: { id: item.id, all } });
  return (
    <div className={'timeline-item deal-communication comms-mail' + (item.important ? ' is-important' : '')}>
      <div className="comms-call-main">
        <div className="journal-line comms-call-line">
          <span className="comms-line-text">
            <time>{journalTime(item.created_at)}</time>{' '}
            <b>{incoming ? personName(mail.from) || item.author || t('Система') : item.author || t('Система')}</b>{' '}
            <strong className="comms-call-title">{incoming ? t('Входящее письмо') : t('Исходящее письмо')}</strong>
            {note && <span className="comms-call-meta"> · {note}</span>}
            {tick && <span className={'comms-call-meta comms-tick is-' + tick.status}> · {tick.title}</span>}{' '}
            <span
              role="button"
              tabIndex={0}
              className="comms-mail-peek"
              aria-expanded={open}
              title={open ? t('Свернуть письмо') : t('Открыть письмо')}
              onClick={() => setOpen(value => !value)}
              onKeyDown={event => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                setOpen(value => !value);
              }}
            >
              <b>{item.subject || t('Без темы')}</b>
              {!open && peek(item) && <span>: {peek(item)}</span>}
            </span>
          </span>
        </div>
        {open && (
          <div className={'comms-mail-card ' + (incoming ? 'is-in' : 'is-out')}>
            <b className="comms-mail-subject">{item.subject || t('Без темы')}</b>
            <span className="comms-mail-route">
              {personText(mail.from)} → {peopleText(mail.to)}
              {mail.cc?.length > 0 && <span>{` · ${t('копия')}: ${peopleText(mail.cc)}`}</span>}
            </span>
            <MailText row={item} full={full} />
            <div className="comms-mail-actions">
              {reply && (
                <>
                  <button type="button" className="btn btn-sm" onClick={() => answer(false)}>
                    <Email size="sm" /> {t('Ответить')}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => answer(true)}>
                    {t('Ответить всем')}
                  </button>
                </>
              )}
              <MoreButton row={item} full={full} onFull={() => setFull(open => !open)} />
            </div>
          </div>
        )}
        <MailFail row={item} onRetry={reply ? retry : null} retrying={retrying} />
      </div>
      {star}
    </div>
  );
}

// письмо в окне чата: шапка «кто → кому, когда», тема, текст, файлы, ответ
export function MailLetter({ row, onReply, onRetry, retrying }) {
  const [full, setFull] = useState(false);
  const mail = row.mail || {};
  const incoming = row.direction === 'incoming';
  const tick = !incoming ? tickOf(row.status) : null;
  return (
    <article className={'comms-mail-card is-letter ' + (incoming ? 'is-in' : 'is-out')}>
      <header className="comms-mail-head">
        <span>
          <b>{incoming ? personName(mail.from) : row.author || personName(mail.from)}</b> → {peopleText(mail.to)}
          {mail.cc?.length > 0 && <small>{` · ${t('копия')}: ${peopleText(mail.cc)}`}</small>}
        </span>
        <time>
          {dayLabel(row.created_at)}, {timeOf(row.created_at)}
          {tick && (
            <span className={'comms-tick is-' + tick.status} title={tick.title} aria-label={tick.title}>
              {' '}
              {tick.mark}
            </span>
          )}
        </time>
      </header>
      <b className="comms-mail-subject">{row.subject || t('Без темы')}</b>
      <MailText row={row} full={full} />
      <div className="comms-mail-actions">
        <MoreButton row={row} full={full} onFull={() => setFull(open => !open)} />
        {onReply && (
          <>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onReply(row, false)}>
              {t('Ответить')}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onReply(row, true)}>
              {t('Ответить всем')}
            </button>
          </>
        )}
      </div>
      <MailFail row={row} onRetry={onRetry} retrying={retrying} />
    </article>
  );
}

// поле письма в окне чата: «Кому», «Копия», «Тема» над общим полем текста и файлами окна. draft — на что отвечаем:
// { reply: письмо, all } или { contact } (новое письмо контакту). typed — сотрудник видит адреса и может их править.
// Ответ — тело для POST /deals/:id/messages без текста и файлов (их добавляет окно)
export function useMailDraft({ draft, mailbox, typed }) {
  const reply = draft?.reply || null;
  const people = reply ? replyPeople(reply, draft.all, mailbox?.mailbox) : { to: [], cc: [] };
  const startTo = reply ? peopleText(people.to) : draft?.contact?.email || '';
  const startCc = peopleText(people.cc);
  const startSubject = reply ? replySubject(reply.subject) : '';
  const [state, setState] = useState({ key: null });
  const key = `${reply?.id || 'new'}|${draft?.all ? 1 : 0}|${draft?.contact?.id || ''}`;
  // другое письмо для ответа — поля заново
  const current =
    state.key === key ? state : { key, to: startTo, cc: startCc, subject: startSubject, ccOpen: !!startCc };
  if (current !== state) setState(current);
  const change = patch => setState(prev => ({ ...(prev.key === key ? prev : current), ...patch }));
  const body = () => {
    const out = { channel: 'email', subject: current.subject, ...(mailbox ? { link_id: mailbox.id } : {}) };
    if (reply) {
      out.reply_to_id = reply.id;
      out.reply_all = !!draft.all;
    }
    const edited = current.to !== startTo || current.cc !== startCc;
    if (typed && (edited || (!reply && !draft?.contact?.id))) {
      const to = parseAddressInput(current.to);
      const cc = parseAddressInput(current.cc);
      const bad = [...to.bad, ...cc.bad];
      if (bad.length) throw new Error(t('Проверьте адрес: {0}', { 0: bad[0] }));
      out.to = to.list;
      out.cc = cc.list;
    } else if (!reply) out.contact_id = draft?.contact?.id;
    return out;
  };
  return { ...current, change, body, startTo };
}

// поля письма; boxes — ящики для выбора «От» (новое письмо, ящиков больше одного), иначе подпись «пишем с …»
export function MailFields({ mail, typed, mailbox, boxes = null, onMailbox }) {
  const pick = boxes && boxes.length > 1 && mailbox;
  return (
    <div className="comms-mail-fields">
      {pick && (
        <div className="comms-mail-row">
          <span>{t('От')}</span>
          <Select
            className="field"
            value={String(mailbox.id)}
            onChange={event => onMailbox?.(Number(event.target.value))}
            aria-label={t('От')}
            placement="up"
          >
            {boxes.map(box => (
              <option key={box.id} value={String(box.id)}>
                {box.name && box.name !== box.mailbox ? `${box.mailbox} (${box.name})` : box.mailbox}
              </option>
            ))}
          </Select>
        </div>
      )}
      <label>
        <span>{t('Кому')}</span>
        {typed ? (
          <input
            className="field"
            value={mail.to}
            onChange={event => mail.change({ to: event.target.value })}
            aria-label={t('Кому')}
          />
        ) : (
          <b>{mail.startTo || t('скрыто')}</b>
        )}
        {typed && !mail.ccOpen && (
          <button type="button" className="comms-mail-more" onClick={() => mail.change({ ccOpen: true })}>
            {t('Копия')}
          </button>
        )}
      </label>
      {(mail.ccOpen || (!typed && mail.cc)) && (
        <label>
          <span>{t('Копия')}</span>
          {typed ? (
            <input
              className="field"
              value={mail.cc}
              onChange={event => mail.change({ cc: event.target.value })}
              aria-label={t('Копия')}
            />
          ) : (
            <b>{mail.cc}</b>
          )}
        </label>
      )}
      <label>
        <span>{t('Тема')}</span>
        <input
          className="field"
          value={mail.subject}
          maxLength={255}
          onChange={event => mail.change({ subject: event.target.value })}
          aria-label={t('Тема')}
        />
      </label>
    </div>
  );
}
