import { customValuesOf } from './json.js';
import { money } from './money.js';
import { t, intlLocale } from './i18n.js';
import React, { useState } from 'react';
import { defaultDealCardFields } from './deal-card-layout.js';
import { tagLook, useTagColors } from './tag-colors.js';
import ChatBrand from './ChatBrand.jsx';
import { waitText } from './chat-wait.js';
import { pathForDeal } from './route.js';
import { plainClick } from './DealLink.jsx';
import './deal-card.css';

// метка времени из базы — UTC; без «T» и пояса дописываем их, чтобы браузер понял её как UTC
function parseStamp(value) {
  if (!value) return null;
  const text = String(value);
  return new Date(text.includes('T') ? value : text.replace(' ', 'T') + 'Z');
}
function sameDay(a, b) {
  return a.toDateString() === b.toDateString();
}
function shortDate(date) {
  return date.toLocaleDateString(intlLocale(), { year: 'numeric', month: '2-digit', day: '2-digit' });
}
function time(date) {
  return date.toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' });
}

function updatedLabel(value) {
  const stamp = parseStamp(value);
  if (!stamp || Number.isNaN(stamp.getTime())) return '';
  const now = new Date();
  if (sameDay(stamp, now)) return t('Сегодня {0}', { 0: time(stamp) });
  const dayBefore = new Date(now);
  dayBefore.setDate(now.getDate() - 1);
  if (sameDay(stamp, dayBefore)) return t('Вчера {0}', { 0: time(stamp) });
  return shortDate(stamp);
}

// счётчики задач на карточке: точек и подписей нет.
// В срок — зелёный: через сколько ближайшая × сколько задач в срок («3 дн × 2»); просрочено — магента: на сколько
// просрочена самая старая × сколько просрочено («79 дн × 3»). Есть и те и другие — обе плашки рядом, как на вкладке
// «Задачи». Задач нет — жёлтый «0». Меньше суток — в часах, одна задача — без «× 1».
// next_task_at — срок самой ранней открытой задачи, upcoming_task_at — ближайшей ещё не просроченной.
const HOUR = 36e5,
  DAY = 864e5;
const span = ms =>
  ms < DAY ? t('{0} ч', { 0: Math.max(1, Math.floor(ms / HOUR)) }) : t('{0} дн', { 0: Math.floor(ms / DAY) });
const times = count => (count > 1 ? ` × ${count}` : '');
const dueText = date => t('{0} в {1}', { 0: shortDate(date), 1: time(date) });
const stamp = value => {
  const date = parseStamp(value);
  return date && Number.isFinite(date.getTime()) ? date : null;
};

export function taskCounters(deal) {
  const open = Number(deal.open_tasks_count) || 0,
    overdue = Number(deal.overdue_tasks_count) || 0,
    planned = Math.max(0, open - overdue),
    now = Date.now();
  if (!open) return [{ kind: 'none', label: '0', title: t('Нет открытых задач') }];
  const out = [];
  if (planned) {
    const next = stamp(deal.upcoming_task_at);
    out.push({
      kind: 'upcoming',
      label: next ? span(Math.max(0, next - now)) + times(planned) : String(planned),
      title: t('В срок: {0}{1}', {
        0: planned,
        1: next ? t(', ближайшая — {0}', { 0: dueText(next) }) : t(', без срока'),
      }),
    });
  }
  if (overdue) {
    const oldest = stamp(deal.next_task_at);
    out.push({
      kind: 'overdue',
      label: (oldest ? span(Math.max(0, now - oldest)) : String(overdue)) + (oldest ? times(overdue) : ''),
      title: t('Просрочено: {0}{1}', {
        0: overdue,
        1: oldest ? t(', самая старая — с {0}', { 0: dueText(oldest) }) : '',
      }),
    });
  }
  return out;
}

// теги карточки: своей строкой, компактные плашки; свёрнуто — первые четыре и «ещё N»,
// щелчок раскрывает все теги целиком, «свернуть» — обратно. Щелчок по «ещё» не открывает сделку и не тянет карточку
const CARD_TAGS = 4;
function CardTags({ tags, colors }) {
  const [open, setOpen] = useState(false);
  const shown = open ? tags : tags.slice(0, CARD_TAGS);
  const stop = event => event.stopPropagation();
  return (
    // без своего блока: теги и статус задачи — одна цепочка строки, статус встаёт рядом с последним тегом, если есть место
    <>
      {shown.map(tag => (
        <span
          className={'card-tag' + (open ? ' is-open' : '') + tagLook(colors, tag).className}
          style={tagLook(colors, tag).style}
          key={tag}
          title={tag}
        >
          {tag}
        </span>
      ))}
      {tags.length > CARD_TAGS && (
        <button
          type="button"
          className="card-extra-tags"
          aria-expanded={open}
          onPointerDown={stop}
          onKeyDown={stop}
          onClick={event => {
            stop(event);
            setOpen(v => !v);
          }}
        >
          {open ? t('свернуть') : t('ещё {0}', { 0: tags.length - CARD_TAGS })}
        </button>
      )}
    </>
  );
}

