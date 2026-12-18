import { quiet } from './quiet.js';
import { t as tr } from './i18n.js';
import { api } from './api.js';
import { useEffect, useMemo, useState } from 'react';
import { Calendar, Undo, Close } from './icons.jsx';
import { emptyTaskFilter, myTaskFilter, taskPeriods } from './task-filter.js';
import { pickState, pickToggle, pickAll, matchesQuery, SEARCH_MIN } from './pick-select.js';
import { taskTypes } from './task-types.js';
import './task-filter.css';
import Select from './Select.jsx';
import DateField from './DateField.jsx';

const presets = [
  ['mine', tr('Только мои задачи'), 'open'],
  ['overdue', tr('Просроченные задачи'), 'open'],
  ['completed', tr('Выполненные задачи'), 'done'],
  ['all', tr('Все задачи'), 'all'],
  ['deleted', tr('Удалённые'), 'deleted'],
];
const periods = [
  ['', tr('За всё время')],
  ['today', tr('Сегодня')],
  ['week', tr('Эта неделя')],
  ['month', tr('Этот месяц')],
  ['custom', tr('Свои даты')],
];
const pad = n => String(n).padStart(2, '0');
const key = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const periodRange = period => {
  const now = new Date(),
    today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (period === 'today') return [key(today), key(today)];
  if (period === 'week') {
    const start = new Date(today);
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    const end = new Date(start);
    end.setDate(end.getDate() + 6);
    return [key(start), key(end)];
  }
  if (period === 'month')
    return [
      key(new Date(now.getFullYear(), now.getMonth(), 1)),
      key(new Date(now.getFullYear(), now.getMonth() + 1, 0)),
    ];
  return ['', ''];
};

