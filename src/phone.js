// today CRM: признак телефона. Узкое окно с сенсорным экраном без наведения —
// своя мобильная оболочка: «Мои задачи» первым экраном, сделки списком, карточка сделки с кнопками связи.
// Планшет и узкое окно компьютера остаются с настольным видом.
import { useCallback, useSyncExternalStore } from 'react';

export const PHONE_QUERY = '(max-width: 760px) and (hover: none) and (pointer: coarse)';
// разделы, которых на телефоне нет: старая ссылка ведёт на первый экран («Мой день» или «Мои задачи»)
export const PHONE_HIDDEN_VIEWS = ['reports', 'settings', 'pipeline-settings'];

const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(PHONE_QUERY) : null;
export const isPhone = () => !!media?.matches;
const subscribe = fn => {
  media?.addEventListener?.('change', fn);
  return () => media?.removeEventListener?.('change', fn);
};
export const usePhone = () => useSyncExternalStore(subscribe, isPhone, () => false);
// любое медиаусловие окна: usePhone требует ещё и сенсорный экран, а узкое окно компьютера тоже бывает нужно отличить
// (строка ввода сделки до 760 px — прежняя раскладка)
const matches = query => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches;
export function useMedia(query) {
  const subscribe = useCallback(
    fn => {
      const list = typeof window !== 'undefined' ? window.matchMedia?.(query) : null;
      list?.addEventListener?.('change', fn);
      return () => list?.removeEventListener?.('change', fn);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => matches(query),
    () => false,
  );
}
