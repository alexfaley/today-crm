import { t as tr, tn } from './i18n.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Check, Edit, Search, Delete, Close } from './icons.jsx';
import { matchesQuery } from './pick-select.js';
import ColorPicker from './ColorPicker.jsx';
import { saveTagColor, tagLook, useTagColors } from './tag-colors.js';

// today CRM: управление тегами сделок — переименовать (одноимённые теги сливаются) или удалить во всех сделках.
// Открывается ссылкой «Управление» в фильтре сделок, только у администраторов.
const plural = (n, one, few, many) => tn(n, one, few, many);
const deals = n => `${n} ${plural(n, 'сделке', 'сделках', 'сделках')}`;
const key = tag => tag.toLocaleLowerCase('ru-RU').trim();

export default function DealTagManager({ api, onClose, onChanged, onError }) {
  const [tags, setTags] = useState(null);
  const [query, setQuery] = useState('');
  const [edit, setEdit] = useState(null),
    [value, setValue] = useState('');
  const [remove, setRemove] = useState(null);
  const [busy, setBusy] = useState(false),
    [note, setNote] = useState('');
  const boxRef = useRef(null);
  // цвет тега: кружок в строке открывает палитру
  const tagColors = useTagColors(),
    [picking, setPicking] = useState(null);

  const reportError = useEffectEvent(error => onError?.(error));
  const closeManager = useEffectEvent(() => onClose());
  useEffect(() => {
    api('/deal-tags')
      .then(setTags)
      .catch(error => {
        reportError(error);
        setTags([]);
      });
  }, [api]);
  useEffect(() => {
    const keydown = e => {
      if (e.key === 'Escape' && !edit && !remove) {
        e.stopPropagation();
        closeManager();
      }
    };
    document.addEventListener('keydown', keydown, true);
    return () => document.removeEventListener('keydown', keydown, true);
  }, [edit, remove]);

  const target =
    edit && value.trim() && key(value) !== key(edit.name) ? tags?.find(t => key(t.name) === key(value)) : null;
  const run = async (path, body, done) => {
    setBusy(true);
    try {
      const result = await api(path, { method: 'POST', body });
      setTags(result.tags);
      setNote(done(result.changed));
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const saveEdit = async () => {
    const to = value.trim();
    if (!to || to === edit.name) {
      setEdit(null);
      return;
    }
    if (to.includes(',')) {
      onError?.(tr('В названии тега не должно быть запятых'));
      return;
    }
    const from = edit.name;
    if (
      await run('/deal-tags/rename', { from, to }, n =>
        target
          ? tr('«{0}» объединён с «{1}» в {2}', { 0: from, 1: target.name, 2: deals(n) })
          : tr('«{0}» переименован в «{1}» в {2}', { 0: from, 1: to, 2: deals(n) }),
      )
    ) {
      setEdit(null);
      onChanged?.(from, target ? target.name : to);
    }
  };
  const doRemove = async tag => {
    if (
      await run('/deal-tags/delete', { tag: tag.name }, n =>
        tr('«{0}» удалён из {1}', {
          0: tag.name,
          1: deals(n).replace('сделке', 'сделки').replace('сделках', 'сделок'),
        }),
      )
    ) {
      setRemove(null);
      onChanged?.(tag.name, '');
    }
  };
  const shown = (tags || []).filter(t => matchesQuery(t.name, query));

  return (
    <div
      className="dtm-backdrop"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section className="dtm" role="dialog" aria-modal="true" aria-labelledby="dtm-title" ref={boxRef}>
        <header>
          <h2 id="dtm-title">{tr('Теги сделок')}</h2>
          <button type="button" aria-label={tr('Закрыть')} onClick={onClose}>
            <Close size="md" />
          </button>
        </header>
        <p className="dtm-hint">
          {tr(
            'Переименование и удаление меняют тег во всех сделках. Если назвать тег так же, как уже существующий, они объединятся.',
          )}
        </p>
        <label className="dtm-search">
          <Search size="md" />
          <input
            type="search"
            autoFocus
            placeholder={tr('Найти тег')}
            aria-label={tr('Найти тег')}
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
        </label>
        {note && (
          <p className="dtm-note" role="status">
            {note}
          </p>
        )}
        <div className="dtm-list">
          {tags === null ? (
            <p className="dtm-empty">{tr('Загружаем…')}</p>
          ) : !shown.length ? (
            <p className="dtm-empty">{tags.length ? tr('Ничего не нашли') : tr('Тегов пока нет')}</p>
          ) : (
            shown.map(tag => {
              if (edit?.name === tag.name)
                return (
                  <form
                    className="dtm-row editing"
                    key={tag.name}
                    onSubmit={e => {
                      e.preventDefault();
                      saveEdit();
                    }}
                  >
                    <div className="dtm-edit">
                      <input
                        className="field"
                        autoFocus
                        aria-label={tr('Новое название тега {0}', { 0: tag.name })}
                        value={value}
                        maxLength={100}
                        onChange={e => setValue(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Escape') {
                            e.stopPropagation();
                            setEdit(null);
                          }
                        }}
                      />
                      {target && (
                        <small>
                          {tr('Такой тег уже есть: «')}
                          {target.name}
                          {tr('» в')} {deals(target.count)}
                          {tr('. Теги объединятся.')}
                        </small>
                      )}
                    </div>
                    <button type="submit" className="dtm-primary btn btn-primary" disabled={busy || !value.trim()}>
                      {target ? tr('Объединить') : tr('Сохранить')}
                    </button>
                    <button
                      type="button"
                      className="dtm-icon btn btn-icon btn-sm"
                      aria-label={tr('Отменить')}
                      onClick={() => setEdit(null)}
                    >
                      <Close size="md" />
                    </button>
                  </form>
                );
              if (remove?.name === tag.name)
                return (
                  <div className="dtm-row confirming" key={tag.name}>
                    <span className="dtm-confirm">
                      {tr('Удалить «')}
                      {tag.name}
                      {tr('» из')} {deals(tag.count).replace('сделке', 'сделки').replace('сделках', 'сделок')}?
                    </span>
                    <button
                      type="button"
                      className="dtm-danger btn btn-danger btn-sm"
                      disabled={busy}
                      onClick={() => doRemove(tag)}
                    >
                      {tr('Удалить')}
                    </button>
                    <button
                      type="button"
                      className="dtm-icon btn btn-icon btn-sm"
                      aria-label={tr('Отменить')}
                      onClick={() => setRemove(null)}
                    >
                      <Close size="md" />
                    </button>
                  </div>
                );
              return (
                <div className="dtm-row" key={tag.name}>
                  <span className="dtm-color-wrap">
                    <button
                      type="button"
                      className="dtm-color"
                      style={{ background: tagColors[tag.name.trim().toLocaleLowerCase('ru-RU')] || undefined }}
                      aria-label={tr('Цвет тега {0}', { 0: tag.name })}
                      title={tr('Цвет тега')}
                      onClick={() => setPicking(picking === tag.name ? null : tag.name)}
                    />
                  </span>
                  <span
                    className={'dtm-tag' + tagLook(tagColors, tag.name).className}
                    style={tagLook(tagColors, tag.name).style}
                  >
                    {tag.name}
                  </span>
                  <small className="dtm-count">{tag.count}</small>
                  <button
                    type="button"
                    className="dtm-icon btn btn-icon btn-sm"
                    aria-label={tr('Переименовать тег {0}', { 0: tag.name })}
                    title={tr('Переименовать')}
                    onClick={() => {
                      setRemove(null);
                      setEdit(tag);
                      setValue(tag.name);
                    }}
                  >
                    <Edit size="sm" />
                  </button>
                  <button
                    type="button"
                    className="dtm-icon btn btn-icon btn-sm dtm-icon-danger"
                    aria-label={tr('Удалить тег {0}', { 0: tag.name })}
                    title={tr('Удалить')}
                    onClick={() => {
                      setEdit(null);
                      setRemove(tag);
                    }}
                  >
                    <Delete size="sm" />
                  </button>
                  {picking === tag.name && (
                    <ColorPicker
                      api={api}
                      title={tr('Цвет тега «{0}»', { 0: tag.name })}
                      value={tagColors[tag.name.trim().toLocaleLowerCase('ru-RU')] || ''}
                      allowNone
                      inline
                      className="dtm-picker"
                      onClose={() => setPicking(null)}
                      onPick={color => {
                        setPicking(null);
                        saveTagColor(api, tag.name, color).catch(error => onError?.(error));
                      }}
                    />
                  )}
                </div>
              );
            })
          )}
        </div>
        <footer>
          <button type="button" className="dtm-done btn" onClick={onClose}>
            <Check size="sm" /> {tr('Готово')}
          </button>
        </footer>
      </section>
    </div>
  );
}
