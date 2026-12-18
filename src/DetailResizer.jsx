// today CRM: граница между данными карточки (слева) и лентой (справа). Ширина левой части тянется мышью
// или стрелками, двойной щелчок и Home возвращают обычную; выбор запоминается в браузере.
import './detail-split.css';
import { useEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { readLocal, writeLocal } from './storage.js';

// ширина левой части, px: пределы, обычная и шаг стрелок; лента справа не уже FEED_MIN
const MIN = 320,
  MAX = 760,
  NORMAL = 420,
  FEED_MIN = 327,
  STEP = 20;
// пока раскладка не измерена, считаем её такой ширины
const LAYOUT_GUESS = 1080;
// до переименования — opencrm.detailLeftWidth, ещё раньше — opencrm.dealLeftWidth
const KEY = 'today.detailLeftWidth';
const LEGACY = ['opencrm.detailLeftWidth', 'opencrm.dealLeftWidth'];
// стрелки сдвигают на шаг, Home возвращает обычную ширину
const KEY_MOVES = {
  ArrowLeft: width => width - STEP,
  ArrowRight: width => width + STEP,
  Home: () => NORMAL,
};

const storedWidth = () => {
  const width = Number([KEY, ...LEGACY].map(readLocal).find(value => value != null));
  return width >= MIN && width <= MAX ? width : NORMAL;
};
// в пределах MIN…MAX и так, чтобы ленте осталось FEED_MIN
const clampWidth = (wanted, layoutWidth) => Math.round(Math.max(MIN, Math.min(wanted, MAX, layoutWidth - FEED_MIN)));

// Состояние разделителя для страницы карточки: layoutRef и style — на раскладку, separator — свойства самого разделителя
export function useDetailSplit() {
  const [leftWidth, setLeftWidth] = useState(storedWidth);
  const layoutRef = useRef(null);
  const pressed = useRef(false);
  const applyWidth = wanted => {
    const width = clampWidth(wanted, layoutRef.current?.clientWidth || LAYOUT_GUESS);
    setLeftWidth(width);
    writeLocal(KEY, width);
  };
  // окно сузилось: левая часть уступает ленте, но не уже MIN (выбор в браузере при этом не меняется)
  useEffect(() => {
    const fitWindow = () => {
      const layoutWidth = layoutRef.current?.clientWidth;
      if (!(layoutWidth > MIN + FEED_MIN + 47)) return;
      setLeftWidth(current => Math.min(current, Math.max(MIN, layoutWidth - FEED_MIN)));
    };
    fitWindow();
    window.addEventListener('resize', fitWindow);
    return () => window.removeEventListener('resize', fitWindow);
  }, []);
  // тянуть можно только левой кнопкой; указатель захватывается, чтобы движение не терялось за пределами полоски
  const press = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    pressed.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const follow = event => {
    if (pressed.current) applyWidth(event.clientX - layoutRef.current.getBoundingClientRect().left);
  };
  const release = event => {
    pressed.current = false;
    const strip = event.currentTarget;
    if (strip.hasPointerCapture?.(event.pointerId)) strip.releasePointerCapture(event.pointerId);
  };
  const stepByKey = event => {
    if (!Object.hasOwn(KEY_MOVES, event.key)) return;
    event.preventDefault();
    applyWidth(KEY_MOVES[event.key](leftWidth));
  };
  const separator = {
    'aria-valuenow': leftWidth,
    onPointerDown: press,
    onPointerMove: follow,
    onPointerUp: release,
    onPointerCancel: release,
    onDoubleClick: () => applyWidth(NORMAL),
    onKeyDown: stepByKey,
  };
  return { layoutRef, style: { '--detail-left-width': `${leftWidth}px` }, separator };
}

export default function DetailResizer({ split }) {
  return (
    <div
      className="detail-resizer"
      role="separator"
      aria-label={t('Ширина данных карточки')}
      aria-orientation="vertical"
      aria-valuemin={MIN}
      aria-valuemax={MAX}
      tabIndex={0}
      title={t('Перетащите, чтобы изменить ширину; двойной клик — сбросить')}
      {...split.separator}
    />
  );
}
