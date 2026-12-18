// today CRM: быстрое окно сделки справа внизу.
// Открывается щелчком по счётчику задач на доске и в списке сделок и значком «Панель сделки» в списке задач. Экран под
// ним остаётся на месте: щелчок по другому счётчику подменяет сделку в окне. Размер постоянный, шесть полос всегда
// на своих местах: шапка, контакт, этап и связь, состояние, задачи (прокрутка внутри), новая задача.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t, tn } from './i18n.js';
import { telLink } from './phone-mask.js';
import { useDismiss } from './use-dismiss.js';
import { Attach, Call, Close, Contact, Contacts, Email, Send, Share } from './icons.jsx';
import { openTasksOrder, taskDay, taskState, taskWhen } from './deal-feed.js';
import { taskTypes, taskTextOk } from './task-types.js';
import { addWorkdays } from './quick-tasks.js';
import { usePingDays } from './ping-days.js';
import { firstPhone } from './MobileParts.jsx';
import { messengers } from './PhoneDealParts.jsx';
import TaskQuickActions from './TaskQuickActions.jsx';
import ChecklistBadge from './ChecklistBadge.jsx';
import { RichLine } from './RichText.jsx';
import { plainText } from './rich-text-html.js';
import Select from './Select.jsx';
import { PickMenu } from './PickMenu.jsx';
import DueTimePicker, { QUICK_DUE } from './DueTimePicker.jsx';
import { ownerDayTasks } from './owner-day-tasks.js';
import { useSpringScroll } from './use-spring-scroll.js';
import { MAX_FILE_BYTES, namePasted, uploadDealFiles } from './deal-files.js';
import './deal-quick-panel.css';
import { assignable, writeChannels } from './access.js';
import { CallLink, crmWriteLabel } from './CommsActions.jsx';
import { CallDirection, ChannelIcon } from './CommsParts.jsx';
import { CallPlayer } from './CommsCall.jsx';
import { openChat } from './chat-open.js';
import { callTitle, channelTitle, clockText, dayLabel, isServiceCall, lastTouch, timeOf } from './comms-view.js';

const DAY = 86400000;
// щелчок мимо закрывает окно (общее правило всплывающих окон). Не закрывают: то, что окно открывает
// или подменяет в нём сделку (счётчики, строки «Моего дня», «Панель сделки» — пометка data-quick-deal), и щелчок,
// пока поверх открыто окно с затемнением (причина проигрыша после смены этапа в окне)
const OPENERS = '[data-quick-deal]';
const OVER = '[aria-modal="true"], [class*="backdrop"], [class*="scrim"]';
const overlayOpen = () => [...document.querySelectorAll(OVER)].some(el => el.getClientRects().length > 0);
const at10 = days => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(10, 0, 0, 0);
  return d;
};
const daysSince = value => {
  const time = new Date(String(value || '').replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? '' : 'Z'));
  return Number.isFinite(time.getTime()) ? Math.max(0, Math.floor((Date.now() - time.getTime()) / DAY)) : null;
};
const days = n => `${n} ${tn(n, 'день', 'дня', 'дней')}`;
const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// срок из окна срока: без времени — весь день (до 23:59), как в карточке сделки
const dueOf = (date, time) => {
  const [y, m, d] = date.split('-').map(Number),
    local = new Date(y, m - 1, d);
  if (!time) local.setHours(23, 59, 0, 0);
  else {
    const [h, min] = time.split(':').map(Number);
    local.setHours(h, min, 0, 0);
  }
  return local;
};
const newDraft = () => ({
  type: 'Связаться',
  date: dayKey(new Date(Date.now() + DAY)),
  time: '',
  text: '',
  owner: null,
});
const VIEWS = ['overdue', 'upcoming', 'all'];
const viewOf = focus => (focus === 'overdue' || focus === 'upcoming' ? focus : 'all');
const VIEW_LABEL = {
  overdue: n => t('Просроченные · {0}', { 0: n }),
  upcoming: n => t('Предстоящие · {0}', { 0: n }),
  all: n => t('Все · {0}', { 0: n }),
};

