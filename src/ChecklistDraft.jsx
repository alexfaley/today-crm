// Чек-лист при постановке задачи: пункты живут в черновике формы и уходят
// вместе с задачей одним запросом. Enter добавляет пункт, Cmd+Enter (Ctrl+Enter) ставит задачу.
import { useEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { Add, Checklist, Close } from './icons.jsx';
import { MAX_ITEMS, MAX_ITEM_LENGTH, splitBullets } from './checklist-text.js';
import './checklist-draft.css';

// onChange получает новый список сразу; onSubmit вызывается после того, как в список попал недописанный пункт
export default function ChecklistDraft({ items, onChange, onSubmit }) {
  const [text, setText] = useState('');
  const input = useRef(null);
  useEffect(() => input.current?.focus({ preventScroll: true }), []);
  // недописанный пункт попадает в список, когда фокус уходит из строки: «Поставить» не теряет его
  const commit = () => {
    const value = text.trim();
    if (!value || items.length >= MAX_ITEMS) return items;
    const next = [...items, value];
    setText('');
    onChange(next);
    return next;
  };
  const full = items.length >= MAX_ITEMS;
  return (
    <div className="ck" role="group" aria-label={t('Чек-лист')}>
      {items.map((item, index) => (
        <div key={index} className="ck-row">
          <input className="check ck-box" type="checkbox" disabled tabIndex={-1} aria-hidden="true" />
          <span className="ck-text" title={item}>
            {item}
          </span>
          <button
            type="button"
            className="ck-x"
            aria-label={t('Убрать пункт')}
            onClick={() => onChange(items.filter((_, i) => i !== index))}
          >
            <Close size="sm" />
          </button>
        </div>
      ))}
      <div className="ck-row ck-new">
        <span className="ck-box ck-plus" aria-hidden="true">
          <Add size="sm" />
        </span>
        <input
          ref={input}
          className="ck-input"
          value={text}
          maxLength={MAX_ITEM_LENGTH}
          disabled={full}
          placeholder={
            full
              ? t('Не больше {0} пунктов', { 0: MAX_ITEMS })
              : items.length
                ? t('Ещё пункт — Enter')
                : t('Первый пункт — Enter, следующий')
          }
          aria-label={t('Новый пункт')}
          onChange={event => setText(event.target.value)}
          onBlur={commit}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              commit();
              onSubmit?.();
            } else if (event.key === 'Enter') {
              event.preventDefault();
              commit();
            } else if (event.key === 'Backspace' && !text && items.length) {
              // пустая строка и Backspace: последний пункт возвращается в строку на правку
              event.preventDefault();
              setText(items[items.length - 1]);
              onChange(items.slice(0, -1));
            }
          }}
        />
        <span className="ck-x ck-gap" aria-hidden="true" />
      </div>
    </div>
  );
}

// Кнопка панели «Чек-лист»: включает блок пунктов, повторное нажатие убирает блок вместе с пунктами
export function ChecklistButton({ on, onToggle }) {
  return (
    <button
      type="button"
      className={'btn btn-sm ck-btn' + (on ? ' on' : '')}
      aria-pressed={on}
      title={t('Чек-лист: пункты, которые отмечают сделанными. Нажать ещё раз — убрать')}
      onMouseDown={event => event.preventDefault()}
      onClick={onToggle}
    >
      <Checklist size="sm" /> {t('Чек-лист')}
    </button>
  );
}

// Состояние черновика для форм: включено ли, пункты, синхронный доступ к пунктам при отправке
export function useChecklistDraft() {
  const [on, setOn] = useState(false);
  const [items, setItems] = useState([]);
  const ref = useRef([]);
  const set = list => {
    ref.current = list;
    setItems(list);
  };
  return {
    on,
    items,
    // пункты на момент отправки: сюда уже попал пункт, который дописывали в строке
    current: () => (on ? ref.current : []),
    setItems: set,
    reset() {
      setOn(false);
      set([]);
    },
    // нажали кнопку: включить (строки «• …» из текста становятся пунктами) или убрать блок с пунктами
    toggle(text, setText) {
      if (on) return this.reset();
      const split = splitBullets(text);
      if (split.items.length) {
        setText(split.text);
        set(split.items);
      }
      setOn(true);
    },
  };
}
