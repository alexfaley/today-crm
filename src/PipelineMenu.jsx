import { t } from './i18n.js';
import { useState } from 'react';
import { useSideColumns, HOVER } from './side-column.js';
import {
  buildMenu,
  movePipeline,
  moveGroup,
  sameOrder,
  toOrderItems,
  anchorIndex,
  favoriteList,
  moveId,
} from './pipeline-tree.js';
import {
  Archive,
  Unarchive,
  Check,
  ChevronRight,
  List,
  Edit,
  Add,
  Delete,
  Close,
  Layers,
  Important,
  Inbox,
  Copy,
} from './icons.jsx';
import { pathForView } from './route.js';
import { appPath } from './app-base.js';
import { withQuery } from './share-url.js';
import { plainClick } from './DealLink.jsx';
import './pipeline-menu.css';

// обычный щелчок — внутри приложения; с клавишей или средней кнопкой — браузеру (новая вкладка, окно)
const inApp = action => event => {
  if (!plainClick(event)) return;
  event.preventDefault();
  action(event);
};

// Меню «Сделки» слева: воронки, группы воронок, неразобранное, архив и все сделки. Администратор прямо здесь
// переименовывает воронку и отправляет её в архив (работа не ведётся, удалять жалко); удалить пустую воронку —
// только в настройках воронки. «Копировать» (onCopy) — только у администратора:
// окно копии открывает main.jsx, меню при этом закрывается.
// «Архив» — строкой над «Все сделки», по щелчку рядом открывается колонка с архивными воронками.
// Группа — серая плашка на своём месте в списке, наведение открывает
// колонку группы (одновременно открыта одна колонка); в заголовке значки «Новая группа» и «+» (новая воронка).
// Администратор с мышью перетаскивает воронки (в общем списке, на плашку — в группу, в колонке группы, из неё обратно)
// и плашки групп (только в общем списке); черта показывает место, порядок уходит одним PUT /api/pipeline-order.

// правка строки: имя на месте, подтверждение удаления; общая для воронки и группы
function useRowEdit({ path, name: initial, api, onChanged, onError, startRename }) {
  const [mode, setMode] = useState(startRename ? 'rename' : null),
    [name, setName] = useState(initial),
    [busy, setBusy] = useState(false);
  const reset = () => {
    setMode(null);
    setName(initial);
  };
  const call = async options => {
    setBusy(true);
    try {
      await api(path, options);
      await onChanged();
      setMode(null);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const rename = event => {
    event.preventDefault();
    // имя — из самого поля: Enter сразу после набора (Safari под нагрузкой) не должен застать прежнее состояние
    const next = (event.currentTarget.querySelector('input')?.value ?? name).trim();
    if (!next || next === initial) return reset();
    call({ method: 'PATCH', body: { name: next } });
  };
  const stop = event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      reset();
    }
  };
  return { mode, setMode, name, setName, busy, call, rename, stop, reset };
}

function RenameForm({ edit, label, selectOnFocus, className = '', icon = null }) {
  return (
    <form className={'pipeline-menu-row is-editing ' + className} onSubmit={edit.rename} onKeyDown={edit.stop}>
      {icon}
      <input
        className="field"
        autoFocus
        onFocus={event => selectOnFocus && event.target.select()}
        maxLength={120}
        aria-label={label}
        value={edit.name}
        onChange={event => edit.setName(event.target.value)}
      />
      <button
        type="submit"
        className="btn btn-icon btn-sm"
        aria-label={t('Сохранить')}
        disabled={edit.busy || !edit.name.trim()}
      >
        <Check size="sm" />
      </button>
      <button type="button" className="btn btn-icon btn-sm" aria-label={t('Отменить')} onClick={edit.reset}>
        <Close size="sm" />
      </button>
    </form>
  );
}

