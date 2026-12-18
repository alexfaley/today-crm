import { t } from './i18n.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Close } from './icons.jsx';
import './undo-toast.css';

export const UNDO_EVENT = 'crm:undo';
const SHOW_MS = 6000;
const typing = target => target?.closest?.('input, textarea, select, [contenteditable="true"]');

// «Удалено 10 задач · Отменить» в левом нижнем углу на 6 секунд после действия, которое можно вернуть.
// Всегда слева, с отступом от края; в карточке сделки — ровно по ширине содержимого левой колонки.
// Действие приходит событием UNDO_EVENT от api() (в ответе сервера есть undo); ⌘Z / Ctrl+Z — то же, что кнопка.
// Наведение и фокус останавливают отсчёт. Новое действие заменяет прежнее.
export default function UndoToast({ api, onUndone, onError }) {
  const [item, setItem] = useState(null),
    [state, setState] = useState('ready'),
    [paused, setPaused] = useState(false);
  const timer = useRef(0),
    left = useRef(SHOW_MS),
    startedAt = useRef(0);

  const hide = () => {
    clearTimeout(timer.current);
    setItem(null);
  };
  const run = ms => {
    clearTimeout(timer.current);
    startedAt.current = Date.now();
    left.current = ms;
    timer.current = setTimeout(() => setItem(null), ms);
  };
  useEffect(() => {
    const show = event => {
      setItem(event.detail);
      setState('ready');
      setPaused(false);
      run(SHOW_MS);
    };
    window.addEventListener(UNDO_EVENT, show);
    return () => {
      window.removeEventListener(UNDO_EVENT, show);
      clearTimeout(timer.current);
    };
  }, []);

  const pause = () => {
    if (!item || state !== 'ready' || paused) return;
    clearTimeout(timer.current);
    left.current = Math.max(1000, left.current - (Date.now() - startedAt.current));
    setPaused(true);
  };
  const resume = () => {
    if (!item || state !== 'ready' || !paused) return;
    setPaused(false);
    run(left.current);
  };

  const undo = async () => {
    if (!item || item.note || state !== 'ready') return;
    clearTimeout(timer.current);
    setState('busy');
    try {
      const result = await api('/undo/' + item.token, { method: 'POST' });
      setState('done');
      setItem({
        ...item,
        label: result.skipped ? t('Отменено, кроме {0}: их уже изменили', { 0: result.skipped }) : t('Отменено'),
      });
      run(result.skipped ? 4000 : 1500);
      await onUndone();
    } catch (error) {
      hide();
      onError(error);
    }
  };
  const undoByKey = useEffectEvent(event => {
    if (!item || item.note || state !== 'ready' || typing(event.target)) return;
    event.preventDefault();
    undo();
  });
  useEffect(() => {
    const key = event => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'z') undoByKey(event);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  // место у левого края: в карточке сделки — по содержимому левой колонки, иначе — сразу за боковым меню
  const [place, setPlace] = useState(null);
  useEffect(() => {
    if (!item) return undefined;
    const measure = () => {
      if (window.innerWidth <= 640) return setPlace(null); // на телефоне — во всю ширину, правило в undo-toast.css
      const inset = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--space-24')) || 0;
      const panel = document.querySelector('.deal-detail .detail-left');
      if (panel) {
        const r = panel.getBoundingClientRect();
        return setPlace({ left: r.left + inset, width: r.width - 2 * inset });
      }
      const side = document.querySelector('.side');
      setPlace({ left: (side ? side.getBoundingClientRect().right : 0) + inset });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [item]);

  if (!item) return null;
  return (
    <div
      className={'undo-toast' + (paused ? ' paused' : '') + (place?.width ? ' is-fitted' : '')}
      style={place ? { left: place.left, width: place.width } : undefined}
      role="status"
      onPointerEnter={pause}
      onPointerLeave={resume}
      onFocus={pause}
      onBlur={resume}
    >
      <span className="undo-toast-text">{item.label}</span>
      {state !== 'done' && !item.note && (
        <button type="button" className="undo-toast-action" disabled={state === 'busy'} onClick={undo}>
          {t('Отменить')}
        </button>
      )}
      <button type="button" className="undo-toast-close" aria-label={t('Закрыть')} onClick={hide}>
        <Close size="sm" />
      </button>
      {state === 'ready' && (
        <i className="undo-toast-time" key={item.token} style={{ animationDuration: SHOW_MS + 'ms' }} />
      )}
    </div>
  );
}
