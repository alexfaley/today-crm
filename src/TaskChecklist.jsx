// Чек-лист в окне задачи: пункты грузятся запросом, правятся сразу, без «Сохранить».
// Сервер на каждую запись отвечает всем списком { items }; onCounts({ total, done }) — после каждого ответа.
// В блоке задачи (TaskInlineBlock) строкой нового пункта правит значок «Чек-лист»: open/onOpenChange; без пунктов
// и без открытой строки блок чек-листа там не рисуется
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { api } from './api.js';
import { Add, Checklist, Close } from './icons.jsx';
import { MAX_ITEM_LENGTH } from './checklist-text.js';
import './task-checklist.css';

const LONG_PRESS_MS = 500;
const dayMonth = iso => {
  const d = new Date(iso);
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
};

export default function TaskChecklist({ task, editable, onCounts, open, onOpenChange }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const [addingOwn, setAddingOwn] = useState(false);
  const controlled = typeof onOpenChange === 'function';
  const adding = controlled ? !!open : addingOwn;
  const setAdding = next => (controlled ? onOpenChange(next) : setAddingOwn(next));
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(null); // { id, text }
  const press = useRef(0);
  // открытая правка для обработчиков: сохранить или отменить можно один раз, повторный blur ничего не делает
  const live = useRef(null);
  const base = `/tasks/${task.id}/checklist`;
  const counts = useRef(onCounts);
  counts.current = onCounts;

  const apply = list => {
    setItems(list);
    counts.current?.({ total: list.length, done: list.filter(i => i.done_at).length });
  };
  const reload = () =>
    api(base)
      .then(data => apply(data.items))
      .catch(() => {});
  useEffect(() => {
    let alive = true;
    setItems(null);
    api(base)
      .then(data => alive && apply(data.items))
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id]);
  // окно закрыли во время долгого нажатия — таймер правки не срабатывает после ухода блока
  useEffect(() => () => clearTimeout(press.current), []);
  // блок свернули «×» с открытой правкой пункта: правка не сохраняется (поле, уходя из страницы, теряет фокус)
  useLayoutEffect(
    () => () => {
      live.current = null;
    },
    [],
  );

  // запись: ответ — весь список; ошибка (например 409 «Задача выполнена») — показать и перечитать пункты
  const write = async (path, options) => {
    setError('');
    try {
      apply((await api(path, options)).items);
      return true;
    } catch (e) {
      setError(e.message);
      await reload();
      return false;
    }
  };
  // квадрат отзывается сразу, имя отметившего придёт с ответом сервера
  const toggle = item => {
    const done_at = item.done_at ? null : new Date().toISOString();
    setItems(list => list.map(i => (i.id === item.id ? { ...i, done_at, done_by_name: null } : i)));
    return write(`${base}/${item.id}`, { method: 'PATCH', body: { done: !!done_at } });
  };
  const remove = item => write(`${base}/${item.id}`, { method: 'DELETE' });
  const add = async () => {
    const text = draft.trim();
    if (!text) return setAdding(false);
    setDraft('');
    await write(base, { method: 'POST', body: { text } });
  };
  const saveEdit = async () => {
    const current = live.current;
    live.current = null;
    setEditing(null);
    const text = current?.text.trim();
    const item = items.find(i => i.id === current?.id);
    if (text && item && text !== item.text) await write(`${base}/${item.id}`, { method: 'PATCH', body: { text } });
  };
  const setEdit = next => {
    live.current = next;
    setEditing(next);
  };
  const startEdit = item => editable && setEdit({ id: item.id, text: item.text });
  // Esc закрывает только поле, окно остаётся
  const onEsc = (event, close) => {
    if (event.key !== 'Escape') return false;
    event.stopPropagation();
    close();
    return true;
  };

  if (!items || (!items.length && !editable) || (controlled && !items.length && !adding)) return null;
  const done = items.filter(i => i.done_at).length;
  return (
    <div className="task-checklist">
      {items.length > 0 && (
        <>
          <div className="task-checklist-head">
            <Checklist size="md" /> {t('Чек-лист')}
            <span className="task-checklist-count">
              {done}/{items.length}
            </span>
          </div>
          <div className="task-checklist-bar">
            <i style={{ width: `${(done / items.length) * 100}%` }} />
          </div>
        </>
      )}
      {items.map(item => (
        <div key={item.id} className={'task-checklist-row' + (item.done_at ? ' done' : '')}>
          <input
            type="checkbox"
            className="check"
            checked={!!item.done_at}
            disabled={!editable}
            aria-label={item.text}
            onChange={() => toggle(item)}
          />
          {editing?.id === item.id ? (
            <input
              className="field task-checklist-edit"
              autoFocus
              value={editing.text}
              maxLength={MAX_ITEM_LENGTH}
              aria-label={t('Текст пункта')}
              onChange={event => setEdit({ id: item.id, text: event.target.value })}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  saveEdit();
                } else onEsc(event, () => setEdit(null));
              }}
              onBlur={saveEdit}
            />
          ) : (
            <span
              className="task-checklist-text"
              onDoubleClick={() => startEdit(item)}
              onPointerDown={event => {
                if (event.pointerType === 'touch') press.current = setTimeout(() => startEdit(item), LONG_PRESS_MS);
              }}
              onPointerUp={() => clearTimeout(press.current)}
              onPointerCancel={() => clearTimeout(press.current)}
              onPointerLeave={() => clearTimeout(press.current)}
            >
              {item.done_at ? <s>{item.text}</s> : item.text}
            </span>
          )}
          {item.done_at && (
            <span className="task-checklist-who">
              {item.done_by_name ? `${item.done_by_name}, ` : ''}
              {dayMonth(item.done_at)}
            </span>
          )}
          {editable && (
            <button
              type="button"
              className="task-checklist-x"
              aria-label={t('Убрать пункт')}
              onClick={() => remove(item)}
            >
              <Close size="sm" />
            </button>
          )}
        </div>
      ))}
      {editable &&
        (adding ? (
          <div className="task-checklist-row">
            <span className="task-checklist-plus">
              <Add size="sm" />
            </span>
            <input
              className="field task-checklist-new"
              autoFocus
              value={draft}
              maxLength={MAX_ITEM_LENGTH}
              placeholder={t('Новый пункт')}
              aria-label={t('Новый пункт')}
              onChange={event => setDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  add();
                } else onEsc(event, () => (setAdding(false), setDraft('')));
              }}
            />
            <button type="button" className="btn btn-primary btn-sm" disabled={!draft.trim()} onClick={add}>
              {t('Добавить')}
            </button>
          </div>
        ) : (
          <div className="task-checklist-row">
            <span className="task-checklist-plus">
              <Add size="sm" />
            </span>
            <button type="button" className="task-checklist-addlink" onClick={() => setAdding(true)}>
              {t('пункт')}
            </button>
          </div>
        ))}
      {error && (
        <p className="task-checklist-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