// текст задачи одной строкой; щелчок выделяет задачу, разворачивает текст целиком и открывает поле результата
// («тактильность» — щелчок по задаче должен что-то делать)
// счётчик пунктов — прямо из полей задачи: блока задачи в окне нет, своих чисел ему никто не сообщает
function TaskText({ task, open, onToggle }) {
  const type = t(task.task_type || 'Связаться');
  return (
    <div className="dqp-text-row">
      <button
        type="button"
        className={'dqp-text' + (open ? ' is-full' : '')}
        aria-expanded={open}
        title={open ? undefined : type + (task.title ? ` — ${plainText(task.title)}` : '')}
        onClick={onToggle}
      >
        <b>{type}</b>
        {task.title && (
          <>
            {' — '}
            <RichLine text={task.title} />
          </>
        )}
      </button>
      <ChecklistBadge total={Number(task.checklist_total) || 0} done={Number(task.checklist_done) || 0} />
    </div>
  );
}

// карточка контакта внутри окна: телефоны, почта, мессенджеры, другие сделки, «Открыть контакт»
function ContactCard({ contact, dealId, api, onOpenContact, onSwitchDeal, onClose }) {
  const [deals, setDeals] = useState(null);
  useEffect(() => {
    let live = true;
    api('/contacts/' + contact.id)
      .then(data => live && setDeals((data.deals || []).filter(deal => deal.id !== dealId)))
      .catch(() => live && setDeals([]));
    return () => {
      live = false;
    };
  }, [api, contact.id, dealId]);
  const phones = [contact.phone, contact.work_phone].map(firstPhone).filter(Boolean);
  const emails = [
    ...new Set(
      [contact.email, contact.email2, contact.email3]
        .flatMap(value => String(value || '').split(/[\s,;]+/))
        .map(value => value.replace(/[\r\n?#]/g, ''))
        .filter(Boolean),
    ),
  ];
  return (
    <div className="dqp-card" role="dialog" aria-label={t('Контакт {0}', { 0: contact.name })}>
      <div className="dqp-card-head">
        <b>{contact.name}</b>
        <button type="button" className="dqp-icon" aria-label={t('Закрыть')} onClick={onClose}>
          <Close size="sm" />
        </button>
      </div>
      {(contact.position || contact.company_name) && (
        <p className="dqp-card-role">{[contact.position, contact.company_name].filter(Boolean).join(' · ')}</p>
      )}
      <ul className="dqp-card-ways">
        {phones.map(phone => (
          <li key={phone}>
            <span>{phone}</span>
            <a href={telLink(phone)}>{t('позвонить')}</a>
          </li>
        ))}
        {emails.map(email => (
          <li key={email}>
            <span>{email}</span>
            <a href={`mailto:${email}`}>{t('написать')}</a>
          </li>
        ))}
        {messengers(contact)
          .filter(way => way.key !== 'sms')
          .map(way => (
            <li key={way.key}>
              <span>{way.label}</span>
              <a href={way.href} target="_blank" rel="noreferrer">
                {t('написать')}
              </a>
            </li>
          ))}
      </ul>
      {deals?.length > 0 && (
        <>
          <h4 className="dqp-card-sub">{t('Другие сделки контакта')}</h4>
          <ul className="dqp-card-deals">
            {deals.slice(0, 5).map(deal => (
              <li key={deal.id}>
                <button type="button" onClick={() => onSwitchDeal(deal.id)}>
                  {deal.name}
                </button>{' '}
                {deal.stage_name && <span>· {deal.stage_name}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      <button type="button" className="dqp-card-open" onClick={() => onOpenContact(contact.id)}>
        {t('Открыть контакт →')}
      </button>
    </div>
  );
}

// колёсико обновления сверху списка, как в Safari: восемь лучей по 45°
const SPOKES = [0, 45, 90, 135, 180, 225, 270, 315];

// текст последнего сообщения: сам текст в кавычках, без текста — «файл», если пришёл файл, иначе ничего
const touchText = row =>
  String(row.body || '').trim()
    ? `«${row.body}»`
    : row.attachments?.length || row.external_files?.length
      ? t('файл')
      : '';

// «Последнее:» — самый свежий звонок (с плеером) или сообщение из подключения; «вся переписка» — окно чата
function LastTouch({ row, dealId }) {
  const when = `${dayLabel(row.created_at).toLocaleLowerCase()} ${timeOf(row.created_at)}`;
  const call = isServiceCall(row);
  const text = call ? '' : touchText(row);
  return (
    <div className="dqp-last">
      <span className="dqp-last-line">
        {t('Последнее:')} {call ? <CallDirection row={row} /> : <ChannelIcon code={row.channel} />}
        {call ? (
          <b>
            {callTitle(row).toLocaleLowerCase()}, {when}
            {row.duration_sec > 0 ? `, ${clockText(row.duration_sec)}` : ''}
          </b>
        ) : (
          <>
            <span>
              {channelTitle(row.channel)}, {when}
              {text ? ':' : ''}
            </span>
            {text && <b className="dqp-last-text">{text}</b>}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                openChat({
                  deal_id: dealId,
                  contact_id: row.contact_id ?? null,
                  channel: row.channel,
                  thread: row.thread || null,
                  back: 'quick',
                })
              }
            >
              {t('вся переписка')}
            </button>
          </>
        )}
      </span>
      {call && row.has_recording && <CallPlayer id={row.id} duration={row.duration_sec} />}
    </div>
  );
}

export default function DealQuickPanel({
  dealId,
  focus,
  // задача, у которой окно открывается с полем результата («Выполнить» в «Моём дне»)
  doneTaskId = null,
  doneAt = 0,
  // задача, с которой окно открыли из строки «Моего дня»: на виду и подсвечена (doneAt — метка каждого открытия)
  spotTaskId = null,
  revision,
  api,
  onClose,
  onOpenDeal,
  onOpenContact,
  onSwitchDeal,
  onStage,
  onChanged,
  onError,
  users = [],
  // права из /api/me (src/access.js): «Через телефонию» и строки «— в CRM» в «Написать»
  auth = null,
}) {
  const pingDays = usePingDays();
  // какие задачи показаны: красный счётчик — просроченные, зелёный — предстоящие, иначе все
  const [view, setView] = useState(viewOf(focus)),
    [spot, setSpot] = useState(null), // задача, к которой прокрутили и подсветили
    [fresh, setFresh] = useState(null); // только что поставленная задача: появляется с подсветкой
  useEffect(() => {
    setView(viewOf(focus));
    setSpot(null);
    setFresh(null);
  }, [dealId, focus]);
  useEffect(() => {
    if (spotTaskId) setSpot(spotTaskId);
  }, [spotTaskId, doneAt]);
  const [deal, setDeal] = useState(null),
    [stages, setStages] = useState([]),
    [write, setWrite] = useState(false),
    [people, setPeople] = useState(false),
    [card, setCard] = useState(false),
    [chosen, setChosen] = useState(null),
    [draft, setDraft] = useState(newDraft),
    [composing, setComposing] = useState(false), // постановка раскрыта: срок, кому, тип, поле на 3 строки
    [files, setFiles] = useState([]), // файлы к новой задаче: скрепка или вставка скриншота
    [saving, setSaving] = useState(false);
  const panelRef = useRef(null),
    writeRef = useRef(null),
    peopleRef = useRef(null),
    cardRef = useRef(null),
    listRef = useRef(null),
    newRef = useRef(null),
    newTextRef = useRef(null),
    fileRef = useRef(null);
  useDismiss(true, () => !overlayOpen() && onClose(), [panelRef], { escape: false, keep: OPENERS });
  useDismiss(write, () => setWrite(false), [writeRef], { escapeFirst: true });
  useDismiss(people, () => setPeople(false), [peopleRef], { escapeFirst: true });
  useDismiss(card, () => setCard(false), [cardRef], { escapeFirst: true });
  // щелчок мимо и Esc сворачивают постановку в одну строку; набранный текст остаётся
  // Esc при открытом меню срока, сотрудника или типа закрывает только это меню
  useDismiss(
    composing,
    event => {
      const inner = newRef.current?.querySelector('[role="listbox"], [role="menu"], [role="dialog"]');
      if (event?.type !== 'keydown' || !inner) setComposing(false);
    },
    [newRef],
    { escapeFirst: true },
  );
  // другая сделка в окне — свой контакт, карточки и меню закрыты
  useEffect(() => {
    setChosen(null);
    setCard(false);
    setPeople(false);
    setWrite(false);
    setComposing(false);
    setDraft(newDraft());
    setFiles([]);
  }, [dealId]);
  const load = useCallback(async () => {
    try {
      const next = await api('/deals/' + dealId);
      setDeal(next);
      setStages(await api('/stages?pipeline_id=' + next.pipeline_id));
    } catch (error) {
      onError(error);
      onClose();
    }
  }, [api, dealId, onClose, onError]);
  useEffect(() => {
    load();
  }, [load, revision]);
  // другая вкладка или сделка — список с начала; подсвеченная задача — на виду
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [view, deal?.id]);
  useLayoutEffect(() => {
    if (!spot && !fresh) return;
    listRef.current?.querySelector('.dqp-task.is-spot, .dqp-task.is-fresh')?.scrollIntoView({ block: 'nearest' });
  }, [spot, fresh, deal]);
  // подсветка новой задачи гаснет сама
  useEffect(() => {
    if (!fresh) return undefined;
    const timer = setTimeout(() => setFresh(null), 2600);
    return () => clearTimeout(timer);
  }, [fresh]);
  // поле постановки растёт по тексту: в покое одна строка, раскрытое — от трёх до шести
  useLayoutEffect(() => {
    const el = newTextRef.current;
    if (!el) return;
    el.style.height = composing ? 'auto' : '';
    if (composing) el.style.height = el.scrollHeight + 2 + 'px';
  }, [composing, draft.text]);
  const dayTasks = useCallback(day => ownerDayTasks(draft.owner, day), [draft.owner]);
  // список задач у края пружинит, как на телефоне; потянул вниз у верха — колёсико и окно обновляется
  useSpringScroll(listRef, !!deal, load);
  const changed = async () => {
    await load();
    await onChanged?.();
  };
  if (!deal) return null;
  const contacts = deal.contacts || [];
  const main = contacts.find(c => c.id === deal.contact_id) || contacts[0] || null;
  const contact = contacts.find(c => c.id === chosen) || main;
  const call = telLink(firstPhone(contact?.phone || contact?.work_phone || deal.company_phone));
  const email = String(contact?.email || deal.company_email || '')
    .trim()
    .replace(/[\r\n?#]/g, '');
  const ways = messengers(contact);
  const crm = writeChannels(auth);
  const last = lastTouch(deal.communications);
  const open = openTasksOrder(deal.tasks || []);
  const late = open.filter(task => taskState(task) === 'overdue');
  const groups = { overdue: late, upcoming: open.filter(task => taskState(task) !== 'overdue'), all: open };
  const shown = groups[view];
  // «самая старая — N дней»: открыть просроченные и показать её
  const showOldest = () => {
    setView('overdue');
    setSpot(late[0]?.id || null);
  };
  const active = stages.filter(stage => stage.kind === 'active');
  const stageIndex = active.findIndex(stage => stage.id === deal.stage_id);
  const current = stages.find(stage => stage.id === deal.stage_id);
  // «Этап 2 из 5» — для рабочих этапов; закрытые (успех, отказ) — без номера
  const stagePlace =
    stageIndex >= 0 ? t('Этап {0} из {1}', { 0: stageIndex + 1, 1: active.length }) : t('Сделка закрыта');
  const due = {
    tomorrow: () => at10(1),
    workdays: () => addWorkdays(new Date(), pingDays),
    week: () => at10(7),
  };
  const owner = draft.owner ?? deal.owner_id ?? null;
  // поставленная задача сразу видна: вкладка, где она оказалась, прокрутка к ней и мягкая подсветка
  const addFiles = list => {
    const next = [...files];
    for (const file of list) {
      if (!file.size || file.size > MAX_FILE_BYTES) {
        onError(new Error(t('Файл «{0}» пустой или больше 15 МБ', { 0: file.name || t('скриншот') })));
        continue;
      }
      if (next.length >= 10) {
        onError(new Error(t('Не больше 10 файлов к одной записи')));
        break;
      }
      next.push(file);
    }
    setFiles(next);
    setComposing(true);
  };
  const create = async (body, after, attach = []) => {
    if (saving) return;
    setSaving(true);
    try {
      const attachment_ids = attach.length ? await uploadDealFiles(deal.id, attach) : undefined;
      const made = await api('/tasks', {
        method: 'POST',
        body: { deal_id: deal.id, all_day: false, ...body, ...(attachment_ids && { attachment_ids }) },
      });
      after?.();
      const late = new Date(body.due_at).getTime() < Date.now();
      setView(current => (current === 'all' ? 'all' : late ? 'overdue' : 'upcoming'));
      setSpot(null);
      setFresh(made?.id ?? null);
      await changed();
    } catch (error) {
      onError(error);
    } finally {
      setSaving(false);
    }
  };
  const addTask = event => {
    event?.preventDefault();
    if (!taskTextOk(draft.text, draft.type)) return;
    create(
      {
        title: draft.text.trim(),
        task_type: draft.type,
        owner_id: Number(owner) || undefined,
        due_at: dueOf(draft.date, draft.time).toISOString(),
        all_day: !draft.time,
      },
      () => {
        setDraft(current => ({ ...current, text: '' }));
        setFiles([]);
        setComposing(false); // фокус остаётся в поле: набор текста снова раскроет постановку
      },
      files,
    );
  };
  // пустая сделка: следующий шаг одним щелчком — «Связаться» с именем контакта (у «Связаться» текст обязателен)
  const quickStep = when =>
    create({
      title: contact?.name || deal.company_name || deal.name,
      task_type: 'Связаться',
      due_at: due[when]().toISOString(),
    });
  // полоса состояния: просрочка, задач нет, всё по плану
  let state;
  if (late.length) {
    const oldest = daysSince(late[0].due_at);
    state = {
      kind: 'bad',
      text: `${late.length} ${tn(late.length, 'просрочена', 'просрочены', 'просрочено')}`,
      note: oldest ? t('самая старая — {0}', { 0: days(oldest) }) : '',
    };
  } else if (!open.length) {
    const quiet = daysSince(deal.updated_at);
    state = {
      kind: 'none',
      text: t('Задач нет'),
      note: quiet ? t('последнее касание {0} назад', { 0: days(quiet) }) : t('последнее касание сегодня'),
    };
  } else state = { kind: 'ok', text: t('Всё по плану'), note: t('следующая — {0}', { 0: taskWhen(open[0]) }) };
  const others = contacts.length - 1;
  return (
    <section
      ref={panelRef}
      className="dqp"
      role="dialog"
      aria-label={t('Панель сделки {0}', { 0: deal.name })}
      onKeyDown={event => event.key === 'Escape' && !event.defaultPrevented && onClose()}
    >
      <header className="dqp-title">
        <button type="button" className="dqp-name" onClick={() => onOpenDeal(deal.id)} title={t('Открыть сделку')}>
          {deal.name}
        </button>
        <button type="button" className="dqp-icon" aria-label={t('Открыть сделку')} onClick={() => onOpenDeal(deal.id)}>
          <Share size="sm" />
        </button>
        <button type="button" className="dqp-icon" aria-label={t('Закрыть панель')} onClick={onClose}>
          <Close size="sm" />
        </button>
      </header>
      <div className="dqp-who">
        <Contact size="sm" />
        {contact ? (
          <span className="dqp-who-main" ref={cardRef}>
            <button
              type="button"
              className="dqp-who-name"
              aria-haspopup="dialog"
              aria-expanded={card}
              title={[contact.name, contact.position].filter(Boolean).join(' · ')}
              onClick={() => setCard(v => !v)}
            >
              <b>{contact.name}</b>
              {contact.position && <span> · {contact.position}</span>}
            </button>
            {card && (
              <ContactCard
                contact={contact}
                dealId={deal.id}
                api={api}
                onOpenContact={onOpenContact}
                onSwitchDeal={onSwitchDeal}
                onClose={() => setCard(false)}
              />
            )}
          </span>
        ) : (
          <span className="dqp-who-none">{deal.company_name || t('Контакта нет')}</span>
        )}
        {others > 0 && (
          <span className="dqp-people" ref={peopleRef}>
            <button
              type="button"
              className="dqp-people-btn"
              aria-haspopup="menu"
              aria-expanded={people}
              aria-label={t('Контакты сделки: ещё {0}', { 0: others })}
              title={t('Контакты сделки')}
              onClick={() => setPeople(v => !v)}
            >
              <Contacts size="sm" />
              <b>{others}</b>
            </button>
            {people && (
              <span className="menu-panel dqp-people-menu" role="menu" aria-label={t('Контакты сделки')}>
                {contacts.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={item.id === contact?.id}
                    className={item.id === contact?.id ? 'selected' : ''}
                    onClick={() => {
                      setChosen(item.id);
                      setPeople(false);
                    }}
                  >
                    <span>
                      {item.name}
                      <small>
                        {[item.position, item.id === main?.id ? t('основной') : ''].filter(Boolean).join(' · ')}
                      </small>
                    </span>
                  </button>
                ))}
              </span>
            )}
          </span>
        )}
        <span className="dqp-reach">
          <CallLink
            auth={auth}
            dealId={deal.id}
            contactId={contact?.id ?? null}
            phone={firstPhone(contact?.phone || contact?.work_phone || deal.company_phone)}
            className={'dqp-reach-btn is-main' + (call ? '' : ' is-off')}
            aria-disabled={!call}
            label={t('Позвонить')}
            title={t('Позвонить')}
            onError={onError}
          >
            <Call size="sm" />
          </CallLink>
          <span className="dqp-write" ref={writeRef}>
            <button
              type="button"
              className={'dqp-reach-btn' + (ways.length || crm.length ? '' : ' is-off')}
              disabled={!ways.length && !crm.length}
              aria-haspopup="menu"
              aria-expanded={write}
              aria-label={t('Написать')}
              title={t('Написать')}
              onClick={() => setWrite(v => !v)}
            >
              <Send size="sm" />
            </button>
            {write && (
              <span className="menu-panel dqp-write-menu" role="menu" aria-label={t('Написать')}>
                {crm.map(channel => (
                  <button
                    key={'crm-' + channel.code}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setWrite(false);
                      openChat({
                        deal_id: deal.id,
                        contact_id: contact?.id ?? null,
                        channel: channel.code,
                        back: 'quick',
                      });
                    }}
                  >
                    <span className="comms-menu-item">
                      <ChannelIcon code={channel.code} />
                      {crmWriteLabel(channel)}
                    </span>
                  </button>
                ))}
                {crm.length > 0 && ways.length > 0 && <span className="menu-sep" role="separator" />}
                {ways.map(way => (
                  <a
                    key={way.key}
                    role="menuitem"
                    href={way.href}
                    target={way.key === 'sms' ? undefined : '_blank'}
                    rel="noreferrer"
                    onClick={() => setWrite(false)}
                  >
                    {way.label}
                  </a>
                ))}
              </span>
            )}
          </span>
          <a
            className={'dqp-reach-btn' + (email ? '' : ' is-off')}
            href={email ? `mailto:${email}` : undefined}
            aria-disabled={!email}
            aria-label={t('Почта')}
            title={t('Почта')}
          >
            <Email size="sm" />
          </a>
        </span>
      </div>
      {last && <LastTouch row={last} dealId={deal.id} />}
      <div className="dqp-stage">
        <span className="dqp-stage-place">
          <i style={{ background: current?.color || 'var(--accent-line)' }} aria-hidden="true" />
          {stagePlace} ·
        </span>
        <Select
          className="field dqp-stage-select"
          aria-label={t('Этап сделки')}
          placement="down"
          value={deal.stage_id}
          onChange={async event => {
            const stage = stages.find(item => item.id === Number(event.target.value));
            if (stage && (await onStage(deal, stage)) !== false) await load();
          }}
        >
          {stages.map(stage => (
            <option key={stage.id} value={stage.id}>
              {stage.name}
            </option>
          ))}
        </Select>
      </div>
      <p className={'dqp-state is-' + state.kind} role="status">
        <b>{state.text}</b>
        {state.note &&
          (state.kind === 'bad' ? (
            <button type="button" className="dqp-state-link" onClick={showOldest}>
              {state.note}
            </button>
          ) : (
            <span>{state.note}</span>
          ))}
      </p>
      {open.length > 0 && (
        <div className="dqp-views" role="group" aria-label={t('Какие задачи показать')}>
          {VIEWS.map(key => (
            <button
              key={key}
              type="button"
              className={'dqp-view is-' + key + (view === key ? ' on' : '')}
              aria-pressed={view === key}
              onClick={() => {
                setView(key);
                setSpot(null);
              }}
            >
              {VIEW_LABEL[key](groups[key].length)}
            </button>
          ))}
        </div>
      )}
      <div className="dqp-body" ref={listRef}>
        <div className="dqp-refresh" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            {SPOKES.map(angle => (
              <line key={angle} x1="12" y1="2.5" x2="12" y2="7" transform={`rotate(${angle} 12 12)`} />
            ))}
          </svg>
        </div>
        {open.length > 0 && !shown.length && (
          <p className="dqp-none">{view === 'overdue' ? t('Просроченных задач нет.') : t('Предстоящих задач нет.')}</p>
        )}
        {open.length > 0 ? (
          <ul className="dqp-tasks">
            {shown.map(task => {
              const kind = taskState(task);
              return (
                <li
                  key={task.id}
                  className={
                    'dqp-task is-' +
                    kind +
                    (task.id === spot ? ' is-spot' : '') +
                    (task.id === fresh ? ' is-fresh' : '')
                  }
                >
                  <TaskQuickActions
                    task={task}
                    api={api}
                    onChanged={changed}
                    onError={onError}
                    compact
                    when={taskDay(task)}
                    whenFull={taskWhen(task)}
                    late={kind === 'overdue'}
                    startDone={task.id === doneTaskId ? doneAt : 0}
                  >
                    {({ open, toggle }) => <TaskText task={task} open={open} onToggle={toggle} />}
                  </TaskQuickActions>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="dqp-empty">
            <p>{t('Поставить следующий шаг одним щелчком')}</p>
            <div className="dqp-steps-quick">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={saving}
                onClick={() => quickStep('tomorrow')}
              >
                {t('Связаться завтра')}
              </button>
              <button type="button" className="btn btn-sm" disabled={saving} onClick={() => quickStep('workdays')}>
                {t('Через {0} р. д.', { 0: pingDays })}
              </button>
              <button type="button" className="btn btn-sm" disabled={saving} onClick={() => quickStep('week')}>
                {t('Через неделю')}
              </button>
            </div>
            <p className="dqp-empty-note">{t('или свою задачу внизу')}</p>
          </div>
        )}
      </div>
      {/* новая задача: в покое одна строка; щелчок раскрывает мини-карточку, как
          в карточке сделки: срок, кому, тип, поле на три строки и «Поставить». Enter ставит, Shift+Enter — новая строка */}
      <form className={'dqp-new' + (composing ? ' is-open' : '')} ref={newRef} onSubmit={addTask}>
        {composing && (
          <div className="dqp-new-meta">
            <DueTimePicker
              date={draft.date}
              time={draft.time}
              taskType={draft.type}
              dayTasks={dayTasks}
              size="sm"
              quick={QUICK_DUE}
              onChange={({ date, time }) => setDraft(current => ({ ...current, date, time }))}
            />
            {users.length > 1 && (
              <>
                <span>{t('для')}</span>
                <PickMenu
                  label={t('Кому задача')}
                  className="pick-owner"
                  value={owner}
                  options={assignable(users, owner).map(user => ({ value: user.id, label: user.name }))}
                  onChange={value => setDraft(current => ({ ...current, owner: value }))}
                />
                <span>:</span>
              </>
            )}
            <PickMenu
              label={t('Тип задачи')}
              className="pick-type"
              value={draft.type}
              options={taskTypes.map(type => ({ value: type, label: t(type) }))}
              onChange={value => setDraft(current => ({ ...current, type: value }))}
            />
          </div>
        )}
        <div className="dqp-new-box">
          <textarea
            ref={newTextRef}
            className="field dqp-new-text"
            rows={composing ? 3 : 1}
            aria-label={t('Новая задача')}
            placeholder={composing ? t('Что нужно сделать?') : t('Новая задача…')}
            value={draft.text}
            onFocus={() => setComposing(true)}
            onClick={() => setComposing(true)}
            onChange={event => {
              setComposing(true);
              setDraft(current => ({ ...current, text: event.target.value }));
            }}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                addTask();
              }
            }}
            onPaste={event => {
              const pasted = [...(event.clipboardData?.files || [])];
              if (!pasted.length) return;
              event.preventDefault();
              addFiles(pasted.map(namePasted));
            }}
          />
          <button
            type="button"
            className="btn btn-sm btn-icon dqp-new-attach"
            aria-label={t('Прикрепить файл или скриншот (можно вставить Cmd+V)')}
            title={t('Прикрепить файл или скриншот')}
            onClick={() => fileRef.current?.click()}
          >
            <Attach size="md" />
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={event => {
              addFiles([...event.target.files]);
              event.target.value = ''; // тот же файл можно выбрать снова
            }}
          />
        </div>
        {files.length > 0 && (
          <div className="dqp-files">
            {files.map((file, index) => (
              <span key={index}>
                <Attach size="xs" />
                <span className="dqp-file-name">{file.name}</span>
                <button
                  type="button"
                  className="btn btn-sm btn-icon dqp-file-x"
                  aria-label={t('Убрать {0}', { 0: file.name })}
                  onClick={() => setFiles(files.filter((_, i) => i !== index))}
                >
                  <Close size="xs" />
                </button>
              </span>
            ))}
          </div>
        )}
        {composing && (
          <div className="dqp-new-go">
            <button className="btn btn-sm btn-primary" disabled={saving || !taskTextOk(draft.text, draft.type)}>
              {t('Поставить')}
            </button>
          </div>
        )}
      </form>
    </section>
  );
}