function DeleteConfirm({ edit, question }) {
  return (
    <div className="pipeline-menu-row is-confirming" onKeyDown={edit.stop}>
      <span>{question}</span>
      <button
        type="button"
        className="btn btn-danger btn-sm"
        autoFocus
        disabled={edit.busy}
        onClick={() => edit.call({ method: 'DELETE' })}
      >
        {t('Удалить')}
      </button>
      <button
        type="button"
        className="btn btn-icon btn-sm"
        aria-label={t('Отменить')}
        onClick={() => edit.setMode(null)}
      >
        <Close size="sm" />
      </button>
    </div>
  );
}

// favorite — воронка в избранном у сотрудника (зелёный флажок, как у важной задачи); onFavorite — отметить или снять
function PipelineRow({
  pipeline,
  current,
  canEditPipelines,
  api,
  onSelect,
  onChanged,
  onError,
  startRename = false,
  rowProps,
  favorite = false,
  onFavorite,
  onCopy,
}) {
  const edit = useRowEdit({
    path: '/pipelines/' + pipeline.id,
    name: pipeline.name,
    api,
    onChanged,
    onError,
    startRename,
  });
  const archived = Boolean(pipeline.archived_at);

  if (edit.mode === 'rename')
    return (
      <RenameForm
        edit={edit}
        label={t('Новое название воронки {0}', { 0: pipeline.name })}
        selectOnFocus={startRename}
      />
    );
  return (
    <div
      {...rowProps}
      className={
        'pipeline-menu-row' +
        (current ? ' selected' : '') +
        (favorite ? ' is-favorite' : '') +
        (rowProps?.className || '')
      }
    >
      {favorite && (
        <span className="pipeline-fav-mark" aria-hidden="true">
          <Important size="sm" fill="currentColor" />
        </span>
      )}
      {/* воронка — ссылка: правая кнопка даёт меню браузера, Cmd-щелчок и средняя кнопка — новую вкладку */}
      <a
        href={withQuery(pathForView('deals'), { pipeline: pipeline.id })}
        className="pipeline-menu-name"
        aria-current={current ? 'page' : undefined}
        draggable={false}
        onClick={inApp(() => onSelect(pipeline.id))}
      >
        <span>{pipeline.name}</span>
      </a>
      {(canEditPipelines || onFavorite || onCopy) && (
        <span className="pipeline-menu-actions">
          {onFavorite && !archived && (
            <button
              type="button"
              className={'btn btn-icon btn-sm pipeline-fav-toggle' + (favorite ? ' on' : '')}
              aria-pressed={favorite}
              aria-label={
                favorite
                  ? t('Убрать из избранного: {0}', { 0: pipeline.name })
                  : t('В избранное: {0}', { 0: pipeline.name })
              }
              title={favorite ? t('Убрать из избранного') : t('В избранное')}
              onClick={() => onFavorite(pipeline.id, !favorite)}
            >
              <Important size="sm" fill={favorite ? 'currentColor' : 'none'} />
            </button>
          )}
          {canEditPipelines && !archived && (
            <button
              type="button"
              className="btn btn-icon btn-sm"
              aria-label={t('Переименовать: {0}', { 0: pipeline.name })}
              title={t('Переименовать')}
              disabled={edit.busy}
              onClick={() => edit.setMode('rename')}
            >
              <Edit size="sm" />
            </button>
          )}
          {/* «Копировать» — только администратор, и у архивной воронки: копия будет рабочей */}
          {onCopy && (
            <button
              type="button"
              className="btn btn-icon btn-sm"
              aria-label={t('Копировать: {0}', { 0: pipeline.name })}
              title={t('Копировать')}
              disabled={edit.busy}
              onClick={() => onCopy(pipeline)}
            >
              <Copy size="sm" />
            </button>
          )}
          {canEditPipelines && (
            <button
              type="button"
              className="btn btn-icon btn-sm"
              aria-label={`${archived ? t('Вернуть из архива') : t('В архив')}: ${pipeline.name}`}
              title={archived ? t('Вернуть из архива') : t('В архив')}
              disabled={edit.busy}
              onClick={() => edit.call({ method: 'PATCH', body: { archived: !archived } })}
            >
              {archived ? <Unarchive size="sm" /> : <Archive size="sm" />}
            </button>
          )}
        </span>
      )}
    </div>
  );
}

