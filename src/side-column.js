// today CRM: колонка справа от подменю — «Архив» у «Сделок», «Мои отчёты» у «Отчётов».
// С мышью открывается наведением на строку-переключатель и щелчком; наведение на другие строки подменю её закрывает.
// На сенсорном экране — только щелчком, повторный щелчок закрывает. Esc закрывает всегда.
import { useEffect, useRef, useState } from 'react';

export const HOVER =
  typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;

export function useSideColumn() {
  const [open, setOpen] = useState(false),
    timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return undefined;
    const esc = event => event.key === 'Escape' && setOpen(false);
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [open]);
  const later = value => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(value), 120);
  };
  return {
    open,
    setOpen,
    toggle: {
      'aria-expanded': open,
      onClick: () => {
        clearTimeout(timer.current);
        setOpen(value => (HOVER ? true : !value));
      },
      ...(HOVER ? { onMouseEnter: () => later(true) } : {}),
    },
    // другие строки подменю: наведение закрывает колонку
    away: HOVER ? { onMouseEnter: () => later(false) } : {},
    column: { onMouseEnter: () => clearTimeout(timer.current) },
  };
}

// Несколько колонок у одного подменю, открыта одна: «Архив» и группы воронок у «Сделок».
// open — ключ открытой колонки или null; toggle(key) — свойства строки-переключателя; openLater(key) — открыть
// с той же задержкой, что наведение (воронку тянут над плашкой группы: браузер шлёт dragenter вместо mouseenter).
export function useSideColumns() {
  const [open, setOpen] = useState(null),
    timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (open == null) return undefined;
    const esc = event => event.key === 'Escape' && setOpen(null);
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [open]);
  const later = value => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(value), 120);
  };
  return {
    open,
    setOpen,
    openLater: later,
    toggle: key => ({
      'aria-expanded': open === key,
      onClick: () => {
        clearTimeout(timer.current);
        setOpen(value => (HOVER ? key : value === key ? null : key));
      },
      ...(HOVER ? { onMouseEnter: () => later(key) } : {}),
    }),
    away: HOVER ? { onMouseEnter: () => later(null) } : {},
    column: { onMouseEnter: () => clearTimeout(timer.current) },
  };
}
