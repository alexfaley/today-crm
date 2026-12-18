// today CRM: одно поведение для всех всплывающих меню, списков и окон . Ставится один раз на всё приложение (installPopupBehavior в main.jsx), отдельные компоненты
// не правятся. Образец поведения — Radix и Base UI, без их кода.
//  - стрелки ↑ ↓, Home, End в любом всплывающем меню и списке выбора; свой обработчик компонента главнее
//    (если он уже отменил событие, здесь ничего не делаем);
//  - фокус при открытии меню — на выбранный или первый пункт, только когда меню открыли щелчком или клавиатурой:
//    меню, открытые наведением, фокус из поля ввода не забирают;
//  - меню, вылезшее за край окна, переворачивается над кнопкой или сдвигается внутрь (свойство translate);
//  - окна (aria-modal): Tab ходит только внутри верхнего окна; после закрытия фокус возвращается туда, где был.
const POPUP = '[role="menu"], [role="listbox"]';
const ITEM = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"]';
const KEEP = '.menu-panel, .pick-menu-list, .qt-pop, [role="menu"], [role="listbox"]';
const MODAL = '[aria-modal="true"]';
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const GAP = 8;

const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
const floating = el => ['absolute', 'fixed'].includes(getComputedStyle(el).position);
const items = popup =>
  [...popup.querySelectorAll(ITEM)].filter(
    el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true',
  );

// меню у края окна: перевернуть над кнопкой или сдвинуть внутрь
export function keepInView(el) {
  if (!el?.isConnected || !floating(el)) return;
  el.style.translate = '';
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const anchor = (el.parentElement || el).getBoundingClientRect();
  let dx = 0,
    dy = 0;
  if (r.bottom > innerHeight - GAP) {
    const above = anchor.top - GAP - r.height;
    dy = above >= GAP && r.top >= anchor.top ? above - r.top : Math.max(GAP - r.top, innerHeight - GAP - r.bottom);
  } else if (r.top < GAP) {
    const below = anchor.bottom + GAP;
    dy = below + r.height <= innerHeight - GAP && r.bottom <= anchor.bottom ? below - r.top : GAP - r.top;
  }
  if (r.right > innerWidth - GAP) dx = innerWidth - GAP - r.right;
  if (r.left + dx < GAP) dx = GAP - r.left;
  if (dx || dy) el.style.translate = `${Math.round(dx)}px ${Math.round(dy)}px`;
}

let lastIntent = 0, // время последнего щелчка или нажатия клавиши — открытие меню «намеренно», не наведением
  lastTarget = null; // куда щёлкнули или где был фокус при нажатии
// поле ввода: подсказки под ним (поиск, теги) фокус не забирают — человек печатает дальше
const typing = el => !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
// меню открыто своей кнопкой: последний щелчок или фокус — рядом с меню, в его родителе
const openedHere = menu => Date.now() - lastIntent < 400 && !!lastTarget && !!menu.parentElement?.contains(lastTarget);
const remembered = new WeakMap(); // окно → где был фокус до него
// предыдущий и нынешний фокус: окно ставит фокус в своё поле в тот же миг, как появилось, — помним, что было до него
let focusPrev = null,
  focusNow = null;

const topModal = () => [...document.querySelectorAll(MODAL)].filter(visible).pop() || null;

function onAdded(node) {
  if (!(node instanceof Element)) return;
  const popups = [node, ...node.querySelectorAll(KEEP)].filter(el => el.matches(KEEP));
  if (popups.length) requestAnimationFrame(() => popups.forEach(keepInView));
  // «открыто своей кнопкой» решаем сразу, в момент появления меню: кадр отрисовки в медленном браузере приходит
  // позже окна в 400 мс (CI, WebKit на Linux). Фокус — следующей задачей, когда React всё дорисовал
  const menus = [node, ...node.querySelectorAll(POPUP)].filter(el => el.matches(POPUP) && openedHere(el));
  if (menus.length)
    setTimeout(() =>
      menus.forEach(menu => {
        if (!menu.isConnected || !floating(menu) || typing(document.activeElement)) return;
        if (menu.contains(document.activeElement)) return;
        const list = items(menu);
        const pick = list.find(el => el.matches('[aria-selected="true"], [aria-checked="true"], .selected')) || list[0];
        pick?.focus({ preventScroll: true });
      }),
    );
  const modals = [node, ...node.querySelectorAll(MODAL)].filter(el => el.matches(MODAL));
  for (const modal of modals) {
    remembered.set(modal, modal.contains(focusNow) ? focusPrev : document.activeElement);
    requestAnimationFrame(() => {
      if (!modal.isConnected || modal.contains(document.activeElement)) return;
      const first = modal.querySelector('[autofocus]') || [...modal.querySelectorAll(FOCUSABLE)].find(visible);
      first?.focus({ preventScroll: true });
    });
  }
}

function onRemoved(node) {
  if (!(node instanceof Element)) return;
  const modals = [node, ...node.querySelectorAll(MODAL)].filter(el => el.matches(MODAL));
  for (const modal of modals) {
    const back = remembered.get(modal);
    remembered.delete(modal);
    const lost = !document.activeElement || document.activeElement === document.body;
    if (back?.isConnected && lost) back.focus({ preventScroll: true });
  }
}

function onKey(event) {
  lastIntent = Date.now();
  lastTarget = document.activeElement;
  if (event.defaultPrevented) return;
  if (event.key === 'Tab') {
    const modal = topModal();
    if (!modal || !modal.contains(document.activeElement)) return;
    const list = [...modal.querySelectorAll(FOCUSABLE)].filter(visible);
    if (!list.length) return;
    const first = list[0],
      last = list[list.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const popup = document.activeElement?.closest?.(POPUP);
  if (!popup || !floating(popup)) return;
  // в поле ввода внутри меню (переименование и т. п.) стрелки остаются полю; исключение — поле поиска списка
  const field = document.activeElement;
  if (typing(field) && !(field.tagName === 'INPUT' && field.type === 'search')) return;
  const list = items(popup);
  if (!list.length) return;
  const at = list.indexOf(document.activeElement);
  // из поля поиска в списке стрелка вниз ведёт к первому пункту
  if (at < 0 && event.key !== 'ArrowDown') return;
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? list.length - 1
        : event.key === 'ArrowDown'
          ? (at + 1) % list.length
          : (at - 1 + list.length) % list.length;
  event.preventDefault();
  list[next].focus();
}

export function installPopupBehavior() {
  if (typeof window === 'undefined' || window.__popupBehavior) return;
  window.__popupBehavior = true;
  document.addEventListener('keydown', onKey);
  document.addEventListener(
    'focusin',
    event => {
      if (event.target === focusNow) return;
      focusPrev = focusNow;
      focusNow = event.target;
    },
    true,
  );
  document.addEventListener(
    'pointerdown',
    event => {
      lastIntent = Date.now();
      lastTarget = event.target;
    },
    true,
  );
  new MutationObserver(records => {
    for (const record of records) {
      record.addedNodes.forEach(onAdded);
      record.removedNodes.forEach(onRemoved);
    }
  }).observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', () => document.querySelectorAll(KEEP).forEach(keepInView));
}