// плашка группы: значок слоёв, имя, число рабочих воронок, стрелка; синяя, если текущая воронка в группе
function GroupRow({
  group,
  count,
  current,
  canEditPipelines,
  api,
  onChanged,
  onError,
  startRename = false,
  toggle,
  rowProps,
}) {
  const edit = useRowEdit({
    path: '/pipeline-groups/' + group.id,
    name: group.name,
    api,
    onChanged,
    onError,
    startRename,
  });
  if (edit.mode === 'rename')
    return (
      <RenameForm
        edit={edit}
        className="pipeline-group-row"
        icon={<Layers size="sm" />}
        label={t('Новое название группы {0}', { 0: group.name })}
        selectOnFocus={startRename}
      />
    );
  if (edit.mode === 'delete')
    return (
      <DeleteConfirm edit={edit} question={t('Удалить группу «{0}»? Воронки останутся в списке', { 0: group.name })} />
    );
  const open = toggle['aria-expanded'];
  return (
    <div
      {...rowProps}
      className={
        'pipeline-group-row' + (current ? ' current' : '') + (open ? ' open' : '') + (rowProps?.className || '')
      }
      onMouseEnter={toggle.onMouseEnter}
    >
      <button type="button" className="pipeline-group-toggle" aria-expanded={open} onClick={toggle.onClick}>
        <Layers size="sm" />
        <span className="pipeline-group-name">{group.name}</span>
        <span className="btn-count">{count}</span>
      </button>
      {canEditPipelines && (
        <span className="pipeline-menu-actions">
          <button
            type="button"
            className="btn btn-icon btn-sm"
            aria-label={t('Переименовать группу: {0}', { 0: group.name })}
            title={t('Переименовать')}
            disabled={edit.busy}
            onClick={() => edit.setMode('rename')}
          >
            <Edit size="sm" />
          </button>
          <button
            type="button"
            className="btn btn-icon btn-sm"
            aria-label={t('Удалить группу: {0}', { 0: group.name })}
            title={t('Удалить')}
            disabled={edit.busy}
            onClick={() => edit.setMode('delete')}
          >
            <Delete size="sm" />
          </button>
        </span>
      )}
      <span className="pipeline-group-chevron" aria-hidden="true" onClick={toggle.onClick}>
        <ChevronRight size="sm" />
      </span>
    </div>
  );
}

