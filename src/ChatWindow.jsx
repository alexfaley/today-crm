import { DialogIdentity } from './DialogAccounts.jsx';
import { followTelegramLink } from './telegram.js';
// today CRM: окно чата (описание — «Окно чата»). Справа, как быстрое окно сделки, поверх страницы без затемнения:
// карточка под окном работает. Шапка (сделка, этап, ответственный; «↗», «—», «×»), вкладки — разговоры сделки
// со счётчиком новых, «+» — переписка с контактом сделки в канале. История страницами (последние 50, раньше —
// прокруткой вверх), над новыми — разделитель «N новых», окно открывается на нём. Ответ: скрепка, поле, «Отправить»;
// Enter отправляет, Shift+Enter переносит строку; скриншот из буфера и перетащенный файл — вложение с превью.
// Черновик — на каждый разговор (src/chat-store.js). Новые приходят через ждущий запрос (src/comms-live.js).
// Вкладка «Почта»: письма ящика цепочкой (src/CommsMail.jsx), над полем — «Кому», «Копия», «Тема»;
// письмо уходит по Cmd+Enter или кнопкой. Ленивый кусок: в главном наборе только плашки (src/ChatDock.jsx)
import { Fragment, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { t, tn } from './i18n.js';
import { api, apiPage } from './api.js';
import { useDismiss } from './use-dismiss.js';
import { canAddressPeer, canAttachChatFiles, mailboxes, accountStatus, useMessengerAccounts } from './access.js';
import { chatStore } from './chat-store.js';
import { onCommsEvents } from './comms-live.js';
import { tabName, unseenStart, virtualRange, VIRTUAL_FROM } from './chat-view.js';
import { channelTitle, dayLabel, dayOf } from './comms-view.js';
import { Bubble } from './CommsThread.jsx';
import { ChannelIcon } from './CommsParts.jsx';
import { MailFields, MailLetter, useMailDraft } from './CommsMail.jsx';
import MessageTemplates from './MessageTemplates.jsx';
import { mailDraftFor } from './mail-view.js';
import { MAX_FILE_BYTES, uploadAttachment } from './deal-files.js';
import { pastedName, shrinkImage } from './chat-image.js';
import { Add, ArrowDown, Attach, Back, Close, Minimize, OpenOut, Send } from './icons.jsx';
import './chat.css';

const PAGE = 50;
const SEEN_GAP_MS = 5000;
// поверх окна чата что-то открыто (окно с затемнением, меню, список): Esc — его
const OVER = '[aria-modal="true"], [class*="backdrop"], [class*="scrim"], [role="menu"], [role="listbox"]';
const QUOTE_CHARS = 80;
const BOTTOM_GAP = 40;
const OLDER_AT = 80;

// вложения до отправки и время последней отметки «прочитано» — на разговор, пока открыта вкладка браузера
const pending = new Map();
const seenAt = new Map();
let fileSeq = 0;

const sizeText = bytes =>
  bytes >= 1024 * 1024
    ? t('{0} МБ', { 0: (bytes / 1024 / 1024).toFixed(1).replace('.0', '') })
    : t('{0} КБ', { 0: Math.max(1, Math.round(bytes / 1024)) });
const firstName = name => String(name || '').split(/\s+/)[0];
const quoteText = text => {
  const value = String(text || '');
  return value.length > QUOTE_CHARS ? value.slice(0, QUOTE_CHARS) + '…' : value;
};

// разговор, на котором открыть окно: по ключу, по контакту и каналу, иначе первый с новыми или самый свежий
function pick(info, target) {
  const list = info.conversations;
  if (target.thread) return list.find(item => item.thread === target.thread) || null;
  if (target.contact_id && target.channel)
    return (
      list.find(item => item.contact_id === target.contact_id && item.channel === target.channel) ||
      // почта — один разговор на ящик: письмо контакту пишется во вкладке «Почта» сделки
      (target.channel === 'email' ? list.find(item => item.channel === 'email') : null) ||
      null
    );
  const pool = target.channel ? list.filter(item => item.channel === target.channel) : list;
  return pool.find(item => item.unseen > 0) || pool[0] || null;
}

// клавиатура телефона: окно во всю видимую часть экрана над ней (как PhoneSheet)
function useViewport(phone) {
  const [box, setBox] = useState(null);
  useEffect(() => {
    const view = window.visualViewport;
    if (!phone || !view) return undefined;
    const update = () => setBox({ top: view.offsetTop, height: view.height });
    update();
    view.addEventListener('resize', update);
    view.addEventListener('scroll', update);
    return () => {
      view.removeEventListener('resize', update);
      view.removeEventListener('scroll', update);
    };
  }, [phone]);
  return box;
}

function PlusMenu({ info, channels, onPick, onClose, menuRef }) {
  const exists = (contact, code) =>
    code !== 'email' && info.conversations.find(item => item.contact_id === contact.id && item.channel === code);
  return (
    <div className="menu-panel chatw-plus-menu" role="menu" aria-label={t('Новая переписка')} ref={menuRef}>
      {info.contacts.length === 0 && <span className="chatw-menu-note">{t('В сделке нет контактов')}</span>}
      {info.contacts.map((contact, index) => (
        <Fragment key={contact.id}>
          {index > 0 && <span className="menu-sep" role="separator" />}
          <span className="chatw-menu-head">{contact.name}</span>
          {channels.map(channel => {
            const conversation = exists(contact, channel.code);
            const peer = contact.peers.find(item => item.channel === channel.code);
            const mail = channel.code === 'email';
            const reachable = mail ? contact.has_email : !!conversation || !!peer || contact.has_phone;
            const address = mail ? contact.email : conversation?.peer || peer?.peer || contact.phone;
            const note = conversation
              ? t('переписка есть')
              : mail
                ? reachable
                  ? t('написать письмо')
                  : t('почты нет · добавить в карточку')
                : reachable
                  ? t('начать переписку')
                  : channel.code === 'telegram'
                    ? t('логина нет · добавить в карточку')
                    : t('номера нет · добавить в карточку');
            return (
              <button
                key={channel.code}
                type="button"
                role="menuitem"
                disabled={!reachable}
                onClick={() => {
                  onClose();
                  onPick(
                    conversation ? { thread: conversation.thread } : { contact_id: contact.id, channel: channel.code },
                  );
                }}
              >
                <span className="chatw-menu-item">
                  <ChannelIcon code={channel.code} />
                  <span>
                    <span className="chatw-menu-title">{channel.title || channelTitle(channel.code)}</span>
                    <small>
                      {address ? `${address} · ` : ''}
                      {note}
                    </small>
                  </span>
                </span>
              </button>
            );
          })}
        </Fragment>
      ))}
    </div>
  );
}

export default function ChatWindow({
  target,
  auth,
  phone = false,
  showOpenDeal = true,
  onBack,
  onMinimize,
  onClose,
  // окно встроено в раздел «Диалоги» (src/DialogsPage.jsx): не плавает, не сворачивается, а какой разговор открыт,
  // хранит сам раздел (onDescribe), а не общее хранилище окна чата
  embedded = false,
  dialogColors,
  origin,
  accounts,
  onDescribe,
  onOpenDeal,
  onError,
}) {
  const dealId = target.deal_id;
  const [info, setInfo] = useState(null),
    [rows, setRows] = useState([]),
    [before, setBefore] = useState(null),
    [loading, setLoading] = useState(false),
    [divider, setDivider] = useState(null),
    [fresh, setFresh] = useState(0),
    [atBottom, setAtBottom] = useState(true),
    [text, setText] = useState(() => chatStore.draft(target.key)),
    [files, setFiles] = useState(() => pending.get(target.key) || []),
    [replyTo, setReplyTo] = useState(null),
    [mailReply, setMailReply] = useState(() => target.reply || null),
    [mailLoaded, setMailLoaded] = useState(null),
    [boxId, setBoxId] = useState(null),
    [sending, setSending] = useState(false),
    [retrying, setRetrying] = useState(null),
    [plus, setPlus] = useState(false),
    [drag, setDrag] = useState(false),
    [view, setView] = useState({ top: 0, height: 0 });
  const describe = useCallback(patch => (onDescribe ? onDescribe(patch) : chatStore.describe(patch)), [onDescribe]);
  const bodyRef = useRef(null),
    inputRef = useRef(null),
    fileRef = useRef(null),
    plusRef = useRef(null),
    menuRef = useRef(null),
    rootRef = useRef(null),
    dragDepth = useRef(0),
    heights = useRef(new Map()),
    anchor = useRef(null),
    stick = useRef(true),
    placed = useRef(null),
    loadingOlder = useRef(false),
    prepended = useRef(null);
  const box = useViewport(phone);
  useDismiss(plus, () => setPlus(false), [plusRef, menuRef], { escapeFirst: true });

  const conversation = info ? pick(info, target) : null;
  const isNew = !!info && !conversation && !target.thread && !!target.contact_id && !!target.channel;
  // «Ответить» на письмо без разговора (письмо без ящика, например перенесённое из amo), а в сделке писем ящиков
  // нет: окно почты с черновиком ответа, отправка заводит разговор ящика
  const replyOnly = !!info && !conversation && !target.thread && target.channel === 'email' && !!target.reply;
  const thread = conversation?.thread || null;
  const channel = conversation?.channel || (isNew || replyOnly ? target.channel : null);
  const contactId = conversation?.contact_id ?? (isNew ? target.contact_id : null);
  const contact = info?.contacts.find(item => item.id === contactId) || null;
  const ownAccounts = useMessengerAccounts(auth, api, !accounts);
  const { channels, refresh: refreshAccounts } = accounts || ownAccounts;
  const account = channels.find(item => item.code === channel);
  const blocked = account?.status === 'reauth' || account?.remaining === 0;
  const low = account?.remaining != null && account.remaining <= Math.max(5, account.daily_limit / 10);
  // почта: ответ — с ящика разговора (общего или своего личного); новое письмо — с ящика разговора или первого
  // доступного, другой ящик выбирают в поле «От» (boxId)
  const isMail = channel === 'email';
  const boxes = mailboxes(auth);
  const convBox = isMail
    ? (conversation ? boxes.find(item => item.id === conversation.link_id) : boxes[0]) || null
    : null;
  const menuChannels = boxes.length ? [...channels, { code: 'email', title: t('Почта') }] : channels;
  const writable = isMail ? !!convBox : !!account;
  // кому уйдёт ответ: собеседнику по номеру или нику (с контактными данными), иначе контакту переписки
  const recipient = isMail
    ? {}
    : isNew
      ? { contact_id: contactId }
      : conversation?.peer && canAddressPeer(auth)
        ? { to: conversation.peer }
        : conversation?.telegram_group
          ? { reply_to_id: conversation.last_id }
          : conversation?.contact_id
            ? { contact_id: conversation.contact_id }
            : null;

  // разговоры сделки: вкладки, шапка, меню «+»
  const loadInfo = useCallback(async () => {
    try {
      setInfo(await api(`/deals/${dealId}/conversations`));
    } catch (error) {
      onError?.(error);
    }
  }, [dealId, onError]);
  useEffect(() => {
    setInfo(null);
    loadInfo();
  }, [loadInfo]);

  // окно нашло разговор — ключ, контакт и канал в состоянии окна (черновик, плашка, подсветка значка у контакта)
  const title = conversation
    ? conversation.contact_name || conversation.peer || channelTitle(conversation.channel)
    : contact?.name || '';
  useEffect(() => {
    if (!info) return;
    describe({
      thread,
      contact_id: contactId,
      channel,
      title,
      deal_name: info.deal?.name || '',
      last_text: conversation?.last_text || '',
      last_direction: conversation?.last_direction || '',
      unseen: conversation?.unseen || 0,
    });
  }, [info, thread, contactId, channel, title, conversation, describe]);

  // черновик и вложения своего разговора
  const key = target.key;
  useEffect(() => {
    setText(chatStore.draft(key));
    setFiles(pending.get(key) || []);
    setReplyTo(null);
  }, [key]);
  // «Ответить» у письма в ленте: поле ответа на это письмо
  useEffect(() => {
    setMailReply(target.reply || null);
  }, [target.reply]);
  const changeText = value => {
    setText(value);
    chatStore.setDraft(key, value);
  };
  const changeFiles = next => {
    if (next.length) pending.set(key, next);
    else pending.delete(key);
    setFiles(next);
  };

  // история разговора: последняя страница; окно встаёт на «N новых» или вниз
  useEffect(() => {
    let live = true;
    setRows([]);
    setBefore(null);
    setDivider(null);
    setFresh(0);
    heights.current = new Map();
    placed.current = null;
    stick.current = true;
    if (!thread) return undefined;
    setLoading(true);
    apiPage(`/deals/${dealId}/communications?thread=${encodeURIComponent(thread)}&limit=${PAGE}`)
      .then(page => {
        if (!live) return;
        const list = [...page.items].reverse();
        setRows(list);
        setBefore(page.before);
        setDivider(unseenStart(list));
      })
      .catch(error => live && onError?.(error))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [dealId, thread, onError]);

  // раньше: следующая страница сверху, читаемое место не сдвигается (layout-эффект ниже)
  const loadOlder = useCallback(async () => {
    if (!thread || before == null || loadingOlder.current) return;
    loadingOlder.current = true;
    try {
      const page = await apiPage(
        `/deals/${dealId}/communications?thread=${encodeURIComponent(thread)}&before=${before}&limit=${PAGE}`,
      );
      // высота истории до вставки: после неё прокрутка сдвигается на добавленное (и в длинной истории, где
      // прежних строк в разметке может не быть)
      const el = bodyRef.current;
      if (el && page.items.length) prepended.current = { height: el.scrollHeight, top: el.scrollTop };
      setRows(list => {
        const known = new Set(list.map(row => row.id));
        return [...page.items.filter(row => !known.has(row.id)).reverse(), ...list];
      });
      setBefore(page.before);
    } catch (error) {
      onError?.(error);
    } finally {
      loadingOlder.current = false;
    }
  }, [dealId, thread, before, onError]);

  // свежая страница после события: новые сообщения и новые статусы (галочки, ошибка) старых
  const refreshLatest = useCallback(async () => {
    if (!thread) return;
    try {
      const page = await apiPage(`/deals/${dealId}/communications?thread=${encodeURIComponent(thread)}&limit=${PAGE}`);
      setRows(list => {
        const byId = new Map(page.items.map(row => [row.id, row]));
        const last = list.at(-1)?.id ?? 0;
        const added = page.items.filter(row => row.id > last).reverse();
        const incoming = added.filter(row => row.direction === 'incoming').length;
        if (incoming && !stick.current) setFresh(count => count + incoming);
        return [...list.map(row => byId.get(row.id) || row), ...added];
      });
    } catch (error) {
      onError?.(error);
    }
  }, [dealId, thread, onError]);

  // живые события: сделка этого окна — перечитать вкладки и свежую страницу (пачкой)
  useEffect(() => {
    let timer = null;
    let latest = false;
    const stop = onCommsEvents(({ reset, events }) => {
      const own = events.filter(event => Number(event.deal_id) === Number(dealId));
      if (!reset && !own.length) return;
      // «прочитано» меняет только счётчики вкладок; новое сообщение или статус — ещё и историю
      if (reset || own.some(event => event.what !== 'seen')) latest = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        loadInfo();
        if (latest) refreshLatest();
        latest = false;
      }, 150);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [dealId, loadInfo, refreshLatest]);

  // «прочитано»: открыл переписку — новые гаснут у всех; не чаще раза в 5 с на разговор, только на видимой вкладке
  const unseen = conversation?.unseen || 0;
  const through = rows.at(-1)?.thread === thread ? rows.at(-1)?.id : null;
  useEffect(() => {
    if (!thread || !unseen || !through || import.meta.env.VITE_PUBLIC_DEMO === '1') return undefined;
    let timer = null;
    const mark = async () => {
      // не больше одного ждущего таймера: вкладку показали, пока таймер ждёт, — прежний снимается
      clearTimeout(timer);
      timer = null;
      if (document.visibilityState === 'hidden') return;
      const wait = (seenAt.get(thread) || 0) + SEEN_GAP_MS - Date.now();
      if (wait > 0) {
        timer = setTimeout(mark, wait);
        return;
      }
      seenAt.set(thread, Date.now());
      try {
        await api(`/deals/${dealId}/conversations/${encodeURIComponent(thread)}/seen`, {
          method: 'POST',
          body: { through_id: through },
        });
        setInfo(
          current =>
            current && {
              ...current,
              conversations: current.conversations.map(item =>
                item.thread === thread && item.last_id <= through ? { ...item, unseen: 0 } : item,
              ),
            },
        );
      } catch {
        // не отметилось — отметится при следующем открытии
      }
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', mark);
    };
  }, [dealId, thread, unseen, through]);

  // --- прокрутка: якорь читаемого места, низ, разделитель новых, длинная история ---
  const virtual = rows.length > VIRTUAL_FROM;
  const ids = rows.map(row => row.id);
  const range = virtual
    ? virtualRange(ids, heights.current, { scrollTop: view.top, viewHeight: view.height || 600 })
    : { start: 0, end: rows.length, top: 0, bottom: 0 };
  const remember = () => {
    const el = bodyRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_GAP;
    stick.current = bottom;
    setAtBottom(bottom);
    if (bottom) setFresh(0);
    const first = [...el.querySelectorAll('[data-row]')].find(row => row.offsetTop + row.offsetHeight > el.scrollTop);
    anchor.current = first ? { id: first.dataset.row, delta: first.offsetTop - el.scrollTop } : null;
  };
  const onScroll = () => {
    const el = bodyRef.current;
    remember();
    if (rows.length > VIRTUAL_FROM) setView({ top: el.scrollTop, height: el.clientHeight });
    if (el.scrollTop < OLDER_AT && before != null) loadOlder();
  };
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    // высоты показанных сообщений — для пустого места длинной истории
    for (const row of el.querySelectorAll('[data-row]')) heights.current.set(Number(row.dataset.row), row.offsetHeight);
    if (rows.length && placed.current !== thread) {
      // первое открытие разговора: на разделителе «N новых», иначе внизу
      placed.current = thread;
      const mark = divider && el.querySelector('[data-divider]');
      if (mark) {
        el.scrollTop = Math.max(0, mark.offsetTop - 8);
        stick.current = false;
      } else el.scrollTop = el.scrollHeight;
    } else if (prepended.current) {
      el.scrollTop = prepended.current.top + el.scrollHeight - prepended.current.height;
      prepended.current = null;
    } else if (stick.current) el.scrollTop = el.scrollHeight;
    else if (anchor.current) {
      const row = el.querySelector(`[data-row="${anchor.current.id}"]`);
      const shift = row ? row.offsetTop - el.scrollTop - anchor.current.delta : 0;
      if (shift) el.scrollTop += shift;
    }
    remember();
  });
  // высота истории (окно, клавиатура телефона) — для длинной истории
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setView({ top: el.scrollTop, height: el.clientHeight }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const toBottom = () => {
    const el = bodyRef.current;
    stick.current = true;
    setFresh(0);
    if (el) el.scrollTop = el.scrollHeight;
  };

  // --- вложения: скрепка, вставка из буфера, перетаскивание ---
  const attachable = writable && canAttachChatFiles(auth);
  const addFiles = async (list, pasted = false) => {
    const added = [];
    for (const raw of list) {
      let file = pasted && raw.type.startsWith('image/') ? pastedName(raw) : raw;
      if (file.type.startsWith('image/')) file = await shrinkImage(file);
      if (file.size > MAX_FILE_BYTES) {
        onError?.(new Error(t('Файл больше 15 МБ: {0}', { 0: file.name })));
        continue;
      }
      added.push({
        id: ++fileSeq,
        file,
        pasted,
        preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
      });
    }
    if (added.length) changeFiles([...(pending.get(key) || []), ...added]);
  };
  const dropFile = item => {
    if (item.preview) URL.revokeObjectURL(item.preview);
    changeFiles(files.filter(other => other.id !== item.id));
  };
  const onPaste = event => {
    if (!attachable) return;
    const list = [...(event.clipboardData?.files || [])];
    if (!list.length) return;
    event.preventDefault();
    addFiles(list, true);
  };
  const hasFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
  const dragProps = attachable
    ? {
        onDragEnter: event => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          dragDepth.current++;
          setDrag(true);
        },
        onDragOver: event => {
          if (hasFiles(event)) event.preventDefault();
        },
        onDragLeave: event => {
          if (!hasFiles(event)) return;
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (!dragDepth.current) setDrag(false);
        },
        onDrop: event => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          dragDepth.current = 0;
          setDrag(false);
          addFiles([...event.dataTransfer.files]);
        },
      }
    : {};

  // --- письмо: на что отвечаем ---
  // выбранное письмо (src/mail-view.js mailDraftFor); письмо контакту из «+» или значка у адреса; иначе ответ
  // на последнее входящее
  const letters = isMail ? rows : [];
  const mailContact = isMail && target.contact_id ? info?.contacts.find(item => item.id === target.contact_id) : null;
  const mailDraft = isMail
    ? mailDraftFor({ letters, reply: mailReply, loaded: mailLoaded, mailContact, contact })
    : null;
  // новое письмо можно отправить с другого ящика; ответ — только с ящика своего письма
  const newLetter = !!mailDraft && !mailDraft.reply;
  const mailbox = isMail
    ? (newLetter && boxId != null && boxes.find(item => item.id === boxId)) ||
      convBox ||
      (newLetter ? boxes[0] : null) ||
      null
    : null;
  const mail = useMailDraft({ draft: mailDraft, mailbox, typed: canAddressPeer(auth) });
  // «Ответить» у письма старше загруженных: грузим именно его (номер и разговор), другим письмом не подменяем. Письмо
  // без разговора (target.thread пуст) ищется по номеру в ленте сделки
  const replyScope = target.thread ? (thread ? `thread=${encodeURIComponent(thread)}&` : null) : '';
  const missingReply =
    isMail &&
    replyScope != null &&
    mailReply &&
    !loading &&
    !rows.some(row => row.id === mailReply.id) &&
    mailLoaded?.id !== mailReply.id
      ? mailReply.id
      : null;
  useEffect(() => {
    if (!missingReply) return undefined;
    let live = true;
    api(`/deals/${dealId}/communications?${replyScope}before=${missingReply + 1}&limit=1`)
      .then(list => {
        if (!live) return;
        if (list[0]?.id === missingReply && list[0].kind === 'email') setMailLoaded(list[0]);
        else {
          setMailReply(null);
          onError?.(new Error(t('Письмо не найдено')));
        }
      })
      .catch(error => {
        if (!live) return;
        setMailReply(null);
        onError?.(error);
      });
    return () => {
      live = false;
    };
  }, [missingReply, dealId, replyScope, onError]);

  // --- отправка ---
  const send = async () => {
    const body = text.trim();
    if (sending || blocked || !writable || !recipient || (isMail && !mailDraft) || (!body && !files.length)) return;
    setSending(true);
    try {
      // поля письма проверяются до загрузки файлов: неверный адрес — ошибка сразу
      const address = isMail ? mail.body() : { channel, ...recipient, ...(replyTo ? { reply_to_id: replyTo.id } : {}) };
      // загруженный файл помнит свой номер: после ошибки «Отправить» грузит только оставшиеся
      const attachment_ids = [];
      for (const item of files) {
        item.uploaded ??= (await uploadAttachment('deal', dealId, item.file)).id;
        attachment_ids.push(item.uploaded);
      }
      const row = await api(`/deals/${dealId}/messages`, {
        method: 'POST',
        body: { ...address, text: body, attachment_ids },
      });
      files.forEach(item => item.preview && URL.revokeObjectURL(item.preview));
      changeFiles([]);
      changeText('');
      setReplyTo(null);
      setMailReply(null);
      setMailLoaded(null);
      stick.current = true;
      // письмо с другого ящика — свой разговор: окно переходит на него
      if (row.thread && (isNew || row.thread !== thread)) describe({ thread: row.thread });
      else setRows(list => (list.some(item => item.id === row.id) ? list : [...list, row]));
      loadInfo();
    } catch (error) {
      // текст и файлы остаются: можно отправить ещё раз
      onError?.(error);
    } finally {
      if (account) void refreshAccounts();
      setSending(false);
      inputRef.current?.focus();
    }
  };
  const onKeyDown = event => {
    // письмо длинное: Enter переносит строку, отправляет Cmd+Enter (Ctrl+Enter)
    if (isMail) {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
        event.preventDefault();
        send();
      }
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };
  const retry = async row => {
    setRetrying(row.id);
    try {
      const next = await api(`/deals/${dealId}/communications/${row.id}/retry`, { method: 'POST' });
      setRows(list => list.map(item => (item.id === row.id ? { ...item, ...next } : item)));
    } catch (error) {
      onError?.(error);
    } finally {
      if (account) void refreshAccounts();
      setRetrying(null);
    }
  };

  // --- вид ---
  const deal = info?.deal;
  const byId = new Map(rows.map(row => [row.id, row]));
  const nameOf = row => (row.direction === 'incoming' ? contact?.name || row.peer || '' : row.author || t('Сотрудник'));
  const quoteOf = row => {
    const quoted = row.reply_to_id && byId.get(row.reply_to_id);
    return quoted ? { name: nameOf(quoted), text: quoteText(quoted.body) } : null;
  };
  const owner = deal?.owner_name || '';
  const sender = channel ? info?.senders?.[channel] || conversation?.link_name || '' : '';
  const shown = rows.slice(range.start, range.end);
  const whoAddress = isMail ? conversation?.peer || contact?.email : conversation?.peer || contact?.phone;
  const minimize = embedded ? null : phone ? onClose : onMinimize;
  // Esc сворачивает окно и тогда, когда фокус вне его: окно сверху, поверх ничего не открыто, фокус не в поле ввода
  // другой части экрана (у поля свой Esc). Внутри окна Esc ловит onKeyDown окна
  const escapeOutside = useEffectEvent(event => {
    if (event.key !== 'Escape' || event.defaultPrevented || plus) return;
    const root = rootRef.current;
    if (!root || root.contains(event.target)) return;
    if (event.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if ([...document.querySelectorAll(OVER)].some(el => !root.contains(el) && el.getClientRects().length > 0)) return;
    minimize();
  });
  useEffect(() => {
    document.addEventListener('keydown', escapeOutside);
    return () => document.removeEventListener('keydown', escapeOutside);
  }, []);
  // открыли окно — фокус на нём: Esc и Tab сразу работают в окне
  useEffect(() => {
    const root = rootRef.current;
    if (root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
  }, []);
  const placeholder = isMail
    ? t('Письмо')
    : isNew
      ? t('Первое сообщение в {0}', { 0: channelTitle(channel) })
      : t('Сообщение');
  const style = phone && box ? { top: box.top, height: box.height } : undefined;

  return (
    <section
      className={'chatw' + (phone ? ' is-phone' : '') + (embedded ? ' is-embedded' : '')}
      role={embedded ? 'region' : 'dialog'}
      aria-label={t('Чат сделки {0}', { 0: deal?.name || '' })}
      ref={rootRef}
      tabIndex={-1}
      style={style}
      onPaste={onPaste}
      onKeyDown={event => {
        if (event.key === 'Escape' && !plus && !event.defaultPrevented) minimize?.();
      }}
      {...dragProps}
    >
      <header className="chatw-head">
        {phone && (
          <button type="button" className="btn btn-ghost btn-icon" aria-label={t('Назад')} onClick={onClose}>
            <Back size="md" />
          </button>
        )}
        {onBack && !phone && (
          <button type="button" className="btn btn-sm chatw-back" onClick={onBack}>
            <Back size="sm" /> {t('Быстрое окно')}
          </button>
        )}
        <div className="chatw-deal">
          <b>{deal?.name || '…'}</b>
          {deal && (
            <small>
              {[
                t('сделка #{0}', { 0: deal.id }),
                deal.stage_name,
                deal.owner_name ? t('отвечает {0}', { 0: deal.owner_name }) : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </small>
          )}
        </div>
        {embedded && channel && !isMail && (
          <DialogIdentity
            title={
              account?.title || (origin?.channel === channel && origin.channel_title) || sender || channelTitle(channel)
            }
            color={dialogColors?.get(channel)}
          />
        )}
        {!phone && (
          <span className="chatw-head-actions">
            {showOpenDeal && (
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-sm"
                aria-label={t('Открыть сделку')}
                title={t('Открыть сделку')}
                onClick={() => onOpenDeal?.(dealId)}
              >
                <OpenOut size="sm" />
              </button>
            )}
            {!embedded && (
              <>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-sm"
                  aria-label={t('Свернуть')}
                  title={t('Свернуть (Esc)')}
                  onClick={onMinimize}
                >
                  <Minimize size="sm" />
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-sm"
                  aria-label={t('Закрыть чат')}
                  title={t('Закрыть')}
                  onClick={onClose}
                >
                  <Close size="sm" />
                </button>
              </>
            )}
          </span>
        )}
      </header>

      {info && (
        <div className="chatw-tabs">
          <div className="btn-group" role="tablist" aria-label={t('Переписки сделки')}>
            {info.conversations.map(item => {
              const active = item.thread === thread;
              return (
                <button
                  key={item.thread}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={'btn btn-sm chatw-tab' + (active ? ' btn-primary' : '')}
                  onClick={() => describe({ thread: item.thread, contact_id: item.contact_id, channel: item.channel })}
                >
                  <ChannelIcon code={item.channel} />
                  <span className="btn-value">
                    {item.channel === 'email' ? channelTitle('email') : tabName(item, channelTitle(item.channel))}
                  </span>
                  {!active && item.unseen > 0 && (
                    <span className="btn-count" aria-label={tn(item.unseen, 'новое', 'новых', 'новых')}>
                      {item.unseen}
                    </span>
                  )}
                </button>
              );
            })}
            {isNew && (
              <button type="button" role="tab" aria-selected="true" className="btn btn-sm btn-primary chatw-tab">
                <ChannelIcon code={channel} />
                <span className="btn-value">
                  {isMail ? channelTitle('email') : firstName(contact?.name) || channelTitle(channel)}
                </span>
              </button>
            )}
            {menuChannels.length > 0 && (
              <button
                type="button"
                className="btn btn-sm chatw-plus"
                ref={plusRef}
                aria-haspopup="menu"
                aria-expanded={plus}
                aria-label={t('Новая переписка')}
                title={t('Новая переписка')}
                onClick={() => setPlus(open => !open)}
              >
                <Add size="sm" />
              </button>
            )}
          </div>
          {plus && (
            <PlusMenu
              info={info}
              channels={menuChannels}
              menuRef={menuRef}
              onClose={() => setPlus(false)}
              onPick={next => describe({ thread: null, contact_id: null, channel: null, ...next })}
            />
          )}
        </div>
      )}

      {(conversation || isNew) && (
        <div className="chatw-who">
          <span>
            <b>{conversation?.contact_name || contact?.name || conversation?.peer}</b>
            {whoAddress && (conversation?.contact_name || contact) && <span> · {whoAddress}</span>}
          </span>
          {conversation?.telegram_group && <strong>{t('Ответ увидят все участники группы.')}</strong>}
          {isMail
            ? mailbox && <small>{t('пишем с {0}', { 0: mailbox.mailbox })}</small>
            : writable && sender && <small>{t('пишем через «{0}»', { 0: sender })}</small>}
          {account?.status && (
            <div className="chatw-hint" role="status">
              {accountStatus(account)}
              {account.status === 'reauth' && (
                <>
                  {' '}
                  ·{' '}
                  <a href="/settings#telegram" onClick={followTelegramLink}>
                    {t('Владельцу нужно подключить аккаунт заново')}
                  </a>
                </>
              )}
            </div>
          )}
          {low && (
            <div className="chatw-hint" role="status">
              {t('До 00:00 по Москве осталось сообщений: {0} из {1}', { 0: account.remaining, 1: account.daily_limit })}
            </div>
          )}
        </div>
      )}

      <div className="chatw-body" ref={bodyRef} onScroll={onScroll} aria-busy={loading}>
        {info && !conversation && !isNew && !replyOnly && (
          <div className="chatw-empty">
            <p>{target.thread ? t('Переписка не найдена') : t('В сделке ещё нет переписки')}</p>
            {channels.length > 0 && <small>{t('Начните её кнопкой «+» над окном.')}</small>}
          </div>
        )}
        {isNew && (
          <div className="chatw-empty">
            <ChannelIcon code={channel} />
            <p>
              {/* имя не склоняем: «с Ирина» звучит криво, собеседник — строкой выше */}
              {isMail ? t('Писем в сделке ещё нет') : t('Переписки в {0} ещё нет', { 0: channelTitle(channel) })}
            </p>
            <small>
              {isMail
                ? t('Письмо уйдёт с {0}. Ответ придёт сюда и в ленту сделки.', { 0: mailbox?.mailbox || '' })
                : sender
                  ? t('Первое сообщение уйдёт через «{0}». Ответ придёт сюда и в ленту сделки.', { 0: sender })
                  : t('Ответ придёт сюда и в ленту сделки.')}
            </small>
          </div>
        )}
        {virtual && <div className="chatw-space" style={{ height: range.top }} aria-hidden="true" />}
        {shown.map((row, offset) => {
          const index = range.start + offset;
          const prev = rows[index - 1];
          const newDay = !prev || dayOf(prev.created_at) !== dayOf(row.created_at);
          const out = row.direction === 'outgoing';
          const who = out && row.author && row.author !== owner ? row.author : '';
          return (
            <div
              key={row.id}
              className={'chatw-row ' + (out ? 'is-out' : 'is-in') + (isMail ? ' is-mail' : '')}
              data-row={row.id}
            >
              {newDay && (
                <div className="comms-day" role="separator">
                  <span>{dayLabel(row.created_at)}</span>
                </div>
              )}
              {divider?.id === row.id && (
                <div className="chatw-new" role="separator" data-divider>
                  <span>{`${divider.count} ${tn(divider.count, 'новое', 'новых', 'новых')}`}</span>
                </div>
              )}
              {isMail ? (
                <div className="chatw-msg">
                  <MailLetter
                    row={row}
                    onReply={writable ? (letter, all) => setMailReply({ id: letter.id, all }) : null}
                    onRetry={writable && !blocked ? retry : null}
                    retrying={retrying === row.id}
                  />
                </div>
              ) : (
                <div className="chatw-msg">
                  <Bubble
                    row={row}
                    quote={quoteOf(row)}
                    who={who}
                    onRetry={writable && !blocked ? retry : null}
                    retrying={retrying === row.id}
                  />
                  {writable && (
                    <button type="button" className="btn btn-ghost btn-sm chatw-reply" onClick={() => setReplyTo(row)}>
                      {t('Ответить')}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {virtual && <div className="chatw-space" style={{ height: range.bottom }} aria-hidden="true" />}
      </div>
      {fresh > 0 && !atBottom && (
        <button type="button" className="btn btn-sm chatw-fresh" onClick={toBottom}>
          <ArrowDown size="sm" /> {`${fresh} ${tn(fresh, 'новое', 'новых', 'новых')}`}
        </button>
      )}

      {drag && (
        <div className="chatw-drop" aria-live="polite">
          <Attach size="md" />
          <b>{t('Отпустите, чтобы прикрепить')}</b>
          <small>{t('{0}: файлы до 15 МБ, до 10 к сообщению', { 0: channelTitle(channel) })}</small>
        </div>
      )}

      {writable && recipient && (
        <footer className="chatw-compose">
          {isMail && mailDraft && (
            <MailFields
              mail={mail}
              typed={canAddressPeer(auth)}
              boxes={newLetter ? boxes : null}
              mailbox={mailbox}
              onMailbox={setBoxId}
            />
          )}
          {replyTo && (
            <div className="chatw-replying">
              <span className="comms-quote">
                <b>{nameOf(replyTo)}</b>
                <span>{quoteText(replyTo.body)}</span>
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-icon btn-sm"
                aria-label={t('Не отвечать на сообщение')}
                onClick={() => setReplyTo(null)}
              >
                <Close size="sm" />
              </button>
            </div>
          )}
          {files.length > 0 && (
            <ul className="chatw-files" aria-label={t('Вложения')}>
              {files.map(item => (
                <li key={item.id} className={'chatw-file' + (item.preview ? ' has-preview' : '')}>
                  {item.preview && <img src={item.preview} alt="" />}
                  <span>
                    <b>{item.file.name}</b>
                    <small>
                      {sizeText(item.file.size)}
                      {item.pasted ? ' · ' + t('из буфера') : ''}
                    </small>
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon btn-sm"
                    aria-label={t('Убрать файл {0}', { 0: item.file.name })}
                    onClick={() => dropFile(item)}
                  >
                    <Close size="sm" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <MessageTemplates
            key={key}
            values={{ contact: conversation?.contact_name || contact?.name, manager: auth.name, deal: deal?.name }}
            disabled={sending}
            onError={onError}
            onInsert={value => {
              changeText(text ? text + '\n' + value : value);
              inputRef.current?.focus();
            }}
          />
          <div className="chatw-line">
            {attachable && (
              <>
                <button
                  type="button"
                  className="btn btn-icon"
                  aria-label={t('Прикрепить файл')}
                  title={t('Прикрепить файл')}
                  onClick={() => fileRef.current?.click()}
                >
                  <Attach size="sm" />
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  multiple
                  hidden
                  onChange={event => {
                    addFiles([...event.target.files]);
                    event.target.value = '';
                  }}
                />
              </>
            )}
            <textarea
              ref={inputRef}
              className="field chatw-input"
              rows={1}
              value={text}
              placeholder={placeholder}
              aria-label={t('Сообщение')}
              onChange={event => changeText(event.target.value)}
              onKeyDown={onKeyDown}
            />
            <button
              type="button"
              className="btn btn-primary btn-icon"
              aria-label={t('Отправить')}
              title={t('Отправить')}
              disabled={sending || blocked || (isMail && !mailDraft) || (!text.trim() && !files.length)}
              onClick={send}
            >
              <Send size="sm" />
            </button>
          </div>
          {!phone && (
            <small className="chatw-hint">
              {isMail
                ? attachable
                  ? t('Cmd+Enter отправляет письмо. Файл можно перетащить в окно или вставить скриншот.')
                  : t('Cmd+Enter отправляет письмо.')
                : attachable
                  ? t(
                      'Enter отправляет, Shift+Enter переносит строку. Файл можно перетащить в окно или вставить скриншот.',
                    )
                  : t('Enter отправляет, Shift+Enter переносит строку.')}
            </small>
          )}
        </footer>
      )}
      {writable && !recipient && conversation && (
        <footer className="chatw-compose">
          <small className="chatw-hint">{t('Чтобы ответить, привяжите переписку к контакту сделки.')}</small>
        </footer>
      )}
    </section>
  );
}