function DealCard({
  deal,
  index,
  onOpen,
  onPointerDown,
  wasDragged,
  dragging = false,
  fields = defaultDealCardFields,
  showAvatar = false,
  customFields = [],
  selected = false,
  onSelect,
  onTasks,
  onChat,
  onNewTab,
}) {
  const tagColors = useTagColors();
  const counters = taskCounters(deal),
    tags = String(deal.tags || '')
      .split(',')
      .map(tag => tag.trim())
      .filter(Boolean);
  const customValues = customValuesOf(deal);
  // новые входящие (server/comms/chat.js withUnseen); без окна чата (гость, телефон) значка нет
  const chat = onChat && deal.comms_unseen?.count > 0 ? deal.comms_unseen : null;
  const person = deal.contact_name || deal.company_name || t('Сделка #') + deal.id;
  const caption =
    deal.contact_name && deal.company_name && deal.company_name !== deal.contact_name
      ? `${person}, ${deal.company_name}`
      : person;
  // новые сообщения клиента: «2 · ждёт ответа 4 мин», щелчок — окно чата на этой переписке. Стоит
  // у счётчиков задач, а без поля «Задача» в раскладке карточки — своей строкой внизу
  const chatBadge = chat && (
    <button
      type="button"
      className="card-chat"
      title={t('Открыть чат')}
      aria-label={t('Новых сообщений: {0}, ждёт ответа {1}. Открыть чат', {
        0: chat.count,
        1: waitText(chat.oldest),
      })}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        if (onSelect) onSelect(deal.id);
        else onChat({ deal_id: deal.id, channel: chat.channel });
      }}
    >
      <ChatBrand channel={chat.channel} />
      <b>{chat.count}</b>
      {t('ждёт ответа {0}', { 0: waitText(chat.oldest) })}
    </button>
  );
  function renderField(key) {
    if (key === 'client')
      return (
        <span className="card-client" title={caption}>
          {showAvatar && (
            <i className="card-client-avatar" aria-hidden="true">
              {person.trim().slice(0, 1).toLocaleUpperCase('ru-RU')}
            </i>
          )}
          <span className="card-client-label">
            {deal.contact_name && deal.company_name && deal.company_name !== deal.contact_name ? (
              <>
                {person}
                <span className="card-client-company">, {deal.company_name}</span>
              </>
            ) : (
              caption
            )}
          </span>
          {deal.contact_count > 1 && <em>+{deal.contact_count - 1}</em>}
        </span>
      );
    if (key === 'updated') return <small className="card-updated">{updatedLabel(deal.updated_at)}</small>;
    if (key === 'price') return <b className="card-amount">{money(deal.price)}</b>;
    if (key === 'owner') return <span className="card-owner-name">{deal.owner_name || t('Без ответственного')}</span>;
    if (key === 'source') return <span className="card-source">{deal.source || t('Без источника')}</span>;
    if (key === 'tags') return tags.length ? <CardTags tags={tags} colors={tagColors} /> : null;
    if (key === 'task')
      return (
        // щелчок по счётчику — панель сделки справа внизу, карточка при этом не открывается
        <span className="card-task-counters">
          {chatBadge}
          {counters.map(item =>
            onTasks ? (
              <button
                type="button"
                key={item.kind}
                className={'card-task-status ' + item.kind}
                data-quick-deal
                title={item.title}
                aria-label={t('Задачи сделки: {0}', { 0: item.title || item.label })}
                onPointerDown={event => event.stopPropagation()}
                onClick={event => {
                  event.stopPropagation();
                  // в режиме массовых действий кнопка только выбирает карточку
                  if (onSelect) onSelect(deal.id);
                  else onTasks(deal.id, item.kind);
                }}
              >
                {item.label}
              </button>
            ) : (
              <span key={item.kind} className={'card-task-status ' + item.kind} title={item.title}>
                {item.label}
              </span>
            ),
          )}
        </span>
      );
    if (key === 'last_communication')
      return deal.last_communication_text ? (
        <span className="card-last-communication" title={deal.last_communication_text}>
          <small>
            {{ call: t('Звонок'), email: t('Письмо'), message: t('Сообщение') }[deal.last_communication_kind] ||
              t('Контакт')}
            :
          </small>{' '}
          {deal.last_communication_text}
        </span>
      ) : null;
    if (key.startsWith('field:')) {
      const id = Number(key.slice(6)),
        field = customFields.find(item => item.id === id && item.entity_type === 'deal');
      if (!field) return null;
      const raw = customValues[id] || '',
        display =
          field.field_type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(raw)
            ? new Date(raw + 'T00:00:00').toLocaleDateString(intlLocale())
            : raw || '—';
      return (
        <span className="card-custom-field" title={`${field.name}: ${display}`}>
          <small>{field.name}:</small> {display}
        </span>
      );
    }
    return null;
  }
  // поля карточки парами в строку. Строка с тегами переносится: статус задачи встаёт справа рядом с тегами, если
  // помещается, иначе — строкой ниже; без тегов лишней строки нет
  const rows = [];
  for (let i = 0; i < fields.length; i += 2) rows.push(fields.slice(i, i + 2));
  return (
    <article
      role="button"
      tabIndex={0}
      aria-label={onSelect ? t('Выбрать сделку {0}', { 0: deal.name }) : t('Открыть сделку {0}', { 0: deal.name })}
      aria-pressed={onSelect ? selected : undefined}
      data-board-item={deal.id}
      data-deal={deal.id}
      // массовые действия: щелчок по карточке ставит флажок, перенос и открытие сделки выключены
      onPointerDown={onSelect ? undefined : event => onPointerDown?.(event, deal, index)}
      onDragStart={event => event.preventDefault()}
      className={
        'deal-card' +
        (dragging ? ' is-dragging' : '') +
        (onSelect ? ' is-selectable' : '') +
        (selected ? ' is-selected' : '')
      }
      onClick={event => {
        // в режиме массовых действий название сделки открывает её, всё остальное на карточке выбирает
        if (onSelect) return event.target.closest('.card-title') ? onOpen(deal.id) : onSelect(deal.id);
        if (wasDragged?.()) return;
        // Cmd/Ctrl/Shift-щелчок — сделка в новой вкладке, как у ссылок
        if (onNewTab && !plainClick(event)) return void window.open(pathForDeal(deal.id), '_blank', 'noopener');
        onOpen(deal.id);
      }}
      // средняя кнопка и правая кнопка («Открыть в новой вкладке») — как у ссылки
      onAuxClick={
        onNewTab && !onSelect
          ? event => {
              if (event.button !== 1) return;
              event.preventDefault();
              window.open(pathForDeal(deal.id), '_blank', 'noopener');
            }
          : undefined
      }
      onContextMenu={onNewTab && !onSelect ? event => onNewTab(event, pathForDeal(deal.id)) : undefined}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (onSelect) onSelect(deal.id);
          else onOpen(deal.id);
        }
      }}
    >
      {onSelect && (
        <label
          className="card-check"
          onPointerDown={event => event.stopPropagation()}
          onClick={event => event.stopPropagation()}
        >
          <input
            type="checkbox"
            className="check"
            checked={selected}
            onChange={() => onSelect(deal.id)}
            aria-label={t('Выбрать сделку {0}', { 0: deal.name })}
          />
        </label>
      )}
      {rows.slice(0, 1).map((row, index) => (
        <div className="card-data-row" key={row.join(':') + index}>
          {row.map(key => (
            <React.Fragment key={key}>{renderField(key)}</React.Fragment>
          ))}
        </div>
      ))}
      <div className="card-title">{deal.name}</div>
      {rows.slice(1).map((row, index) => (
        <div
          className={'card-data-row' + (row.includes('tags') && tags.length ? ' card-tags-row' : '')}
          key={row.join(':') + index}
        >
          {row.map(key => (
            <React.Fragment key={key}>{renderField(key)}</React.Fragment>
          ))}
        </div>
      ))}
      {chatBadge && !fields.includes('task') && (
        <div className="card-data-row">
          <span className="card-task-counters">{chatBadge}</span>
        </div>
      )}
    </article>
  );
}

// карточка перерисовывается, только если поменялись её данные: при переносе по доске это убирает заминки в Safari
export default React.memo(DealCard);
