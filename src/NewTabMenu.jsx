// «Открыть в новой вкладке» по правой кнопке (щелчок правой кнопкой в задачах и меню открывает меню открытия во вкладке). Где элемент может быть ссылкой, он ссылка (<a href>, src/DealLink.jsx): меню браузера,
// Cmd/Ctrl-щелчок и средняя кнопка работают сами. Строка задачи, карточка линии и событие календаря ссылкой быть
// не могут: щелчок по ним раскрывает задачу, внутри свои кнопки. Им — это маленькое меню: «Открыть в новой вкладке» и «Скопировать ссылку».
// Над ссылкой, полем ввода и выделенным текстом остаётся меню браузера: там свои нужные пункты.
import { t } from './i18n.js';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDismiss } from './use-dismiss.js';
import './new-tab-menu.css';

const WIDTH = 240,
  HEIGHT = 84,
  EDGE = 8;

const browserMenu = event =>
  !!event.target.closest?.('a[href], input, textarea, select, [contenteditable="true"]') ||
  !!window.getSelection?.()?.toString();

// [onContextMenu(event, href), menu]: обработчик вешается на строку, menu рисуется рядом (уходит в body порталом,
// чтобы прокручиваемые области и overflow: hidden календаря его не обрезали)
export function useNewTabMenu() {
  const [menu, setMenu] = useState(null);
  const ref = useRef(null);
  const close = () => setMenu(null);
  useDismiss(!!menu, close, ref);
  // меню стоит на месте щелчка: прокрутка или новый размер окна унесли бы строку из-под него — закрываем
  useEffect(() => {
    if (!menu) return undefined;
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [menu]);
  const onContextMenu = (event, href) => {
    if (!href || browserMenu(event)) return;
    event.preventDefault();
    let x = event.clientX,
      y = event.clientY;
    // клавиша меню или Shift+F10: координат мыши нет — меню под элементом в фокусе
    if (!x && !y) {
      const r = event.target.getBoundingClientRect();
      x = r.left;
      y = r.bottom;
    }
    setMenu({
      href,
      left: Math.max(EDGE, Math.min(x, window.innerWidth - WIDTH - EDGE)),
      top: Math.max(EDGE, Math.min(y, window.innerHeight - HEIGHT - EDGE)),
    });
  };
  const element =
    menu &&
    createPortal(
      <div ref={ref} className="menu-panel new-tab-menu" role="menu" style={{ left: menu.left, top: menu.top }}>
        <button
          type="button"
          role="menuitem"
          autoFocus
          onClick={() => {
            window.open(menu.href, '_blank', 'noopener');
            close();
          }}
        >
          {t('Открыть в новой вкладке')}
        </button>
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            // полный адрес, как «Скопировать адрес ссылки» у браузера
            navigator.clipboard?.writeText(new URL(menu.href, window.location.href).href).catch(() => {});
            close();
          }}
        >
          {t('Скопировать ссылку')}
        </button>
      </div>,
      document.body,
    );
  return [onContextMenu, element];
}
