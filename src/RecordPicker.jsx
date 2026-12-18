import { t } from './i18n.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Check, ChevronDown, Add } from './icons.jsx';
import { apiPage } from './api.js';
import { formatCount as count, recordPaths as paths, useRecordSearch } from './record-search.js';
import './record-picker.css';
import { useDismiss } from './use-dismiss.js';

// today CRM: выбор контакта или компании с поиском по всей базе на сервере.
// Раньше выбор шёл по списку, загруженному в браузер (500 последних): старые записи нельзя было выбрать,
// а текущий старый контакт показывался «—». Теперь ищем по имени, телефону в любом написании, почте и своим полям,
// показываем, сколько найдено всего, и догружаем следующую страницу. Текущее значение берём из самой записи (display).
const nouns = { contact: 'контакт', company: t('компанию') };
const scrollBox = el => {
  for (let e = el?.parentElement; e && e !== document.body; e = e.parentElement) {
    const o = getComputedStyle(e).overflowY;
    if (o === 'auto' || o === 'scroll') return e.getBoundingClientRect();
  }
  return { top: 0, bottom: window.innerHeight };
};
const subtitle = (kind, item) =>
  kind === 'contact' ? [item.company_name, item.phone].filter(Boolean).join(' · ') : item.phone || item.email || '';

export default function RecordPicker({
  kind,
  label,
  value,
  display,
  onChange,
  exclude = [],
  field = false,
  className = '',
  placement = 'auto',
  placeholder = '—',
  allowEmpty = true,
  defaultOpen = false,
  onDismiss,
  disabled = false,
  autoFocus = false,
  onCreate,
}) {
  const [open, setOpen] = useState(false),
    [down, setDown] = useState(placement === 'down'),
    [query, setQuery] = useState(''),
    [known, setKnown] = useState(''),
    ref = useRef(null);
  const current = display || known;
  // имя текущей записи, если его не передали: один запрос по id
  useEffect(() => {
    if (display || !value) return;
    let alive = true;
    apiPage(`${paths[kind]}?ids=${Number(value)}&limit=1`)
      .then(page => alive && setKnown(page.items[0]?.name || `#${value}`))
      .catch(() => alive && setKnown(`#${value}`));
    return () => {
      alive = false;
    };
  }, [kind, value, display]);
  const result = useRecordSearch(kind, query, open);
  const place = () => {
    if (placement !== 'auto' || !ref.current) return;
    const r = ref.current.getBoundingClientRect(),
      box = scrollBox(ref.current);
    setDown(r.top - box.top < 360 && box.bottom - r.bottom > r.top - box.top);
  };
  const openMenu = () => {
    place();
    setOpen(true);
  };
  const close = chosen => {
    setOpen(false);
    setQuery('');
    if (!chosen) onDismiss?.();
  };
  const choose = item => {
    if (item) setKnown(item.name);
    onChange(item ? item.id : '', item || null);
    close(true);
  };
  const openOnMount = useEffectEvent(() => {
    if (defaultOpen) openMenu();
  });
  useEffect(() => {
    openOnMount();
  }, []);
  useDismiss(open, () => close(false), ref);
  const skip = new Set(exclude.map(Number));
  const shown = result.items.filter(item => !skip.has(item.id));
  // «+ Создать компанию «…»»: есть onCreate, что-то вписано и точно такой записи среди найденных нет
  const typed = query.trim(),
    [creating, setCreating] = useState(false);
  const canCreate =
    !!onCreate &&
    !!typed &&
    !result.items.some(item => item.name.toLocaleLowerCase('ru-RU') === typed.toLocaleLowerCase('ru-RU'));
  const create = async () => {
    if (creating) return;
    setCreating(true);
    try {
      const item = await onCreate(typed);
      if (item?.id) choose(item);
    } finally {
      setCreating(false);
    }
  };
  const hiddenHere = result.items.length - shown.length;
  return (
    <div className={'pick-menu record-picker ' + (field ? 'pick-menu-field ' : '') + className} ref={ref}>
      <button
        type="button"
        className={'pick-menu-button' + (field ? ' pick-field field' : '')}
        aria-label={label || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        autoFocus={autoFocus}
        onClick={() => (open ? close(false) : openMenu())}
      >
        <span className="pick-menu-current">{value ? current || '…' : placeholder}</span>
        <ChevronDown size="sm" />
      </button>
      {open && (
        <div
          className={'pick-menu-list has-search' + (down ? ' down' : '')}
          role="listbox"
          aria-label={label || undefined}
          onScroll={event => {
            // дошли до конца — подгружаем следующую страницу сами, кнопка «Ещё» остаётся для клавиатуры
            const el = event.currentTarget;
            if (el.scrollHeight - el.scrollTop - el.clientHeight < 80 && !result.loading) result.more();
          }}
        >
          <input
            className="pick-menu-search"
            type="search"
            autoFocus
            placeholder={t('Имя, телефон или почта')}
            aria-label={t('Найти {0}', { 0: nouns[kind] })}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault();
                if (shown[0]) choose(shown[0]);
                else if (canCreate && !result.loading) create();
              }
            }}
          />
          {canCreate && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              className="record-picker-create"
              disabled={creating}
              onClick={create}
            >
              <Add size="sm" />
              <span className="record-picker-name">
                {creating ? t('Создаём…') : t('Создать {0} «{1}»', { 0: nouns[kind], 1: typed })}
              </span>
            </button>
          )}
          {allowEmpty && value && !query && (
            <button type="button" role="option" aria-selected={false} onClick={() => choose(null)}>
              <Check size="sm" />—
            </button>
          )}
          {shown.map(item => (
            <button
              type="button"
              role="option"
              aria-selected={String(item.id) === String(value)}
              key={item.id}
              className={String(item.id) === String(value) ? 'selected' : ''}
              onClick={() => choose(item)}
            >
              <Check size="sm" />
              <span className="record-picker-name">{item.name}</span>
              {subtitle(kind, item) && <small className="record-picker-sub">{subtitle(kind, item)}</small>}
            </button>
          ))}
          {result.error && <span className="pick-menu-empty">{result.error}</span>}
          {!result.error && !result.loading && !result.total && (
            <span className="pick-menu-empty">
              {query.trim() ? (kind === 'company' ? t('Такой компании нет') : t('Никого не нашли')) : t('Пока пусто')}
            </span>
          )}
          {!result.error && result.total > 0 && (
            <div className="record-picker-foot">
              <span>
                {result.next != null
                  ? t('Показано {0} из {1}', { 0: count(result.items.length), 1: count(result.total) })
                  : t('Всего {0}', { 0: count(result.total) })}
                {hiddenHere > 0 ? t(', уже в сделке: {0}', { 0: hiddenHere }) : ''}
              </span>
              {result.next != null && (
                <button type="button" disabled={result.loading} onClick={result.more}>
                  {result.loading ? t('Загружаем…') : t('Ещё')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
