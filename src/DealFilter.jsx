import { quiet } from './quiet.js';
import { fieldChoices } from './CustomValueInput.jsx';
import { t as tr } from './i18n.js';
import { Suspense, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { matchesQuery, SEARCH_MIN } from './pick-select.js';
import { Calendar, Check, ChevronDown, Edit, Add, Undo, Sliders, Tags, Close } from './icons.jsx';
// «Управление тегами» грузится по кнопке (запас бюджета главного файла); стили палитры цвета — в главном
// наборе: цветные плашки тегов рисует и главный файл
import { DealTagManager } from './screens.jsx';
import './color-picker.css';
import './deal-filter.css';
import DateField from './DateField.jsx';

import { emptyDealFilter, filterFieldNames } from './deal-filter-match.js';
import { useDismiss } from './use-dismiss.js';
import { readLocalJson, removeLocal, writeLocalJson } from './storage.js';
import MoneyInput from './MoneyInput.jsx';
import { useAllStages } from './all-stages.js';
import { dealPresets, dealTaskOptions } from './deal-filter-chips.js';
import { tagLook, useTagColors } from './tag-colors.js';
export { emptyDealFilter, filterFieldNames, matchDealFilter } from './deal-filter-match.js';

const presets = dealPresets;

const periods = [
  ['', tr('За всё время')],
  ['today', tr('Сегодня')],
  ['week', tr('Эта неделя')],
  ['month', tr('Этот месяц')],
  ['custom', tr('Свои даты')],
];
const pad = n => String(n).padStart(2, '0'),
  dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const periodRange = p => {
  const now = new Date(),
    today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (p === 'today') return [dayKey(today), dayKey(today)];
  if (p === 'week') {
    const s = new Date(today);
    s.setDate(s.getDate() - ((s.getDay() + 6) % 7));
    const e = new Date(s);
    e.setDate(e.getDate() + 6);
    return [dayKey(s), dayKey(e)];
  }
  if (p === 'month')
    return [
      dayKey(new Date(now.getFullYear(), now.getMonth(), 1)),
      dayKey(new Date(now.getFullYear(), now.getMonth() + 1, 0)),
    ];
  return ['', ''];
};

const useOutside = (open, setOpen) => {
  const ref = useRef(null);
  useDismiss(open, () => setOpen(false), ref, { escapeFirst: true });
  return ref;
};

// голубой крестик в выбранном поле: очищает только это поле, фильтр применяется сразу
function ClearX({ label, onClear, inline = false }) {
  return (
    <button
      type="button"
      className={'df-clear' + (inline ? ' df-clear-inline' : '')}
      aria-label={tr('Очистить поле')}
      title={tr('Очистить: {0}', { 0: label })}
      onClick={e => {
        e.stopPropagation();
        onClear();
      }}
    >
      <Close size="sm" />
    </button>
  );
}
// текстовое поле фильтра с крестиком
function FieldText({ label, value, onChange, className = 'df-field df-input field' }) {
  return (
    <span className={'df-text' + (String(value || '').trim() ? ' has-clear' : '')}>
      <input
        className={className}
        aria-label={label}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={label}
      />
      {String(value || '').trim() && <ClearX label={label} onClear={() => onChange('')} />}
    </span>
  );
}

// поле со списком галочек: пустой выбор = «Все значения»
function FieldMulti({ label, items, selected = [], onChange }) {
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState(''),
    // «Все значения» сняли галочкой: все пункты пустые, выбирают по одному. Только вид:
    // пустой выбор по-прежнему значит «все значения», фильтра нет
    [cleared, setCleared] = useState(false),
    ref = useOutside(open, setOpen);
  useEffect(() => {
    if (!open) {
      setQuery('');
      setCleared(false);
    }
  }, [open]);
  const picked = selected.map(String),
    names = items.filter(([id]) => picked.includes(String(id))).map(([, name]) => name);
  const view = items.length > SEARCH_MIN ? items.filter(([, name]) => matchesQuery(name, query)) : items;
  // при «Все значения» галочки стоят на каждом пункте: снятая галочка оставляет все, кроме этого пункта
  const allShown = !picked.length && !cleared;
  const isChecked = id => allShown || picked.includes(String(id));
  const toggle = id => {
    const key = String(id),
      base = allShown ? items.map(([v]) => String(v)) : picked,
      next = base.includes(key) ? base.filter(v => v !== key) : [...base, key];
    setCleared(!next.length);
    onChange(next.length === items.length ? [] : next);
  };
  const toggleAll = () => {
    if (allShown) setCleared(true);
    else {
      setCleared(false);
      onChange([]);
    }
  };
  const value = !picked.length
    ? tr('Все значения')
    : names.length === 1
      ? names[0]
      : tr('{0} из {1}', { 0: names.length, 1: items.length });
  return (
    <div className={'df-field df-pick' + (picked.length ? ' on' : '')} ref={ref}>
      <button type="button" className="df-pick-btn field" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span>
          <b>{label}:</b> {value}
        </span>
        <ChevronDown size="sm" />
      </button>
      {picked.length > 0 && <ClearX label={label} onClear={() => onChange([])} />}
      {open && (
        <div className="df-menu" role="listbox" aria-multiselectable="true" aria-label={label}>
          {items.length > SEARCH_MIN && (
            <input
              className="df-menu-search"
              type="search"
              autoFocus
              placeholder={tr('Найти')}
              aria-label={tr('Найти: {0}', { 0: label })}
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          )}
          <button
            type="button"
            className={'df-menu-row' + (allShown ? ' selected' : '')}
            aria-pressed={allShown}
            onClick={toggleAll}
          >
            <i className="df-check">{allShown && <Check size="xs" />}</i>
            {tr('Все значения')}
          </button>
          {view.map(([id, name, color]) => (
            <button
              type="button"
              role="option"
              aria-selected={isChecked(id)}
              key={id}
              className={'df-menu-row' + (isChecked(id) ? ' selected' : '')}
              onClick={() => toggle(id)}
            >
              <i className="df-check">{isChecked(id) && <Check size="xs" />}</i>
              {color && <em className="df-swatch" style={{ background: color }} />}
              <span>{name}</span>
            </button>
          ))}
          {query && !view.length && <p className="df-menu-empty">{tr('Ничего не нашли')}</p>}
        </div>
      )}
    </div>
  );
}

// поле с выбором одного значения
function FieldSingle({ label, items, value, onChange }) {
  const [open, setOpen] = useState(false),
    ref = useOutside(open, setOpen);
  const current = items.find(([v]) => v === value) || items[0];
  return (
    <div className={'df-field df-pick' + (value ? ' on' : '')} ref={ref}>
      <button type="button" className="df-pick-btn field" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span>
          <b>{label}:</b> {current[1]}
        </span>
        <ChevronDown size="sm" />
      </button>
      {!!value && <ClearX label={label} onClear={() => onChange('')} />}
      {open && (
        <div className="df-menu" role="listbox" aria-label={label}>
          {items.map(([v, name]) => (
            <button
              type="button"
              role="option"
              aria-selected={v === value}
              key={v || 'all'}
              className={'df-menu-row' + (v === value ? ' selected' : '')}
              onClick={() => {
                onChange(v);
                setOpen(false);
              }}
            >
              <i className="df-check df-radio">{v === value && <Check size="xs" />}</i>
              {name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// период: по дате создания или изменения, быстрые варианты или свои даты
const shortDay = v => (v ? `${v.slice(8, 10)}.${v.slice(5, 7)}.${v.slice(2, 4)}` : '…');
function FieldPeriod({ draft, period, onPeriod, onSet, onClear }) {
  const [open, setOpen] = useState(false),
    ref = useOutside(open, setOpen);
  const label =
    period === 'custom'
      ? `${shortDay(draft.createdFrom)} — ${shortDay(draft.createdTo)}`
      : periods.find(([v]) => v === period)?.[1] || tr('За всё время');
  const on = !!(draft.createdFrom || draft.createdTo);
  return (
    <div className={'df-field df-pick' + (on ? ' on' : '')} ref={ref}>
      <button type="button" className="df-pick-btn field" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span className="df-period-label">
          <Calendar size="sm" />
          {on && <b>{draft.dateField === 'updated' ? tr('Изменена:') : tr('Создана:')}</b>} {label}
        </span>
        <ChevronDown size="sm" />
      </button>
      {on && <ClearX label={tr('Период')} onClear={onClear} />}
      {open && (
        <div className="df-menu df-period-menu">
          <div className="df-segment" role="radiogroup" aria-label={tr('По какой дате')}>
            {[
              ['created', tr('Дата создания')],
              ['updated', tr('Дата изменения')],
            ].map(([v, name]) => (
              <button
                type="button"
                role="radio"
                aria-checked={(draft.dateField || 'created') === v}
                key={v}
                className={(draft.dateField || 'created') === v ? 'selected' : ''}
                onClick={() => onSet('dateField', v)}
              >
                {name}
              </button>
            ))}
          </div>
          {periods.map(([v, name]) => (
            <button
              type="button"
              key={v || 'all'}
              className={'df-menu-row' + (period === v ? ' selected' : '')}
              onClick={() => {
                onPeriod(v);
                if (v !== 'custom') setOpen(false);
              }}
            >
              <i className="df-check df-radio">{period === v && <Check size="xs" />}</i>
              {name}
            </button>
          ))}
          {period === 'custom' && (
            <div className="df-dates">
              <DateField
                ariaLabel={tr('С даты')}
                value={draft.createdFrom}
                max={draft.createdTo || undefined}
                clearable
                onChange={value => onSet('createdFrom', value)}
              />
              <span>—</span>
              <DateField
                ariaLabel={tr('По дату')}
                value={draft.createdTo}
                min={draft.createdFrom || undefined}
                clearable
                onChange={value => onSet('createdTo', value)}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const taskOptions = dealTaskOptions;
const presetDots = { noTasks: 'df-dot-amber', overdue: 'df-dot-red' };

// какие свои поля показывать в фильтре — настройка у каждого в браузере (по умолчанию: Роль ЛПР, Солдат, ОКВЭД, контакт в солдате и поля-списки)
const FIELDS_KEY = 'today.dealFilter.fields';
const readShownFields = () => {
  const v = readLocalJson(FIELDS_KEY, null);
  return Array.isArray(v) ? v.map(String) : null;
};
const writeShownFields = ids => writeLocalJson(FIELDS_KEY, ids);

export default function DealFilter({
  filter,
  stages,
  users,
  pipelines = [],
  facetsPipeline,
  customFields = [],
  savedFilters = [],
  activeSavedFilterId,
  onApply,
  onReset,
  onClose,
  onSave,
  onDelete,
  onRename,
  // «Управление» тегами: переименование и удаление (/api/deal-tags/rename, /delete) — settings.pipelines
  canManageTags = false,
  api,
  onTagsChanged,
  onError,
  // черновик условий снаружи: фильтр применяется на лету, плашки в строке поиска видны сразу при выборе (src/main.jsx, applyDealDraft)
  draft: outerDraft,
  onDraftChange,
}) {
  const tagColors = useTagColors();
  const [innerDraft, setInnerDraft] = useState({ ...emptyDealFilter, ...filter });
  const draft = onDraftChange && outerDraft ? outerDraft : innerDraft;
  const setDraft = next => {
    const value = typeof next === 'function' ? next(draft) : next;
    setInnerDraft(value);
    onDraftChange?.(value);
  };
  const [tagQuery, setTagQuery] = useState(''),
    [period, setPeriod] = useState(filter.createdFrom || filter.createdTo ? 'custom' : '');
  const [saveName, setSaveName] = useState(''),
    [saving, setSaving] = useState(false),
    [saveOpen, setSaveOpen] = useState(false);
  const [renameId, setRenameId] = useState(null),
    [renameValue, setRenameValue] = useState('');
  const [fieldsSetup, setFieldsSetup] = useState(false),
    [shownIds, setShownIds] = useState(readShownFields),
    [tagManager, setTagManager] = useState(false);
  const dealFields = useMemo(() => customFields.filter(f => f.entity_type === 'deal'), [customFields]);
  // применённый фильтр сменился снаружи (плашка, сброс) — черновик окна берёт его. Если черновик ведёт главный экран
  // (draft + onDraftChange), он сам кладёт туда сброс и плашки; здесь фильтр, применённый из этого же черновика,
  // возвращался бы в окно с опозданием и перетирал правку, сделанную за это время (крестик у поля)
  const takeFilter = useEffectEvent(next => {
    if (onDraftChange && outerDraft) return;
    setDraft({ ...emptyDealFilter, ...next });
  });
  useEffect(() => {
    takeFilter(filter);
  }, [filter]);
  // период сняли плашкой в строке поиска — подпись поля возвращается к «За всё время»
  useEffect(() => {
    if (!draft.createdFrom && !draft.createdTo && period && period !== 'custom') setPeriod('');
  }, [draft.createdFrom, draft.createdTo, period]);
  const defaultFields = useMemo(
    () =>
      filterFieldNames
        .map(name => dealFields.find(f => String(f.name).trim().toLocaleLowerCase('ru-RU') === name))
        .filter(Boolean)
        .concat(
          dealFields.filter(
            f =>
              f.field_type === 'select' && !filterFieldNames.includes(String(f.name).trim().toLocaleLowerCase('ru-RU')),
          ),
        ),
    [dealFields],
  );
  // поля с условием в текущем фильтре показываем всегда, даже если их скрыли в настройке
  const filterFields = useMemo(() => {
    const used = Object.keys(draft.fields || {});
    const ids = shownIds || defaultFields.map(f => String(f.id));
    return dealFields.filter(f => ids.includes(String(f.id)) || used.includes(String(f.id)));
  }, [dealFields, defaultFields, shownIds, draft.fields]);
  const toggleShown = id => {
    const base = shownIds || defaultFields.map(f => String(f.id)),
      key = String(id),
      next = base.includes(key) ? base.filter(v => v !== key) : [...base, key];
    setShownIds(next);
    writeShownFields(next);
  };
  const userItems = useMemo(() => [...users.map(u => [String(u.id), u.name]), ['0', tr('Не указан')]], [users]);
  const submitRename = async item => {
    const name = renameValue.trim();
    if (!name || name === item.name) {
      setRenameId(null);
      return;
    }
    const ok = await onRename?.(item.id, name);
    if (ok !== false) setRenameId(null);
  };
  const fieldOptions = field => fieldChoices(field).map(String);
  // источники и теги — по всем сделкам воронки на сервере, а не по загруженным карточкам
  const [facets, setFacets] = useState({ sources: [], tags: [] }),
    [facetsTick, setFacetsTick] = useState(0);
  useEffect(() => {
    if (!facetsPipeline || !api) return;
    let live = true;
    api('/deals/facets?pipeline_id=' + facetsPipeline)
      .then(data => {
        if (live) setFacets(data);
      })
      .catch(quiet('источники и теги для фильтра'));
    return () => {
      live = false;
    };
  }, [api, facetsPipeline, facetsTick]);
  const { sources, tags } = facets;
  const set = (key, value) => setDraft(old => ({ ...old, [key]: value }));
  // «Все сделки»: этапы выбранных воронок, не выбрана ни одна — всех; при нескольких воронках к этапу — имя воронки
  // («выбираю воронку гепарды, а показываются шаги другой воронки»)
  const allStages = useAllStages(api, facetsPipeline === 'all', pipelines);
  const pickedPipes = draft.pipelineIds || [];
  const stageItems = (() => {
    if (facetsPipeline !== 'all') return stages.map(st => [String(st.id), st.name, st.color]);
    const list = (allStages || []).filter(st => !pickedPipes.length || pickedPipes.includes(st.pipeline_id));
    const one = new Set(list.map(st => st.pipeline_id)).size === 1;
    const pipeName = id => pipelines.find(p => p.id === id)?.name || '';
    return list.map(st => [String(st.id), one ? st.name : `${pipeName(st.pipeline_id)} · ${st.name}`, st.color]);
  })();
  const stageKey = stageItems.map(([id]) => id).join(',');
  // выбранные этапы чужих воронок снимаются, когда сменили воронки
  const dropForeignStages = useEffectEvent(key => {
    const allowed = new Set(key.split(',').filter(Boolean).map(Number));
    const picked = draft.stageIds || [];
    if (picked.some(id => !allowed.has(id)))
      set(
        'stageIds',
        picked.filter(id => allowed.has(id)),
      );
  });
  useEffect(() => {
    if (facetsPipeline === 'all' && allStages) dropForeignStages(stageKey);
  }, [facetsPipeline, allStages, stageKey]);
  const setField = (id, value) =>
    setDraft(old => {
      const fields = { ...(old.fields || {}) };
      if (Array.isArray(value) ? value.length : String(value || '').trim()) fields[id] = value;
      else delete fields[id];
      return { ...old, fields };
    });
  const toggleTag = tag =>
    setDraft(old => {
      const list = old.tags || [];
      return { ...old, tags: list.includes(tag) ? list.filter(x => x !== tag) : [...list, tag] };
    });
  const choosePeriod = value => {
    setPeriod(value);
    if (value !== 'custom') {
      const [from, to] = periodRange(value);
      setDraft(old => ({ ...old, createdFrom: from, createdTo: to }));
    }
  };
  const choosePreset = key => {
    const next = { ...emptyDealFilter, preset: draft.preset === key ? '' : key };
    setDraft(next);
    onApply(next);
  };
  const shownTags = tags.filter(([tag]) => !tagQuery || matchesQuery(tag, tagQuery));
  return (
    <>
      <button className="deal-filter-scrim" aria-label={tr('Закрыть фильтр')} onClick={onClose} />
      <section
        className="deal-filter df"
        aria-label={tr('Фильтр сделок')}
        onKeyDown={e => {
          if (
            e.key === 'Enter' &&
            e.target.tagName === 'INPUT' &&
            e.target.type !== 'search' &&
            !e.target.form &&
            !e.target.closest('.df-fields-list')
          ) {
            e.preventDefault();
            onApply(draft);
          }
        }}
      >
        <div className="df-columns">
          <nav className="df-presets" aria-label={tr('Быстрые фильтры')}>
            {presets.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={draft.preset === key ? 'selected' : ''}
                onClick={() => choosePreset(key)}
              >
                {presetDots[key] && <i className={'df-dot ' + presetDots[key]} />}
                <span>{label}</span>
              </button>
            ))}
            {savedFilters.map(item =>
              renameId === item.id ? (
                <form
                  className="df-saved df-saved-edit"
                  key={item.id}
                  onSubmit={e => {
                    e.preventDefault();
                    submitRename(item);
                  }}
                >
                  <input
                    className="field"
                    autoFocus
                    aria-label={tr('Новое название фильтра')}
                    value={renameValue}
                    maxLength={80}
                    onChange={e => setRenameValue(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setRenameId(null);
                      }
                    }}
                  />
                  <button
                    type="submit"
                    className="df-saved-icon btn btn-icon btn-sm"
                    aria-label={tr('Сохранить название')}
                    title={tr('Сохранить')}
                  >
                    <Check size="sm" />
                  </button>
                  <button
                    type="button"
                    className="df-saved-icon btn btn-icon btn-sm"
                    aria-label={tr('Отменить')}
                    title={tr('Отменить')}
                    onClick={() => setRenameId(null)}
                  >
                    <Close size="sm" />
                  </button>
                </form>
              ) : (
                <div className={'df-saved' + (activeSavedFilterId === item.id ? ' selected' : '')} key={item.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setDraft({ ...emptyDealFilter, ...item.filter });
                      onApply(item.filter, item.id);
                    }}
                    title={item.name}
                  >
                    <span>{item.name}</span>
                  </button>
                  {onRename && (
                    <button
                      type="button"
                      className="df-saved-icon btn btn-icon btn-sm"
                      aria-label={tr('Переименовать фильтр {0}', { 0: item.name })}
                      title={tr('Переименовать')}
                      onClick={() => {
                        setRenameId(item.id);
                        setRenameValue(item.name);
                      }}
                    >
                      <Edit size="sm" />
                    </button>
                  )}
                  <button
                    type="button"
                    className="df-saved-icon btn btn-icon btn-sm df-saved-delete"
                    aria-label={tr('Удалить фильтр {0}', { 0: item.name })}
                    title={tr('Удалить фильтр')}
                    onClick={() => onDelete(item.id)}
                  >
                    <Close size="sm" />
                  </button>
                </div>
              ),
            )}
            {saveOpen ? (
              <form
                className="df-save"
                onSubmit={async event => {
                  event.preventDefault();
                  if (!saveName.trim() || saving) return;
                  setSaving(true);
                  try {
                    const saved = await onSave(saveName.trim(), draft);
                    if (saved) {
                      setSaveName('');
                      setSaveOpen(false);
                    }
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                <input
                  className="field"
                  autoFocus
                  aria-label={tr('Название нового фильтра')}
                  placeholder={tr('Название фильтра')}
                  value={saveName}
                  maxLength={80}
                  onChange={event => setSaveName(event.target.value)}
                />
                <div>
                  <button type="submit" disabled={!saveName.trim() || saving}>
                    {tr('Сохранить')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSaveOpen(false);
                      setSaveName('');
                    }}
                  >
                    {tr('Отмена')}
                  </button>
                </div>
              </form>
            ) : (
              <button type="button" className="df-save-open" onClick={() => setSaveOpen(true)}>
                <Add size="sm" />
                <span>{tr('Сохранить фильтр')}</span>
              </button>
            )}
          </nav>
          <div className="df-props">
            <h3>{tr('СВОЙСТВА СДЕЛОК')}</h3>
            <FieldText label={tr('Название сделки')} value={draft.name} onChange={value => set('name', value)} />
            <FieldPeriod
              draft={draft}
              period={period}
              onPeriod={choosePeriod}
              onSet={set}
              onClear={() => {
                setPeriod('');
                setDraft(old => ({ ...old, createdFrom: '', createdTo: '', dateField: 'created' }));
              }}
            />
            {/* воронки — только в «Все сделки»; внутри одной воронки поле не нужно */}
            {facetsPipeline === 'all' && pipelines.length > 1 && (
              <FieldMulti
                label={tr('Воронки')}
                items={pipelines.map(p => [String(p.id), p.name])}
                selected={(draft.pipelineIds || []).map(String)}
                onChange={value => set('pipelineIds', value.map(Number))}
              />
            )}
            <FieldMulti
              label={tr('Этапы')}
              items={stageItems}
              selected={(draft.stageIds || []).map(String)}
              onChange={value => set('stageIds', value.map(Number))}
            />
            <FieldMulti
              label={tr('Менеджеры')}
              items={users.map(u => [String(u.id), u.name])}
              selected={draft.owners || []}
              onChange={value => set('owners', value)}
            />
            <FieldMulti
              label={tr('Кем создана')}
              items={userItems}
              selected={draft.createdBy || []}
              onChange={value => set('createdBy', value)}
            />
            <FieldMulti
              label={tr('Кем изменена')}
              items={userItems}
              selected={draft.updatedBy || []}
              onChange={value => set('updatedBy', value)}
            />
            {sources.length > 0 && (
              <FieldMulti
                label={tr('Источник сделки')}
                items={sources.map(v => [v, v])}
                selected={draft.sources || []}
                onChange={value => set('sources', value)}
              />
            )}
            <FieldSingle
              label={tr('Задачи')}
              items={taskOptions}
              value={draft.tasks || ''}
              onChange={value => set('tasks', value)}
            />
            <div className="df-amount">
              <MoneyInput
                className="df-field df-input field"
                aria-label={tr('Бюджет от')}
                value={draft.priceFrom}
                onChange={value => set('priceFrom', value)}
                placeholder={tr('Бюджет от')}
              />
              <span>—</span>
              <MoneyInput
                className="df-field df-input field"
                aria-label={tr('Бюджет до')}
                value={draft.priceTo}
                onChange={value => set('priceTo', value)}
                placeholder={tr('до')}
              />
              {(draft.priceFrom !== '' || draft.priceTo !== '') && (
                <ClearX
                  label={tr('Бюджет')}
                  inline
                  onClear={() => setDraft(old => ({ ...old, priceFrom: '', priceTo: '' }))}
                />
              )}
            </div>
            {filterFields.map(field =>
              field.field_type === 'select' && fieldOptions(field).length ? (
                <FieldMulti
                  key={field.id}
                  label={field.name}
                  items={fieldOptions(field).map(v => [v, v])}
                  selected={Array.isArray((draft.fields || {})[field.id]) ? draft.fields[field.id] : []}
                  onChange={value => setField(field.id, value)}
                />
              ) : (
                <FieldText
                  key={field.id}
                  className="df-field df-input field"
                  label={field.name}
                  value={typeof (draft.fields || {})[field.id] === 'string' ? draft.fields[field.id] : ''}
                  onChange={value => setField(field.id, value)}
                />
              ),
            )}
            {dealFields.length > 0 && (
              <div className="df-fields-setup">
                <button
                  type="button"
                  className="df-link btn btn-ghost"
                  aria-expanded={fieldsSetup}
                  onClick={() => setFieldsSetup(v => !v)}
                >
                  <Sliders size="sm" />
                  {fieldsSetup ? tr('Готово') : tr('Настроить поля фильтра')}
                </button>
                {fieldsSetup && (
                  <div className="df-fields-list">
                    <p>{tr('Какие поля сделки показывать в фильтре. Настройка сохраняется в этом браузере.')}</p>
                    {dealFields.map(field => {
                      const on = (shownIds || defaultFields.map(f => String(f.id))).includes(String(field.id));
                      return (
                        <button
                          type="button"
                          key={field.id}
                          className={'df-menu-row' + (on ? ' selected' : '')}
                          aria-pressed={on}
                          onClick={() => toggleShown(field.id)}
                        >
                          <i className="df-check">{on && <Check size="xs" />}</i>
                          <span>{field.name}</span>
                        </button>
                      );
                    })}
                    {shownIds && (
                      <button
                        type="button"
                        className="df-link btn btn-ghost"
                        onClick={() => {
                          setShownIds(null);
                          removeLocal(FIELDS_KEY);
                        }}
                      >
                        {tr('Вернуть как было')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="df-tags">
            <div className="df-tags-head">
              <h3>{tr('ТЕГИ')}</h3>
              {canManageTags && api && (
                <button type="button" className="df-link btn btn-ghost" onClick={() => setTagManager(true)}>
                  <Tags size="sm" />
                  {tr('Управление')}
                </button>
              )}
            </div>
            <input
              className="df-field df-input field"
              type="search"
              value={tagQuery}
              onChange={e => setTagQuery(e.target.value)}
              placeholder={tr('Найти тег')}
              aria-label={tr('Найти тег')}
            />
            {tags.length ? (
              <div className="df-tag-list">
                {shownTags.map(([tag, count]) => (
                  <button
                    type="button"
                    key={tag}
                    className={((draft.tags || []).includes(tag) ? 'selected' : '') + tagLook(tagColors, tag).className}
                    style={tagLook(tagColors, tag).style}
                    aria-pressed={(draft.tags || []).includes(tag)}
                    onClick={() => toggleTag(tag)}
                  >
                    <span>{tag}</span>
                    <small>{count}</small>
                  </button>
                ))}
                {tagQuery && !shownTags.length && <p>{tr('Ничего не нашли')}</p>}
              </div>
            ) : (
              <p>{tr('Тегов пока нет')}</p>
            )}
          </div>
        </div>
        <footer className="deal-filter-actions">
          <button
            type="button"
            onClick={() => {
              setInnerDraft(emptyDealFilter);
              setPeriod('');
              onReset();
            }}
          >
            <Undo size="sm" /> {tr('Сбросить')}
          </button>
          <button type="button" className="deal-filter-close" onClick={onClose}>
            <Close size="sm" /> {tr('Закрыть')}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => onApply(draft)}>
            {tr('Готово')}
          </button>
        </footer>
      </section>
      {tagManager && (
        <Suspense fallback={null}>
          <DealTagManager
            api={api}
            onError={onError}
            onClose={() => setTagManager(false)}
            onChanged={(from, to) => {
              setDraft(old => {
                const tags = (old.tags || []).map(t => (t === from ? to : t)).filter(Boolean);
                return { ...old, tags: [...new Set(tags)] };
              });
              setFacetsTick(t => t + 1);
              onTagsChanged?.();
            }}
          />
        </Suspense>
      )}
    </>
  );
}