export default function PipelineMenu({
  pipelines,
  pipelineGroups = [],
  currentId,
  canEditPipelines,
  api,
  inboxCount,
  onSelect,
  onInbox,
  onAll,
  onChanged,
  onError,
  onNewDeal,
  favorites = [],
  onFavorites,
  onCopy,
}) {
  const built = buildMenu(pipelines, pipelineGroups, { canEditPipelines });
  // избранное сотрудника: раздел сверху, только если в нём есть рабочие воронки
  const starred = favoriteList(pipelines, favorites),
    favoriteIds = new Set(favorites);
  const [favDrag, setFavDrag] = useState(null),
    [favOver, setFavOver] = useState(null);
  const saveFavorites = async (request, optimistic) => {
    if (optimistic) onFavorites?.(optimistic);
    try {
      onFavorites?.(await api(...request));
    } catch (error) {
      onError(error);
      try {
        onFavorites?.(await api('/pipeline-favorites'));
      } catch {
        // меню перечитает избранное при следующем обновлении
      }
    }
  };
  const toggleFavorite = (id, on) => saveFavorites(['/pipeline-favorites/' + id, { method: on ? 'PUT' : 'DELETE' }]);
  // свои избранные сотрудник переставляет мышью внутри раздела; место — по соседу, как в общем списке
  const favRow = p =>
    HOVER
      ? {
          draggable: true,
          onDragStart: event => {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', 'favorite:' + p.id);
            setFavDrag(p.id);
          },
          onDragEnd: () => {
            setFavDrag(null);
            setFavOver(null);
          },
          onDragOver: event => {
            if (favDrag == null) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            const box = event.currentTarget.getBoundingClientRect(),
              pos = event.clientY < box.top + box.height / 2 ? 'before' : 'after';
            if (favOver?.id !== p.id || favOver.pos !== pos) setFavOver({ id: p.id, pos });
          },
          onDrop: event => {
            if (favDrag == null) return;
            event.preventDefault();
            const pos = favOver?.id === p.id ? favOver.pos : 'before',
              ids = starred.map(x => x.id),
              next = moveId(ids, favDrag, ids.indexOf(p.id) + (pos === 'after' ? 1 : 0));
            setFavDrag(null);
            setFavOver(null);
            if (next.join() !== ids.join())
              saveFavorites(['/pipeline-favorites', { method: 'PUT', body: { ids: next } }], next);
          },
          className: (favDrag === p.id ? ' is-dragging' : '') + (favOver?.id === p.id ? ' drop-' + favOver.pos : ''),
        }
      : {};
  const [pending, setPending] = useState(null),
    [drag, setDrag] = useState(null),
    [over, setOver] = useState(null);
  const items = pending || built.items,
    archived = built.archived;
  const canDrag = canEditPipelines && HOVER;
  // новый порядок виден сразу; сервер отказал — меню перечитывает данные и возвращает прежний
  // move(list) → новый список; пока прежний ход не записан, новый не начинаем (иначе два PUT обгонят друг друга).
  // Сервер отказал (другой администратор добавил воронку — 409) — перечитываем воронки и повторяем ход один раз.
  const reorder = async move => {
    const next = move(items);
    if (pending || sameOrder(next, items)) return;
    setPending(next);
    const put = list => api('/pipeline-order', { method: 'PUT', body: { items: toOrderItems(list) } });
    try {
      // до трёх попыток: между повторами другой администратор мог снова добавить воронку
      for (let attempt = 0; ; attempt++) {
        try {
          if (attempt === 0) await put(next);
          else {
            const [freshPipelines, freshGroups] = await Promise.all([api('/pipelines'), api('/pipeline-groups')]);
            const fresh = buildMenu(freshPipelines, freshGroups, { canEditPipelines }).items,
              retry = move(fresh);
            if (!sameOrder(retry, fresh)) await put(retry);
          }
          break;
        } catch (error) {
          if (attempt >= 2) throw error;
        }
      }
    } catch (error) {
      onError(error);
    } finally {
      await onChanged();
      setPending(null);
    }
  };
  const source = (kind, id) =>
    canDrag
      ? {
          draggable: true,
          onDragStart: event => {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', kind + ':' + id);
            setDrag({ kind, id });
          },
          onDragEnd: () => {
            setDrag(null);
            setOver(null);
          },
        }
      : {};
  // цель броска: строка в общем списке (groupId null) или в колонке группы, плашка группы (plaque — её id)
  const target = (key, { groupId = null, plaque = null } = {}) => {
    if (!canDrag) return {};
    const accepts = () => drag && !(drag.kind === 'group' && groupId != null);
    // воронка над плашкой: верхняя и нижняя четверть — место в общем списке, середина — в группу
    const zone = event => {
      const box = event.currentTarget.getBoundingClientRect(),
        y = (event.clientY - box.top) / box.height;
      if (plaque != null && drag?.kind === 'pipeline' && y >= 0.25 && y <= 0.75) return 'into';
      return y < 0.5 ? 'before' : 'after';
    };
    return {
      onDragOver: event => {
        if (!accepts()) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const pos = zone(event);
        if (over?.key === key && over.pos === pos) return;
        setOver({ key, pos });
        // колонка группы открывается, только пока воронку держат над серединой плашки
        if (plaque != null) columns.openLater(pos === 'into' ? 'group:' + plaque : columns.open);
      },
      onDragLeave: event => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        setOver(value => (value?.key === key ? null : value));
        if (plaque != null) columns.openLater(columns.open);
      },
      onDrop: event => {
        if (!accepts()) return;
        event.preventDefault();
        const pos = over?.key === key ? over.pos : zone(event),
          moved = drag;
        setDrag(null);
        setOver(null);
        // место — по соседу: при повторе хода на свежем списке номер считается заново
        const at = list => {
          const found = anchorIndex(list, groupId, key);
          return found < 0 ? -1 : found + (pos === 'after' ? 1 : 0);
        };
        if (pos === 'into')
          reorder(list => {
            const group = list.find(item => item.type === 'group' && item.group.id === plaque);
            return group ? movePipeline(list, moved.id, { groupId: plaque, index: group.pipelines.length }) : list;
          });
        else if (moved.kind === 'group') reorder(list => (at(list) < 0 ? list : moveGroup(list, moved.id, at(list))));
        else reorder(list => (at(list) < 0 ? list : movePipeline(list, moved.id, { groupId, index: at(list) })));
      },
    };
  };
  const marks = (key, sourceKey) =>
    (drag && drag.kind + ':' + drag.id === sourceKey ? ' is-dragging' : '') +
    (over?.key === key ? ' drop-' + over.pos : '');
  const dragRow = (p, place) => ({
    ...source('pipeline', p.id),
    ...target('p:' + p.id, place),
    className: marks('p:' + p.id, 'pipeline:' + p.id),
  });
  const columns = useSideColumns();
  const [created, setCreated] = useState(null),
    [creating, setCreating] = useState(false);
  const create = async kind => {
    if (creating) return;
    setCreating(true);
    try {
      const fresh =
        kind === 'group'
          ? await api('/pipeline-groups', { method: 'POST', body: { name: t('Новая группа') } })
          : await api('/pipelines', { method: 'POST', body: { name: t('Новая воронка') } });
      setCreated(kind + ':' + fresh.id);
      await onChanged();
    } catch (error) {
      onError(error);
    } finally {
      setCreating(false);
    }
  };
  const row = (p, extra = {}) => (
    <PipelineRow
      key={p.id}
      pipeline={p}
      current={p.id === currentId}
      canEditPipelines={canEditPipelines}
      api={api}
      onSelect={onSelect}
      onChanged={onChanged}
      onError={onError}
      startRename={created === 'pipeline:' + p.id}
      rowProps={extra}
      favorite={favoriteIds.has(p.id)}
      onFavorite={onFavorites ? toggleFavorite : undefined}
      onCopy={onCopy}
    />
  );
  const openGroup = items.find(item => item.type === 'group' && 'group:' + item.group.id === columns.open);
  return (
    <div className="lists-flyout deals-flyout pipeline-menu">
      <div className="pipeline-menu-head">
        <h2>{t('СДЕЛКИ')}</h2>
        {/* «Новая группа» — свой значок слева от «+», без всплывающего меню */}
        {canEditPipelines && (
          <span className="pipeline-menu-add">
            <button
              type="button"
              className="btn btn-icon btn-sm has-tip tip-end tip-below"
              data-tip={t('Новая группа')}
              aria-label={t('Новая группа')}
              disabled={creating}
              onClick={() => create('group')}
            >
              <Layers size="md" />
            </button>
            <button
              type="button"
              className="btn btn-icon btn-sm has-tip tip-end tip-below"
              data-tip={t('Новая воронка')}
              aria-label={t('Новая воронка')}
              disabled={creating}
              onClick={() => create('pipeline')}
            >
              <Add size="md" />
            </button>
          </span>
        )}
      </div>
      <div className="pipeline-menu-scroll" {...columns.away}>
        {starred.length > 0 && (
          <div className="pipeline-menu-favorites">
            <div className="pipeline-menu-section">{t('ИЗБРАННОЕ')}</div>
            {starred.map(p => (
              <PipelineRow
                key={'favorite-' + p.id}
                pipeline={p}
                current={p.id === currentId}
                canEditPipelines={false}
                api={api}
                onSelect={onSelect}
                onChanged={onChanged}
                onError={onError}
                rowProps={{ ...columns.away, ...favRow(p) }}
                favorite
                onFavorite={toggleFavorite}
              />
            ))}
          </div>
        )}
        {starred.length > 0 && <div className="pipeline-menu-section">{t('ВСЕ ВОРОНКИ')}</div>}
        <div className="pipeline-menu-all">
          {items.map(item =>
            item.type === 'pipeline' ? (
              row(item.pipeline, { ...columns.away, ...dragRow(item.pipeline, {}) })
            ) : (
              <GroupRow
                key={'group-' + item.group.id}
                group={item.group}
                count={item.pipelines.length}
                current={item.pipelines.some(p => p.id === currentId)}
                canEditPipelines={canEditPipelines}
                api={api}
                onChanged={onChanged}
                onError={onError}
                startRename={created === 'group:' + item.group.id}
                toggle={columns.toggle('group:' + item.group.id)}
                rowProps={{
                  ...source('group', item.group.id),
                  ...target('g:' + item.group.id, { plaque: item.group.id }),
                  className: marks('g:' + item.group.id, 'group:' + item.group.id),
                }}
              />
            ),
          )}
        </div>
      </div>
      {/* «Входящие» — общий ящик заявок, не воронка: внизу, со своим значком, рядом с «Архивом».
          Без права раздела (section.inbox) onInbox не передаётся — пункта нет */}
      {onInbox && (
        <a
          href={pathForView('inbox')}
          className="pipeline-menu-inbox"
          onClick={inApp(() => onInbox())}
          {...columns.away}
        >
          <Inbox size="sm" /> {t('Входящие')} {inboxCount > 0 && <span className="btn-count">{inboxCount}</span>}
        </a>
      )}
      <button
        type="button"
        className={'pipeline-menu-archive-toggle' + (columns.open === 'archive' ? ' selected' : '')}
        {...columns.toggle('archive')}
      >
        <Archive size="sm" /> {t('Архив')} {archived.length > 0 && <span className="btn-count">{archived.length}</span>}
        <ChevronRight size="sm" />
      </button>
      <a href={appPath('/deals/all')} className="flyout-all" onClick={inApp(() => onAll())} {...columns.away}>
        {t('Все сделки')} <List size="sm" />
      </a>
      {onNewDeal && (
        <button type="button" className="flyout-all flyout-new" onClick={onNewDeal} {...columns.away}>
          <Add size="sm" /> {t('Новая сделка')}
        </button>
      )}
      {columns.open === 'archive' && (
        <div className="pipeline-archive-column" role="region" aria-label={t('Архив воронок')} {...columns.column}>
          <h2>{t('АРХИВ')}</h2>
          <div className="pipeline-menu-scroll pipeline-menu-archive">
            {archived.length ? (
              archived.map(p => row(p))
            ) : (
              <p className="pipeline-archive-empty">{t('Архив пуст. Воронку отправляют сюда значком в её строке.')}</p>
            )}
          </div>
        </div>
      )}
      {openGroup && (
        <div
          className="pipeline-archive-column pipeline-group-column"
          role="region"
          aria-label={t('Группа {0}', { 0: openGroup.group.name })}
          {...columns.column}
        >
          <h2>{openGroup.group.name}</h2>
          <div className="pipeline-menu-scroll">
            {openGroup.pipelines.length ? (
              openGroup.pipelines.map(p => row(p, dragRow(p, { groupId: openGroup.group.id })))
            ) : (
              <p
                className={'pipeline-archive-empty' + marks('empty', null)}
                {...target('empty', { groupId: openGroup.group.id })}
              >
                {t('Группа пуста. Перетащите сюда воронку из списка.')}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
