import { useLayoutEffect, useRef, useState } from 'react';
import { accountStatus } from './access.js';
import { channelTitle } from './comms-view.js';
import { ChevronLeft, ChevronRight, People } from './icons.jsx';
import { t } from './i18n.js';

// Канал передаёт название и состояние связи. Для аватара достаточно инициалов, без запроса фотографии в Telegram.
function initials(name) {
  return (
    name
      .split(/\s+/)
      .filter(word => word.length > 1)
      .slice(0, 2)
      .map(word => Array.from(word)[0])
      .join('')
      .toUpperCase() || Array.from(name)[0]
  );
}

export const accountName = title => title.replace(/^Telegram · /, '') || title;
const palette = [1, 4, 2, 5, 7, 8, 6, 3, 9, 10];

// Цвет зависит от канала, а не от позиции в отфильтрованном списке диалогов.
export function accountColors(channels, items) {
  const colors = new Map();
  const free = new Set(palette);
  // У сотрудника с доступом только на чтение список отправителей пуст. Канал берём из доступных ему диалогов.
  const codes = new Set(channels.map(c => c.code).sort());
  for (const code of items
    .map(item => item.channel)
    .filter(Boolean)
    .sort())
    codes.add(code);
  for (const code of codes) {
    const hash = Array.from(code).reduce((n, c) => (n * 31 + c.codePointAt(0)) >>> 0, 0);
    const preferred = palette[hash % palette.length];
    const chosen = free.has(preferred) ? preferred : (free.values().next().value ?? preferred);
    free.delete(chosen);
    colors.set(code, 'var(--chart-' + chosen + ')');
  }
  return colors;
}

export function DialogIdentity({ title, color }) {
  const name = accountName(title);
  return (
    <div className="dialog-identity">
      <span className="dialog-avatar" style={{ backgroundColor: color }} aria-hidden="true">
        {initials(name.split(' · ')[0])}
      </span>
      <div>
        <small>{t('Аккаунт диалога')}</small>
        <strong>{name}</strong>
      </div>
    </div>
  );
}

function AccountButton({ item, selected, onSelect, color }) {
  const title = item ? item.title || channelTitle(item.code) : t('Все аккаунты');
  const label = [title, accountStatus(item)].filter(Boolean).join(' · ');
  const name = item ? accountName(title).split(' · ')[0] : t('Все');
  return (
    <button
      type="button"
      className="dialog-account"
      title={label}
      aria-label={label}
      aria-pressed={selected}
      value={item?.code || ''}
      onClick={() => onSelect(item?.code || '')}
    >
      <span className="dialog-avatar" style={{ backgroundColor: color }} aria-hidden="true" data-status={item?.status}>
        {item ? initials(name) : <People size="lg" />}
      </span>
      <span className="dialog-account-name">{name}</span>
    </button>
  );
}

export default function DialogAccounts({ channels, channel, onSelect, colors }) {
  const track = useRef(null);
  const [edges, setEdges] = useState({ start: true, end: true });
  const measure = () => {
    const el = track.current;
    const start = el.scrollLeft <= 1;
    const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
    setEdges(old => (old.start === start && old.end === end ? old : { start, end }));
  };
  useLayoutEffect(() => {
    const el = track.current;
    const reveal = () => {
      const current = el.querySelector('[aria-pressed=true]');
      if (current) {
        const left = current.offsetLeft;
        if (left < el.scrollLeft) el.scrollLeft = left;
        else if (left + current.offsetWidth > el.scrollLeft + el.clientWidth)
          el.scrollLeft = left + current.offsetWidth - el.clientWidth;
      }
      measure();
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    return () => observer.disconnect();
  }, [channel, channels.length]);
  const move = direction => {
    const el = track.current;
    el.scrollBy({ left: direction * el.clientWidth });
  };
  const keys = event => {
    const buttons = Array.from(event.currentTarget.querySelectorAll('.dialog-account'));
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: buttons.length - 1 }[event.key];
    if (typeof next !== 'number') return;
    event.preventDefault();
    buttons[next]?.focus();
  };
  const arrows = !edges.start || !edges.end;
  return (
    <div className="dialog-accounts" role="group" aria-label={t('Аккаунт мессенджера')} onKeyDown={keys}>
      <AccountButton selected={!channel} onSelect={onSelect} />
      {arrows && (
        <button
          className="dialog-scroll"
          type="button"
          aria-label={t('Предыдущий аккаунт')}
          disabled={edges.start}
          onClick={() => move(-1)}
        >
          <ChevronLeft size="md" />
        </button>
      )}
      <div className="dialog-account-track" ref={track} onScroll={measure}>
        {channels.map(item => (
          <AccountButton
            key={item.code}
            color={colors.get(item.code)}
            item={item}
            selected={item.code === channel}
            onSelect={onSelect}
          />
        ))}
      </div>
      {arrows && (
        <button
          className="dialog-scroll"
          type="button"
          aria-label={t('Следующий аккаунт')}
          disabled={edges.end}
          onClick={() => move(1)}
        >
          <ChevronRight size="md" />
        </button>
      )}
    </div>
  );
}
