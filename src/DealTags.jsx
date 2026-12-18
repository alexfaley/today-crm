import { t } from './i18n.js';
import { useEffect, useRef, useState } from 'react';
import { Add, Close } from './icons.jsx';
import './deal-tags.css';
import { useDismiss } from './use-dismiss.js';
import ColorPicker from './ColorPicker.jsx';
import { saveTagColor, tagLook, useTagColors } from './tag-colors.js';

// Теги сделки прямо в карточке: плашки с крестиком и «+», который открывает поле с подсказками из уже
// существующих тегов. Enter — подсвеченная подсказка (или набранное, если подсказок нет), запятая — набранное как есть,
// Esc — закрыть. Каждое изменение сохраняется сразу.
// variant="dark" — в тёмной шапке сделки.
const parse = value =>
  String(value || '')
    .split(',')
    .map(tag => tag.trim())
    .filter(Boolean);
const key = tag => tag.toLocaleLowerCase('ru-RU').replace(/ё/g, 'е');

export function addTag(tags, tag) {
  const clean = tag.trim();
  return !clean || tags.some(item => key(item) === key(clean)) ? tags : [...tags, clean];
}

export default function DealTags({ value, onSave, api, onError, variant = '', editable = true }) {
  // свой список меняется сразу: несколько тегов подряд не затирают друг друга, пока сервер отвечает
  const [tags, setTags] = useState(() => parse(value));
  // пока свои сохранения не закончились, пришедшее с сервера список не трогает: поздний ответ стёр бы только что
  // добавленный тег (e2e/deal-stale.spec.js); следующий ответ после сохранений снова ставит как на сервере
  const saving = useRef(0);
  useEffect(() => {
    if (!saving.current) setTags(parse(value));
  }, [value]);
  const queue = useRef(Promise.resolve());
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState(''),
    [known, setKnown] = useState([]),
    [active, setActive] = useState(0);
  const box = useRef(null);
  // цвет тега: щелчок по тегу — палитра; у только что созданного тега палитра открывается сама
  const tagColors = useTagColors(),
    [picking, setPicking] = useState(null);
  useEffect(() => {
    if (!open) return;
    api('/deal-tags')
      .then(rows => setKnown(rows.map(row => row.name)))
      .catch(() => setKnown([]));
  }, [api, open]);
  useDismiss(open, () => close(), box, { escape: false });
  const suggestions = known
    .filter(tag => !tags.some(item => key(item) === key(tag)) && key(tag).includes(key(query.trim())))
    .slice(0, 8);
  const close = () => {
    setOpen(false);
    setQuery('');
    setActive(0);
  };
  const save = next => {
    if (next.join(',') === tags.join(',')) return;
    const before = tags;
    setTags(next);
    saving.current++;
    queue.current = queue.current
      .then(() => onSave(next.join(', ')))
      .then(
        ok => {
          if (ok === false) setTags(before);
        },
        () => setTags(before),
      )
      .finally(() => {
        saving.current--;
      });
  };
  const add = tag => {
    const clean = tag.trim();
    const fresh =
      clean && !known.some(item => key(item) === key(clean)) && !tags.some(item => key(item) === key(clean));
    save(addTag(tags, tag));
    setQuery('');
    setActive(0);
    if (fresh && !tagColors[clean.toLocaleLowerCase('ru-RU')]) setPicking(clean);
  };
  const onKey = event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive(i => Math.min(i + 1, suggestions.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(i => Math.max(i - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      add(suggestions[active] || query);
    } else if (event.key === ',') {
      event.preventDefault();
      add(query);
    }
  };
  return (
    <div className={'deal-tags' + (variant ? ' deal-tags-' + variant : '')} ref={box}>
      {tags.map(tag => (
        <span
          className={'deal-tag' + tagLook(tagColors, tag).className}
          style={tagLook(tagColors, tag).style}
          key={tag}
        >
          {editable ? (
            <button
              type="button"
              className="deal-tag-name"
              title={t('Цвет тега — нажмите, чтобы сменить')}
              onClick={() => setPicking(picking === tag ? null : tag)}
            >
              {tag}
            </button>
          ) : (
            tag
          )}
          {picking === tag && (
            <ColorPicker
              api={api}
              title={t('Цвет тега «{0}»', { 0: tag })}
              value={tagColors[tag.toLocaleLowerCase('ru-RU')] || ''}
              allowNone
              className="deal-tag-picker"
              onClose={() => setPicking(null)}
              onPick={color => {
                setPicking(null);
                saveTagColor(api, tag, color).catch(error => onError?.(error));
              }}
            />
          )}
          {editable && (
            <button
              type="button"
              className="deal-tag-remove"
              aria-label={t('Убрать тег {0}', { 0: tag })}
              onClick={() => save(tags.filter(item => item !== tag))}
            >
              <Close size="xs" />
            </button>
          )}
        </span>
      ))}
      {editable && !open && (
        <button
          type="button"
          className="btn btn-icon btn-sm deal-tags-add"
          aria-label={t('Добавить тег')}
          title={t('Добавить тег')}
          onClick={() => setOpen(true)}
        >
          <Add size="sm" />
        </button>
      )}
      {editable && open && (
        <span className="deal-tags-input">
          <input
            className="field"
            autoFocus
            value={query}
            maxLength={60}
            placeholder={t('Новый тег')}
            aria-label={t('Новый тег')}
            aria-autocomplete="list"
            onChange={event => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKey}
          />
          {suggestions.length > 0 && (
            <span className="deal-tags-suggest" role="listbox" aria-label={t('Существующие теги')}>
              {suggestions.map((tag, index) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  key={tag}
                  className={index === active ? 'active' : ''}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => add(tag)}
                >
                  {tag}
                </button>
              ))}
              <small>{t('Enter — выбрать, запятая — добавить как есть')}</small>
            </span>
          )}
        </span>
      )}
    </div>
  );
}
