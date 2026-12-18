// today CRM: подменю раздела по наведению на пункт бокового меню: «Задачи» — вкладки экрана
// задач, «Отчёты» — вкладки отчётов. Вид — как у «Базы»: колонка у края меню, строки той же высоты, справа
// необязательный счётчик (tone: is-overdue — магента, is-today — зелёный, is-none — жёлтый, is-plain — просто число).
// action — действие «+ Новая …» внизу; hint — серая подпись справа;
// caption — подзаголовок группы над пунктом. empty — серый текст под пунктами, когда показывать нечего.
// href — адрес пункта: такой пункт — ссылка, правая кнопка даёт «Открыть в новой вкладке», Cmd/Ctrl-щелчок
// и средняя кнопка открывают раздел рядом; обычный щелчок — onPick, как у кнопки.
// more — строка с колонкой справа, как «Архив» у «Сделок» (у «Отчётов» — «Мои отчёты»): { label, items, empty,
// onPick, onRename, onDelete }; открывается наведением и щелчком (src/side-column.js).
import { t } from './i18n.js';
import { useState } from 'react';
import { Add, Check, ChevronRight, Close, Edit, Report } from './icons.jsx';
import { useSideColumn } from './side-column.js';
import { plainClick } from './DealLink.jsx';
import './section-menu.css';

export default function SectionMenu({ title, items, current, onPick, empty, more }) {
  const column = useSideColumn();
  return (
    <div className="lists-flyout section-menu">
      <h2>{title}</h2>
      {items.map(({ key, label, count, tone, action, hint, caption, href }) => {
        const Row = href ? 'a' : 'button';
        return [
          caption && (
            <p key={key + ':caption'} className="section-menu-caption">
              {caption}
            </p>
          ),
          <Row
            key={key}
            href={href}
            aria-current={href && current === key ? 'page' : undefined}
            className={(current === key ? 'selected' : '') + (action ? ' section-menu-action' : '')}
            onClick={event => {
              if (href) {
                if (!plainClick(event)) return;
                event.preventDefault();
              }
              onPick(key);
            }}
            {...(more ? column.away : {})}
          >
            <span className="section-menu-label">
              {action && <Add size="sm" />}
              <span className="section-menu-text">{label}</span>
            </span>
            {hint && <small>{hint}</small>}
            {count != null && <b className={'section-menu-count ' + (tone || 'is-plain')}>{count}</b>}
          </Row>,
        ];
      })}
      {empty && <p className="section-menu-empty">{empty}</p>}
      {more && (
        <>
          <button type="button" className={'section-menu-more' + (column.open ? ' selected' : '')} {...column.toggle}>
            <span className="section-menu-label">
              <Report size="sm" />
              {more.label}
            </span>
            {more.items.length > 0 && <b className="section-menu-count is-plain">{more.items.length}</b>}
            <ChevronRight size="sm" />
          </button>
          {column.open && (
            <div className="section-menu-column" role="region" aria-label={more.label} {...column.column}>
              <h2>{more.label.toUpperCase()}</h2>
              {more.items.length ? (
                more.items.map(item => <MoreRow key={item.key} item={item} more={more} />)
              ) : (
                <p className="section-menu-empty">{more.empty}</p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

// строка колонки: щелчок открывает; карандаш — переименовать на месте; крестик удаляет со второго нажатия
function MoreRow({ item, more }) {
  const [confirm, setConfirm] = useState(false),
    [editing, setEditing] = useState(false),
    [name, setName] = useState(item.label);
  const rename = async () => {
    const next = name.trim();
    if (next && next !== item.label && (await more.onRename(item.key, next)) === false) return;
    setEditing(false);
  };
  if (editing)
    return (
      <form
        className="section-menu-row is-editing"
        onSubmit={event => {
          event.preventDefault();
          rename();
        }}
      >
        <input
          className="section-menu-row-input"
          autoFocus
          aria-label={t('Название отчёта: {0}', { 0: item.label })}
          value={name}
          maxLength={120}
          onFocus={event => event.target.select()}
          onChange={event => setName(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setName(item.label);
              setEditing(false);
            }
          }}
        />
        <button type="submit" className="section-menu-row-icon" aria-label={t('Сохранить название')}>
          <Check size="sm" />
        </button>
      </form>
    );
  return (
    <div className={'section-menu-row' + (confirm ? ' is-confirming' : '')} onMouseLeave={() => setConfirm(false)}>
      <button type="button" className="section-menu-row-name" onClick={() => more.onPick(item.key)}>
        <span className="section-menu-label">
          <span className="section-menu-text">{item.label}</span>
        </span>
        {item.hint && <small>{item.hint}</small>}
      </button>
      {more.onRename && !confirm && (
        <button
          type="button"
          className="section-menu-row-icon"
          aria-label={t('Переименовать: {0}', { 0: item.label })}
          onClick={() => {
            setName(item.label);
            setEditing(true);
          }}
        >
          <Edit size="sm" />
        </button>
      )}
      {more.onDelete && (
        <button
          type="button"
          className={'section-menu-row-icon' + (confirm ? ' is-armed' : '')}
          aria-label={confirm ? t('Точно удалить: {0}', { 0: item.label }) : t('Удалить: {0}', { 0: item.label })}
          onClick={() => (confirm ? more.onDelete(item.key) : setConfirm(true))}
        >
          {confirm ? t('Удалить') : <Close size="sm" />}
        </button>
      )}
    </div>
  );
}
