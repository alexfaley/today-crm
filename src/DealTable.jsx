import { customValuesOf } from './json.js';
import { currencySign } from './money.js';
import { money } from './money.js';
import { t, intlLocale } from './i18n.js';
import React, { useEffect, useEffectEvent, useMemo, useState } from 'react';
import AllCheckbox from './AllCheckbox.jsx';
import DealBulkActions from './DealBulkActions.jsx';
import './deal-list.css';
import { useDealList } from './deal-data.js';
import Select from './Select.jsx';
import ListMore from './ListMore.jsx';
import { useDismiss } from './use-dismiss.js';
import { Add, Close, Grip } from './icons.jsx';
import { taskCounters } from './DealCard.jsx';

const defaults = ['name', 'contact', 'company', 'stage', 'price'];
function fmtCount(value) {
  return new Intl.NumberFormat(intlLocale()).format(Number(value) || 0);
}
// время в базе — UTC «ГГГГ-ММ-ДД ЧЧ:ММ:СС»; показываем по часам пользователя
const stamp = value => (value ? new Date(String(value).includes('T') ? value : value.replace(' ', 'T') + 'Z') : null);
const date = value => (value ? stamp(value).toLocaleDateString(intlLocale()) : '—');
// дата изменения — с временем ЧЧ:ММ
const dateTime = value =>
  value
    ? `${date(value)} ${stamp(value).toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' })}`
    : '—';

