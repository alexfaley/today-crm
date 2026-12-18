// Всплывающая панель выбора (календарь, время): своё место у кнопки, поверх окон и прокрутки.
// position: fixed по координатам кнопки — панель не обрезают окна с overflow: hidden. Сама панель остаётся
// внутри своего меню или формы: щелчок по ней для меню «Период», фильтров и окон — щелчок внутри, а не мимо.
// Открывается вниз, если места мало — вверх; по ширине не выходит за экран.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

const pad = n => String(n).padStart(2, '0');
export const toKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const fromKey = key => {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
};

const GAP = 6,
  EDGE = 8;

export function useFloatingPanel({ width, height }) {
  const [open, setOpen] = useState(false),
    [style, setStyle] = useState(null);
  const anchor = useRef(null),
    panel = useRef(null);

  // место считаем до отрисовки, чтобы панель не мигала в углу экрана
  useLayoutEffect(() => {
    if (!open || !anchor.current) return;
    const r = anchor.current.getBoundingClientRect(),
      h = panel.current?.offsetHeight || height,
      w = panel.current?.offsetWidth || width;
    const below = window.innerHeight - r.bottom,
      up = below < h + GAP + EDGE && r.top > below;
    setStyle({
      position: 'fixed',
      left: Math.max(EDGE, Math.min(r.left, window.innerWidth - w - EDGE)),
      top: up ? Math.max(EDGE, r.top - h - GAP) : r.bottom + GAP,
    });
  }, [open, width, height]);

  useEffect(() => {
    if (!open) {
      setStyle(null);
      return;
    }
    const inside = target => anchor.current?.contains(target) || panel.current?.contains(target);
    const down = event => {
      if (!inside(event.target)) setOpen(false);
    };
    const key = event => {
      if (event.key === 'Escape') {
        setOpen(false);
        anchor.current?.focus();
      }
    };
    // окно или страницу прокрутили — кнопка уехала, панель закрываем
    const scroll = event => {
      if (!panel.current?.contains(event.target)) setOpen(false);
    };
    const resize = () => setOpen(false);
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', resize);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', key);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', resize);
    };
  }, [open]);

  // placed — панель уже стоит на месте и видна: только теперь в неё можно перевести фокус
  return { open, setOpen, anchor, panel, placed: !!style, style: style || { position: 'fixed', visibility: 'hidden' } };
}
