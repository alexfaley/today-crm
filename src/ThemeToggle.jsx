import { useEffect, useRef, useState } from 'react';
import { useDismiss } from './use-dismiss.js';
import { t } from './i18n.js';
import { Add, Check, Moon, Sun, ThemeAuto } from './icons.jsx';
import { appPath } from './app-base.js';
import { CUSTOM_SKIN_ANCHOR } from './settings-anchor.js';
import { setTheme, themeLabel, useTheme } from './theme.js';
import { quiet } from './quiet.js';
import { BUILTIN_SKINS, loadCustomSkin, setSkin, skinById, useCustomSkin, useSkin } from './skins/skin.js';

// кнопка темы внизу бокового меню показывает, что включено сейчас. Щелчок открывает
// меню: тема («Авто / Светлая / Тёмная») и скин. Выбор темы выключает скин — скин заменяет тему,
// пока включён. То же для темы — в «Настройки → Общие → Оформление». Меню открывается и наведением
// мыши, как подменю разделов: 0,12 с до открытия, 0,25 с после ухода курсора с кнопки и меню.
// Свой скин — последней строкой, если сотрудник его загрузил в «Настройки → Общие».
// Первой строкой скинов — ссылка «Загрузить свой скин» на этот блок настроек (onCustomSkin; гостю её нет)
const ICON = { graphite: Moon, light: Sun, auto: ThemeAuto };
const THEME_ORDER = ['auto', 'light', 'graphite'];

// onOpen — меню открылось: экран закрывает свои окна (фильтр сделок), чтобы меню не оказалось под ними
export default function ThemeToggle({ onOpen, onCustomSkin }) {
  const theme = useTheme(),
    skin = useSkin(),
    custom = useCustomSkin(),
    Icon = ICON[theme];
  const [open, setOpen] = useState(null); // { left, bottom } — меню справа от кнопки
  const buttonRef = useRef(null),
    menuRef = useRef(null);
  const timer = useRef(0);
  useDismiss(!!open, () => setOpen(null), [menuRef, buttonRef]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = () => {
    clearTimeout(timer.current);
    const rect = buttonRef.current.getBoundingClientRect();
    onOpen?.();
    loadCustomSkin().catch(quiet('свой скин'));
    setOpen(prev => prev || { left: rect.right + 8, bottom: Math.max(8, window.innerHeight - rect.bottom) });
  };
  // наведение мышью: открыть с задержкой, уйти с кнопки и меню — закрыть с задержкой; касание и перо — щелчком
  const hover = {
    onPointerEnter: event => {
      if (event.pointerType !== 'mouse') return;
      clearTimeout(timer.current);
      timer.current = setTimeout(show, 120);
    },
    onPointerLeave: event => {
      if (event.pointerType !== 'mouse') return;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setOpen(null), 250);
    },
  };
  const pick = action => {
    clearTimeout(timer.current);
    action();
    setOpen(null);
  };
  const current = skinById(skin);
  const skins = [...Object.entries(BUILTIN_SKINS), ...(custom ? [['custom', custom]] : [])];
  return (
    <>
      <button
        ref={buttonRef}
        className="nav-item theme-toggle"
        aria-haspopup="menu"
        aria-expanded={!!open}
        onClick={show}
        {...hover}
        title={t('Тема и скин')}
      >
        <Icon size="lg" />
        <span>{current ? t(current.name) : themeLabel(theme)}</span>
      </button>
      {open && (
        <div
          ref={menuRef}
          className="menu-panel theme-menu"
          role="menu"
          aria-label={t('Тема и скин')}
          {...hover}
          style={{ left: open.left, bottom: open.bottom }}
        >
          <p className="theme-menu-title">{t('ТЕМА')}</p>
          {THEME_ORDER.map(key => {
            const on = !current && theme === key;
            return (
              <button
                key={key}
                role="menuitemradio"
                aria-checked={on}
                onClick={() =>
                  pick(() => {
                    setSkin('');
                    setTheme(key);
                  })
                }
              >
                <span className="theme-menu-check">{on && <Check size="sm" />}</span>
                {themeLabel(key)}
              </button>
            );
          })}
          <div className="theme-menu-sep" />
          <p className="theme-menu-title">{t('СКИН')}</p>
          {onCustomSkin && (
            <a
              role="menuitem"
              className="theme-menu-link"
              href={appPath(`/settings#${CUSTOM_SKIN_ANCHOR}`)}
              onClick={event => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                event.preventDefault();
                pick(onCustomSkin);
              }}
            >
              <span className="theme-menu-check">
                <Add size="sm" />
              </span>
              {t('Загрузить свой скин')}
            </a>
          )}
          <button role="menuitemradio" aria-checked={!current} onClick={() => pick(() => setSkin(''))}>
            <span className="theme-menu-check">{!current && <Check size="sm" />}</span>
            {t('Без скина')}
          </button>
          {skins.map(([id, item]) => (
            <button key={id} role="menuitemradio" aria-checked={skin === id} onClick={() => pick(() => setSkin(id))}>
              <span className="theme-menu-check">{skin === id && <Check size="sm" />}</span>
              {t(item.name)}
              {/* образец палитры: фон, панель, акцент — значения прошли проверку скина */}
              <span className="theme-menu-swatch" aria-hidden="true">
                {['--page-bg', '--dark-side', '--accent'].map(token => (
                  <i key={token} style={{ background: item.tokens[token] }} />
                ))}
              </span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
