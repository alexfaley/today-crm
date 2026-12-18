// today CRM: общее правило для всех всплывающих окон — щелчок мимо окна и Esc закрывают его.
// «Мимо» — вне всех переданных refs: само окно и кнопка, которая его открывает (иначе щелчок по кнопке сначала
// закроет окно, а потом снова откроет). Окно внутри окна (календарь в фильтре) лежит в DOM внутри своего родителя,
// поэтому щелчок по нему для родителя — щелчок внутри.
// keep — CSS-селектор элементов, щелчок по которым тоже «внутри» (кнопка-переключатель в другом компоненте).
// escapeFirst — Esc закрывает только это окно и не доходит до окна, в котором оно стоит (меню внутри карточки задачи).
// Модальные окна с затемнением закрываются своим фоном и этот хук не используют.
import { useEffect, useEffectEvent, useRef } from 'react';

export function useDismiss(open, onClose, refs, { escape = true, escapeFirst = false, keep } = {}) {
  const close = useEffectEvent(event => onClose(event));
  // где был фокус до открытия: меню закрылось, а фокус остался «нигде» — возвращаем его на кнопку
  const before = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    before.current = document.activeElement;
    return () => {
      const lost = !document.activeElement || document.activeElement === document.body;
      if (lost && before.current?.isConnected) before.current.focus({ preventScroll: true });
    };
  }, [open]);
  const list = Array.isArray(refs) ? refs : [refs];
  const inside = useEffectEvent(
    target => list.some(ref => ref?.current?.contains(target)) || (!!keep && !!target.closest?.(keep)),
  );
  useEffect(() => {
    if (!open) return undefined;
    const away = event => {
      if (!inside(event.target)) close(event);
    };
    const key = event => {
      if (event.key !== 'Escape') return;
      if (escapeFirst) event.stopPropagation();
      close(event);
    };
    document.addEventListener('mousedown', away);
    if (escape) document.addEventListener('keydown', key, escapeFirst);
    return () => {
      document.removeEventListener('mousedown', away);
      if (escape) document.removeEventListener('keydown', key, escapeFirst);
    };
  }, [open, escape, escapeFirst]);
}
