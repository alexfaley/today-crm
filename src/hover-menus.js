// today CRM: меню разделов при наведении. Мышь с наведением (компьютер): «Сделки», «Задачи»,
// «Отчёты», «Настройки» открывают меню наведением (воронки, вкладки задач и отчётов, разделы настроек), щелчок ведёт
// в раздел. Без наведения (телефон, планшет) щелчок по «Сделкам» открывает меню воронок. Меню не закрывается, пока
// в нём правят имя воронки или подтверждают удаление.
import { useRef, useState } from 'react';

export const HOVER_MENUS = ['deals', 'tasks', 'lists', 'reports', 'settings', 'search'];
export const canHover =
  typeof window !== 'undefined' && !!window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;

export function useHoverMenus() {
  const [listMenu, setListMenu] = useState(false),
    [dealMenu, setDealMenu] = useState(false),
    [sectionMenu, setSectionMenu] = useState(null);
  const hoverMenuTimer = useRef(0);
  const openHoverMenu = key => {
    clearTimeout(hoverMenuTimer.current);
    hoverMenuTimer.current = setTimeout(() => {
      setListMenu(false);
      setDealMenu(key === 'deals');
      setSectionMenu(key === 'deals' ? null : key);
    }, 120);
  };
  const leaveHoverMenu = () => {
    clearTimeout(hoverMenuTimer.current);
    hoverMenuTimer.current = setTimeout(function close() {
      const active = document.activeElement,
        menu = document.querySelector('.hover-menu');
      const busy =
        menu &&
        (menu.querySelector('.is-editing, .is-confirming') ||
          (menu.contains(active) && ['INPUT', 'TEXTAREA'].includes(active.tagName)));
      if (busy) hoverMenuTimer.current = setTimeout(close, 400);
      else {
        setDealMenu(false);
        setSectionMenu(null);
      }
    }, 250);
  };
  const keepHoverMenu = () => clearTimeout(hoverMenuTimer.current);
  const hoverHandlers = key =>
    canHover ? { onMouseEnter: () => openHoverMenu(key), onMouseLeave: leaveHoverMenu } : {};
  return {
    listMenu,
    setListMenu,
    dealMenu,
    setDealMenu,
    sectionMenu,
    setSectionMenu,
    openHoverMenu,
    leaveHoverMenu,
    keepHoverMenu,
    hoverHandlers,
  };
}