// список флажков с заголовком: «3 из 7» и «Выбрать всё / Снять всё» справа.
// Как в быстром фильтре над списком: ничего не выбрано в фильтре — отмечено всё; «Снять всё» — не показывать ничего
function CheckList({ title, items, selected, onChange, empty }) {
  const ids = items.map(([value]) => String(value)),
    { all, isOn } = pickState(ids, selected),
    count = ids.filter(isOn).length;
  const [query, setQuery] = useState(''),
    searchable = items.length > SEARCH_MIN,
    view = searchable ? items.filter(([, label]) => matchesQuery(label, query)) : items;
  return (
    <section className="tf-list">
      <header>
        <span>{title}</span>
        {ids.length > 1 && (
          <>
            <small>
              {count} {tr('из')} {ids.length}
            </small>
            <button type="button" onClick={() => onChange(pickAll(ids, selected))}>
              {all ? tr('Снять всё') : tr('Выбрать всё')}
            </button>
          </>
        )}
      </header>
      {searchable && (
        <input
          className="tf-search"
          type="search"
          placeholder={tr('Найти по имени')}
          aria-label={tr('Найти: {0}', { 0: title })}
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
      )}
      {searchable && query && !view.length && <p className="tf-empty">{tr('Никого не нашли')}</p>}
      {items.length ? (
        <div className="tf-checks">
          {view.map(([value, label]) => (
            <label key={value}>
              <input
                type="checkbox"
                className="check"
                checked={isOn(String(value))}
                onChange={() => onChange(pickToggle(ids, selected, value))}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      ) : (
        <p className="tf-empty">{empty}</p>
      )}
    </section>
  );
}

export default function TaskFilter({ users, userId, filter, state, onApply, onReset, onClose }) {
  const init = base => Object.assign({}, emptyTaskFilter, base);
  const [draft, setDraft] = useState(init(filter)),
    [draftState, setDraftState] = useState(state),
    [period, setPeriod] = useState(
      filter.dueFrom || filter.dueTo ? 'custom' : filter.duePeriods?.length ? 'quick' : '',
    );
  useEffect(() => {
    setDraft(init(filter));
    setDraftState(state);
  }, [filter, state]);
  // типы, воронки, этапы и авторы — по всем задачам на сервере, а не по загруженным
  const [facets, setFacets] = useState({ types: [], authors: [], stages: [] });
  useEffect(() => {
    let alive = true;
    api('/tasks/facets')
      .then(data => alive && setFacets(data))
      .catch(quiet('типы и авторы задач для фильтра'));
    return () => {
      alive = false;
    };
  }, []);
  const types = useMemo(() => [...new Set([...taskTypes, ...facets.types])], [facets.types]);
  const pipelines = useMemo(() => {
    const map = new Map();
    for (const s of facets.stages) if (!map.has(s.pipeline_id)) map.set(s.pipeline_id, s.pipeline_name);
    return [...map];
  }, [facets.stages]);
  const stages = useMemo(
    () => facets.stages.filter(s => String(s.pipeline_id) === String(draft.pipeline)).map(s => [s.id, s.name]),
    [facets.stages, draft.pipeline],
  );
  const authors = useMemo(() => facets.authors.map(a => [a.id, a.name || `#${a.id}`]), [facets.authors]);
  const set = (field, value) => setDraft(current => ({ ...current, [field]: value }));
  // выбор здесь заменяет отметки из меню «Дата» над списком
  const choosePeriod = value => {
    setPeriod(value);
    if (value === 'quick') return;
    if (value !== 'custom') {
      const [from, to] = periodRange(value);
      setDraft(current => ({ ...current, dueFrom: from, dueTo: to, duePeriods: [] }));
    } else setDraft(current => ({ ...current, duePeriods: [] }));
  };
  const quickNames = taskPeriods
    .filter(([k]) => (draft.duePeriods || []).includes(k))
    .map(([, n]) => n)
    .join(', ');
  const choosePreset = (preset, nextState) => {
    const next = { ...myTaskFilter(userId), preset: ['mine', 'overdue'].includes(preset) ? preset : '' };
    setDraft(next);
    setDraftState(nextState);
    setPeriod('');
    onApply(next, nextState);
  };
  const presetSelected = key =>
    draft.preset === key ||
    (!draft.preset &&
      ((key === 'completed' && draftState === 'done') ||
        (key === 'all' && draftState === 'all') ||
        (key === 'deleted' && draftState === 'deleted')));
  return (
    <>
      <button className="task-filter-scrim" aria-label={tr('Закрыть фильтр задач')} onClick={onClose} />
      <section className="task-filter today-task-filter" aria-label={tr('Фильтр задач')}>
        <div className="task-filter-columns">
          <div className="task-filter-presets">
            {presets.map(([key, label, nextState]) => (
              <button
                key={key}
                className={presetSelected(key) ? 'selected' : ''}
                onClick={() => choosePreset(key, nextState)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="task-filter-properties">
            <div className="tf-row">
              <label className="tf-field">
                <span>{tr('Срок')}</span>
                <div className="task-filter-period">
                  <Calendar size="sm" />
                  <Select value={period} onChange={event => choosePeriod(event.target.value)}>
                    {periods.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                    {quickNames && (
                      <option value="quick">
                        {tr('Из меню «Дата»:')} {quickNames}
                      </option>
                    )}
                  </Select>
                </div>
                {period === 'custom' && (
                  <div className="task-filter-date-pair">
                    <DateField
                      value={draft.dueFrom}
                      max={draft.dueTo || undefined}
                      clearable
                      ariaLabel={tr('Срок с')}
                      onChange={value => set('dueFrom', value)}
                    />
                    <span>—</span>
                    <DateField
                      value={draft.dueTo}
                      min={draft.dueFrom || undefined}
                      clearable
                      ariaLabel={tr('Срок до')}
                      onChange={value => set('dueTo', value)}
                    />
                  </div>
                )}
              </label>
              {draftState !== 'deleted' && (
                <label className="tf-field">
                  <span>{tr('Статус')}</span>
                  <Select className="field" value={draftState} onChange={event => setDraftState(event.target.value)}>
                    <option value="open">{tr('Активные')}</option>
                    <option value="overdue">{tr('Просроченные')}</option>
                    <option value="today">{tr('На сегодня')}</option>
                    <option value="done">{tr('Выполненные')}</option>
                    <option value="all">{tr('Все')}</option>
                  </Select>
                </label>
              )}
            </div>
            <div className="tf-row">
              <label className="tf-field">
                <span>{tr('Воронка')}</span>
                <Select
                  className="field"
                  value={draft.pipeline}
                  onChange={event => setDraft(current => ({ ...current, pipeline: event.target.value, stage: '' }))}
                >
                  <option value="">{tr('Все воронки')}</option>
                  {pipelines.map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="tf-field">
                <span>{tr('Этап сделки')}</span>
                <Select
                  className="field"
                  value={draft.stage}
                  disabled={!draft.pipeline}
                  title={draft.pipeline ? '' : tr('Сначала выберите воронку')}
                  onChange={event => set('stage', event.target.value)}
                >
                  <option value="">{draft.pipeline ? tr('Все этапы') : tr('Сначала выберите воронку')}</option>
                  {stages.map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </Select>
              </label>
            </div>
            <CheckList
              title={tr('Типы задач')}
              items={types.map(t => [t, t])}
              selected={draft.types}
              onChange={value => set('types', value)}
            />
            <div className="tf-row">
              <CheckList
                title={tr('Ответственные')}
                items={users.map(u => [String(u.id), u.name])}
                selected={draft.owners.map(String)}
                onChange={value => set('owners', value)}
              />
              <CheckList
                title={tr('Авторы')}
                items={authors.map(([id, name]) => [String(id), name])}
                selected={draft.authors.map(String)}
                onChange={value => set('authors', value)}
                empty={tr('Автор записывается у задач, поставленных в today CRM')}
              />
            </div>
          </div>
        </div>
        <footer className="task-filter-actions">
          <button
            onClick={() => {
              setDraft(myTaskFilter(userId));
              setDraftState('open');
              setPeriod('');
              onReset();
            }}
          >
            <Undo size="sm" /> {tr('Сбросить')}
          </button>
          <button onClick={onClose}>
            <Close size="sm" /> {tr('Закрыть')}
          </button>
          <button className="btn btn-primary" onClick={() => onApply({ ...draft, owner: '', type: '' }, draftState)}>
            {tr('Применить')}
          </button>
        </footer>
      </section>
    </>
  );
}