// today CRM: список сделок — страницами с сервера, сортирует сервер (server/deal-query.js).
// query — воронка, фильтр и поиск; summary — число, сумма и воронки всего списка (для «выбрать все»)
export default function DealTable({
  query,
  revision = 0,
  summary,
  onOpen,
  api,
  users,
  auth,
  onError,
  onBulk,
  customFields,
  columnsOpen,
  onCloseColumns,
  showPipeline = false,
  onTasks,
}) {
  // щелчок мимо «Колонок списка» — как «Отмена»; кнопка «НАСТРОИТЬ» в шапке сама открывает и закрывает окно
  const columnsRef = React.useRef(null);
  useDismiss(columnsOpen, onCloseColumns, columnsRef, { keep: '[data-columns-toggle]' });
  const [columns, setColumns] = useState(defaults),
    [widths, setWidths] = useState({}),
    [draft, setDraft] = useState(defaults);
  // управление колонками прямо в заголовке: перетащить за ручку, потянуть край — ширина,
  // крестик — убрать, «+» в конце — добавить; всё сразу сохраняется у пользователя (/me/deal-columns)
  const [dragKey, setDragKey] = useState(null),
    [dropAt, setDropAt] = useState(null),
    [addOpen, setAddOpen] = useState(false);
  const addRef = React.useRef(null);
  useDismiss(addOpen, () => setAddOpen(false), addRef);
  const [selected, setSelected] = useState([]),
    [all, setAll] = useState(null);
  const [sort, setSort] = useState({ key: '', direction: 'asc' });
  const listQuery = sort.key ? `${query}&sort=${encodeURIComponent(sort.key)}&dir=${sort.direction}` : query;
  const data = useDealList(listQuery, { revision });
  const deals = data.items;
  // другой фильтр или поиск — «выбраны все» больше не про этот список
  useEffect(() => setAll(null), [query]);
  const selectAll = () => {
    setSelected([]);
    setAll({ query, count: data.total, amount: summary?.amount ?? 0, pipelines: summary?.pipelines ?? [] });
  };
  const [busy, setBusy] = useState(false);
  const definitions = useMemo(
    () => [
      { key: 'name', label: t('НАЗВАНИЕ СДЕЛКИ') },
      { key: 'contact', label: t('ОСНОВНОЙ КОНТАКТ') },
      { key: 'company', label: t('КОМПАНИЯ КОНТАКТА') },
      { key: 'stage', label: t('ЭТАП СДЕЛКИ') },
      { key: 'loss_reason', label: t('ПРИЧИНА ОТКАЗА') },
      { key: 'price', label: `${t('БЮДЖЕТ')}, ${currencySign()}` },
      { key: 'owner', label: t('ОТВЕТСТВЕННЫЙ') },
      { key: 'source', label: t('ИСТОЧНИК') },
      { key: 'tags', label: t('ТЕГИ') },
      { key: 'created', label: t('ДАТА СОЗДАНИЯ') },
      { key: 'updated', label: t('ДАТА ИЗМЕНЕНИЯ') },
      { key: 'pipeline', label: t('ВОРОНКА') },
      ...customFields
        .filter(field => field.entity_type === 'deal')
        .map(field => ({ key: `field:${field.id}`, label: field.name.toUpperCase() })),
    ],
    [customFields],
  );
  const reportError = useEffectEvent(error => onError(error));
  useEffect(() => {
    let active = true;
    api('/me/deal-columns')
      .then(result => {
        if (!active) return;
        setColumns(result.columns);
        setWidths(result.widths || {});
      })
      .catch(error => reportError(error));
    return () => {
      active = false;
    };
  }, [api, auth.id]);
  useEffect(() => {
    if (columnsOpen) setDraft(columns.filter(key => definitions.some(def => def.key === key)));
  }, [columnsOpen, columns, definitions]);
  const validColumns = columns.filter(key => definitions.find(def => def.key === key));
  const visibleColumns = validColumns.length > 0 ? validColumns : defaults;
  const orderedDefinitions = [
    ...draft.map(key => definitions.find(def => def.key === key)).filter(Boolean),
    ...definitions.filter(def => !draft.includes(def.key)),
  ];
  // своя ширина колонки — в px, иначе по умолчанию; последняя узкая колонка — «+» в заголовке
  const autoWidth = key =>
    key === 'name' ? 'minmax(190px,1.6fr)' : key === 'price' ? 'minmax(105px,.75fr)' : 'minmax(145px,1fr)';
  const gridColumns = `34px ${visibleColumns.map(key => (widths[key] ? `${widths[key]}px` : autoWidth(key))).join(' ')} 28px`;
  const tableMinWidth = visibleColumns.reduce(
    (sum, key) => sum + (widths[key] || (key === 'name' ? 190 : key === 'price' ? 105 : 145)) + 12,
    34 + 28 + 48,
  );
  const hiddenDefinitions = definitions.filter(def => !visibleColumns.includes(def.key));
  const saveLayout = async (nextColumns, nextWidths = widths) => {
    const before = [columns, widths];
    setColumns(nextColumns);
    setWidths(nextWidths);
    try {
      const result = await api('/me/deal-columns', {
        method: 'PUT',
        body: { columns: nextColumns, widths: nextWidths },
      });
      setColumns(result.columns);
      setWidths(result.widths || {});
    } catch (error) {
      [setColumns, setWidths].forEach((set, i) => set(before[i]));
      onError(error);
    }
  };
  const hideColumn = key => saveLayout(visibleColumns.filter(item => item !== key));
  const addColumn = key => {
    setAddOpen(false);
    saveLayout([...visibleColumns, key]);
  };
  // перенос колонки за ручку — указателем, как карточки на доске: dropAt — индекс, перед которым она встанет
  const startMove = (event, key) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const head = event.currentTarget.closest('.deal-list-head');
    const startX = event.clientX;
    let moved = false,
      target = null;
    const move = e => {
      if (!moved && Math.abs(e.clientX - startX) < 4) return;
      moved = true;
      setDragKey(key);
      const cells = [...head.querySelectorAll('.deal-list-th')];
      target = cells.length;
      for (let i = 0; i < cells.length; i++) {
        const box = cells[i].getBoundingClientRect();
        if (e.clientX < box.left + box.width / 2) {
          target = i;
          break;
        }
      }
      setDropAt(target);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('is-moving-column');
      setDragKey(null);
      setDropAt(null);
      if (!moved || target == null) return;
      const from = visibleColumns.indexOf(key);
      const next = visibleColumns.filter(item => item !== key);
      next.splice(target > from ? target - 1 : target, 0, key);
      if (next.join() !== visibleColumns.join()) saveLayout(next);
    };
    document.body.classList.add('is-moving-column');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  // ширина: тянем правый край заголовка; двойной щелчок — снова по умолчанию
  const startResize = (event, key) => {
    event.preventDefault();
    event.stopPropagation();
    const cell = event.currentTarget.parentElement;
    const cellBox = cell.getBoundingClientRect();
    cell.classList.add('is-resizing');
    const startX = event.clientX,
      startWidth = cellBox.width;
    let latest = startWidth;
    const move = e => {
      latest = Math.round(Math.min(900, Math.max(70, startWidth + e.clientX - startX)));
      setWidths(current => ({ ...current, [key]: latest }));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('is-resizing-column');
      cell.classList.remove('is-resizing');
      if (Math.abs(latest - startWidth) >= 2) saveLayout(visibleColumns, { ...widths, [key]: latest });
    };
    document.body.classList.add('is-resizing-column');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const resetWidth = key => {
    const next = { ...widths };
    delete next[key];
    saveLayout(visibleColumns, next);
  };
  const ids = deals.map(({ id }) => id);
  // отмеченные сделки, которых больше нет в списке, снимаются с отметки
  useEffect(() => {
    const present = new Set(deals.map(deal => deal.id));
    setSelected(current => (current.every(id => present.has(id)) ? current : current.filter(id => present.has(id))));
  }, [deals]);
  const chosen = deals.filter(({ id }) => selected.includes(id));
  const isChosen = id => !!all || selected.includes(id);
  const allChecked = !!all || (ids.length > 0 && ids.length >= data.total && selected.length === ids.length);
  // галочка «все»: загружено всё — отмечаем загруженные, иначе — все по фильтру на сервере
  const checkAll = on => {
    if (!on) {
      setAll(null);
      setSelected([]);
    } else if (ids.length >= data.total) setSelected(ids);
    else selectAll();
  };
  const toggle = id => {
    if (all) {
      setAll(null);
      setSelected(ids.filter(item => item !== id));
      return;
    }
    setSelected(current => (current.includes(id) ? current.filter(item => item !== id) : [...current, id]));
  };
  const cell = (deal, key) => {
    if (key === 'name')
      return (
        <span className="deal-list-name-cell">
          <button data-deal={deal.id} className="deal-list-name" onClick={() => onOpen(deal.id)}>
            {deal.name}
          </button>
          {/* счётчики задач по правому краю колонки названия, щелчок — панель сделки */}
          <span className="deal-list-counters">
            {taskCounters(deal).map(item => (
              <button
                type="button"
                key={item.kind}
                className={'deal-list-count ' + item.kind}
                data-quick-deal
                title={item.title}
                aria-label={t('Задачи сделки: {0}', { 0: item.title || item.label })}
                onClick={() => onTasks?.(deal.id, item.kind)}
              >
                {item.label}
              </button>
            ))}
          </span>
        </span>
      );
    if (key === 'stage')
      return (
        <span className="deal-list-stage">
          <i style={{ background: deal.stage_color || 'var(--accent-line)' }} />
          {deal.stage_name}
        </span>
      );
    if (key === 'price') return <span>{money(deal.price)}</span>;
    if (key === 'loss_reason') return <span>{deal.loss_reason || '—'}</span>;
    if (key === 'created') return <span>{date(deal.created_at)}</span>;
    if (key === 'updated') return <span>{dateTime(deal.updated_at)}</span>;
    if (key.startsWith('field:')) {
      return <span>{customValuesOf(deal)[key.slice(6)] || '—'}</span>;
    }
    const renamed = {
      contact: 'contact_name',
      company: 'company_name',
      owner: 'owner_name',
      pipeline: 'pipeline_name',
    };
    return <span>{deal[renamed[key] ?? key] || '—'}</span>;
  };
  const moveDraft = (key, offset) => {
    const index = draft.indexOf(key),
      target = index + offset;
    if (index < 0 || target < 0 || target >= draft.length) return;
    setDraft(current => {
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };
  const saveColumns = async () => {
    setBusy(true);
    try {
      const result = await api('/me/deal-columns', { method: 'PUT', body: { columns: draft } });
      setColumns(result.columns);
      setWidths(result.widths || {});
      onCloseColumns();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const toggleSort = key =>
    setSort(current =>
      current.key === key
        ? { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
        : { key, direction: key === 'price' || key === 'created' || key === 'updated' ? 'desc' : 'asc' },
    );
  return (
    <div className="deal-list-page">
      {columnsOpen && (
        <div className="deal-columns-popover" role="dialog" aria-label={t('Колонки списка')} ref={columnsRef}>
          <h2>{t('КОЛОНКИ СПИСКА')}</h2>
          <p>{t('Выберите поля и порядок отображения')}</p>
          <div className="deal-columns-options">
            <AllCheckbox
              className="deal-column-all"
              total={orderedDefinitions.length}
              count={orderedDefinitions.filter(def => draft.includes(def.key)).length}
              onAll={() =>
                setDraft(current => [
                  ...current,
                  ...orderedDefinitions.map(def => def.key).filter(key => !current.includes(key)),
                ])
              }
              onNone={() => setDraft(current => current.filter(key => key === 'name'))}
            />
            {orderedDefinitions.map(def => (
              <div className="deal-column-option" key={def.key}>
                <label>
                  <input
                    type="checkbox"
                    className="check"
                    checked={draft.includes(def.key)}
                    disabled={def.key === 'name'}
                    onChange={event =>
                      setDraft(current =>
                        event.target.checked ? [...current, def.key] : current.filter(key => key !== def.key),
                      )
                    }
                  />
                  <span>{def.label}</span>
                </label>
                {draft.includes(def.key) && (
                  <div>
                    <button
                      aria-label={t('Выше: ') + def.label}
                      disabled={draft.indexOf(def.key) === 0}
                      onClick={() => moveDraft(def.key, -1)}
                    >
                      ↑
                    </button>
                    <button
                      aria-label={t('Ниже: ') + def.label}
                      disabled={draft.indexOf(def.key) === draft.length - 1}
                      onClick={() => moveDraft(def.key, 1)}
                    >
                      ↓
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
          <footer>
            <button onClick={onCloseColumns}>{t('Отмена')}</button>
            <button className="btn btn-primary" disabled={busy} onClick={saveColumns}>
              {busy ? t('Сохраняем…') : t('Готово')}
            </button>
          </footer>
        </div>
      )}
      <DealBulkActions
        selected={chosen}
        all={all}
        totalCount={data.total}
        onSelectAll={selectAll}
        onClear={() => {
          setAll(null);
          setSelected([]);
        }}
        api={api}
        users={users}
        auth={auth}
        onError={onError}
        onBulk={async (action, chosenIds, payload) => {
          const ok = await onBulk(action, chosenIds, payload, all);
          if (ok && all) setAll(null);
          return ok;
        }}
      />
      <div className="deal-list-table deal-list-desktop" style={{ minWidth: Math.max(600, tableMinWidth) }}>
        <div className="deal-list-head" style={{ gridTemplateColumns: gridColumns }}>
          <label>
            <input
              className="check"
              type="checkbox"
              checked={allChecked}
              onChange={event => checkAll(event.target.checked)}
            />
          </label>
          {visibleColumns.map((key, index) => {
            const label = definitions.find(def => def.key === key)?.label;
            return (
              <div
                key={key}
                className={
                  'deal-list-th' +
                  (dragKey === key ? ' is-dragging' : '') +
                  (dropAt === index && dragKey ? ' drop-before' : '') +
                  (dropAt === index + 1 && dragKey && index === visibleColumns.length - 1 ? ' drop-after' : '')
                }
                data-column={key}
              >
                {/* тащим за ручку: край заголовка остаётся для ширины, щелчок по названию — для сортировки */}
                <span
                  className="deal-list-grip"
                  title={t('Перетащить колонку')}
                  onPointerDown={event => startMove(event, key)}
                >
                  <Grip size="xs" />
                </span>
                <button
                  className={'deal-list-sort' + (sort.key === key ? ' selected' : '')}
                  onClick={() => toggleSort(key)}
                  aria-label={
                    t('Сортировать: ') +
                    label +
                    (sort.key === key
                      ? t(', сейчас ') + (sort.direction === 'asc' ? t('по возрастанию') : t('по убыванию'))
                      : '')
                  }
                  aria-pressed={sort.key === key}
                >
                  {label}
                  <span aria-hidden="true">{sort.key === key ? (sort.direction === 'asc' ? '↑' : '↓') : '↕'}</span>
                </button>
                {key !== 'name' && (
                  <button
                    type="button"
                    className="deal-list-hide"
                    aria-label={t('Убрать колонку: ') + label}
                    title={t('Убрать колонку')}
                    onClick={() => hideColumn(key)}
                  >
                    <Close size="xs" />
                  </button>
                )}
                <span
                  className="deal-list-resize"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('Ширина колонки: ') + label}
                  title={t('Потяните — ширина колонки, двойной щелчок — по умолчанию')}
                  onPointerDown={event => startResize(event, key)}
                  onDoubleClick={() => resetWidth(key)}
                />
              </div>
            );
          })}
          <span className="deal-list-add" ref={addRef}>
            <button
              type="button"
              aria-label={t('Добавить колонку')}
              title={t('Добавить колонку')}
              aria-expanded={addOpen}
              disabled={!hiddenDefinitions.length}
              onClick={() => setAddOpen(open => !open)}
            >
              <Add size="sm" />
            </button>
            {addOpen && (
              <div className="deal-list-add-menu" role="menu" aria-label={t('Добавить колонку')}>
                {hiddenDefinitions.map(def => (
                  <button type="button" role="menuitem" key={def.key} onClick={() => addColumn(def.key)}>
                    {def.label}
                  </button>
                ))}
              </div>
            )}
          </span>
        </div>
        {deals.map(deal => (
          <div
            className="deal-list-row"
            style={{ gridTemplateColumns: gridColumns }}
            key={deal.id}
            data-deal-row={deal.id}
          >
            <label>
              <input
                type="checkbox"
                className="check"
                checked={isChosen(deal.id)}
                onChange={() => toggle(deal.id)}
                aria-label={t('Выбрать сделку ') + deal.name}
              />
            </label>
            {visibleColumns.map(key => (
              <React.Fragment key={key}>{cell(deal, key)}</React.Fragment>
            ))}
            <span aria-hidden="true" />
          </div>
        ))}
        {!deals.length && !data.loading && <div className="empty">{t('Сделок пока нет')}</div>}
      </div>
      <div className="deal-mobile-list">
        <div className="deal-mobile-toolbar">
          <label>
            <input
              className="check"
              type="checkbox"
              checked={allChecked}
              onChange={event => checkAll(event.target.checked)}
            />{' '}
            {t('Выбрать все')}
          </label>
          <Select
            className="field"
            aria-label={t('Сортировка сделок')}
            value={sort.key}
            onChange={event => {
              const key = event.target.value;
              setSort({ key, direction: key === 'price' || key === 'created' || key === 'updated' ? 'desc' : 'asc' });
            }}
          >
            <option value="">{t('Исходный порядок')}</option>
            {visibleColumns.map(key => (
              <option value={key} key={key}>
                {definitions.find(def => def.key === key)?.label}
              </option>
            ))}
          </Select>
          <button
            aria-label={t('Изменить порядок сортировки')}
            disabled={!sort.key}
            onClick={() =>
              setSort(current => ({ ...current, direction: current.direction === 'asc' ? 'desc' : 'asc' }))
            }
          >
            {sort.direction === 'asc' ? '↑' : '↓'}
          </button>
        </div>
        {deals.map(deal => (
          <article className="deal-mobile-card" key={deal.id}>
            <div className="deal-mobile-card-head">
              <input
                type="checkbox"
                className="check"
                checked={isChosen(deal.id)}
                onChange={() => toggle(deal.id)}
                aria-label={t('Выбрать сделку ') + deal.name}
              />
              <button data-deal={deal.id} onClick={() => onOpen(deal.id)}>
                {deal.name}
              </button>
              <strong>{money(deal.price)}</strong>
            </div>
            <div className="deal-mobile-stage">
              <i style={{ background: deal.stage_color || 'var(--accent-line)' }} />
              {deal.stage_name}
              {showPipeline && <small>{deal.pipeline_name}</small>}
            </div>
            <div className="deal-mobile-fields">
              {visibleColumns
                .filter(key => !['name', 'stage', 'price'].includes(key) && !(showPipeline && key === 'pipeline'))
                .map(key => (
                  <div key={key}>
                    <span>{definitions.find(def => def.key === key)?.label}</span>
                    {cell(deal, key)}
                  </div>
                ))}
            </div>
          </article>
        ))}
        {!deals.length && !data.loading && <div className="empty">{t('Сделок пока нет')}</div>}
      </div>
      <ListMore
        className="deal-list-footer"
        shown={deals.length}
        total={data.total}
        loading={data.loading}
        onMore={data.more}
        done={t('{0} сделок', { 0: fmtCount(data.total) })}
      />
    </div>
  );
}

// конец списка: следующая страница подгружается, когда строка показалась на экране
