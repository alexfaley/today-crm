import { quiet } from './quiet.js';
import { t } from './i18n.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Pipette } from './icons.jsx';
import { ALL_COLORS, DEFAULT_CUSTOM, GRAYS, PALETTE, validColor } from './color-palette.js';
import { useDismiss } from './use-dismiss.js';
import './color-picker.css';

// today CRM: палитра цвета этапа и тега: 30 готовых цветов, серые «неактуальные»,
// «Ваши цвета» (свои цвета, уже заданные этапам и тегам) и «Свой цвет…». allowNone — кнопка «Без цвета» (у тегов).
// inline — палитра строкой в потоке (окно «Управление тегами»); иначе всплывает поверх страницы под своим местом
// и сдвигается внутрь окна: узкая панель сделки и края экрана её не обрезают
export default function ColorPicker({
  title,
  value,
  onPick,
  onClose,
  api,
  allowNone = false,
  className = '',
  inline = false,
}) {
  const ref = useRef(null),
    [place, setPlace] = useState(null),
    [custom, setCustom] = useState([]),
    [own, setOwn] = useState(validColor(value) ? value : DEFAULT_CUSTOM),
    // «Применить» — только после выбора своего цвета, иначе кнопка поставила бы цвет по умолчанию
    [picked, setPicked] = useState(false);
  useDismiss(true, onClose, ref);
  useLayoutEffect(() => {
    if (inline || !ref.current?.parentElement) return;
    const anchor = ref.current.parentElement.getBoundingClientRect(),
      box = ref.current.getBoundingClientRect(),
      gap = 8;
    const left = Math.max(gap, Math.min(anchor.left, window.innerWidth - box.width - gap));
    const below = anchor.bottom + 6;
    const top = below + box.height + gap <= window.innerHeight ? below : Math.max(gap, anchor.top - box.height - 6);
    setPlace({ left, top });
  }, [inline, custom.length]);
  useEffect(() => {
    let live = true;
    api?.('/colors/used')
      .then(list => {
        if (live) setCustom(list.filter(c => validColor(c) && !ALL_COLORS.includes(c.toLowerCase())));
      })
      .catch(quiet('свои цвета'));
    return () => {
      live = false;
    };
  }, [api]);
  const current = String(value || '').toLowerCase();
  const swatch = color => (
    <button
      type="button"
      key={color}
      className={'cp-swatch' + (current === color.toLowerCase() ? ' on' : '')}
      style={{ background: color }}
      aria-label={t('Цвет {0}', { 0: color })}
      aria-pressed={current === color.toLowerCase()}
      onClick={() => onPick(color)}
    >
      {current === color.toLowerCase() && <Check size="xs" />}
    </button>
  );
  return (
    <div
      className={'color-picker ' + (inline ? 'is-inline ' : 'is-floating ') + className}
      style={place ? { left: place.left, top: place.top } : undefined}
      ref={ref}
      role="dialog"
      aria-label={title}
    >
      <div className="cp-title">{title}</div>
      {PALETTE.map((row, i) => (
        <div className="cp-row" key={i}>
          {row.map(swatch)}
        </div>
      ))}
      <div className="cp-sub">{t('Неактуальные — серые')}</div>
      <div className="cp-row">{GRAYS.map(swatch)}</div>
      {custom.length > 0 && (
        <>
          <div className="cp-sub">{t('Ваши цвета')}</div>
          <div className="cp-row">{custom.map(swatch)}</div>
        </>
      )}
      <div className="cp-foot">
        <label className="cp-own btn btn-sm">
          <Pipette size="sm" />
          {t('Свой цвет…')}
          <input
            type="color"
            value={own}
            aria-label={t('Свой цвет')}
            onChange={event => {
              setOwn(event.target.value);
              setPicked(true);
            }}
          />
        </label>
        {picked && validColor(own) && !ALL_COLORS.includes(own.toLowerCase()) && own !== value && (
          <button type="button" className="btn btn-sm btn-primary" onClick={() => onPick(own)}>
            <span className="cp-dot" style={{ background: own }} /> {t('Применить')}
          </button>
        )}
        {allowNone && (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => onPick('')}>
            {t('Без цвета')}
          </button>
        )}
      </div>
    </div>
  );
}
