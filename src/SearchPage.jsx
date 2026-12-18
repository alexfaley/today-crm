import { money } from './money.js';
import { t } from './i18n.js';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { Company, Calendar, Check, ChevronDown, Board, Menu, Undo, Search, Contact, Close } from './icons.jsx';
import { pathForDeal, pathForEntity } from './route.js';
import { MultiPick } from './TaskList.jsx';
import { pickState } from './pick-select.js';
import './search-page.css';
import DateField from './DateField.jsx';
import { useDismiss } from './use-dismiss.js';
import { seesTeam } from './access.js';

// today CRM: отдельная страница поиска — открывается кнопкой «Поиск» в боковом меню.
// Фильтры: что искать, воронка, статус сделки, менеджеры (администратору и «своему отделу»), период. Без запроса и фильтров — недавние записи.
// Запрос и фильтры живут в адресе страницы. Быстрое окно по ⌘K (GlobalSearch.jsx) остаётся.
export const SEARCH_PAGE_LIMIT = 50;
const RECENT_LIMIT = 20;
const emptyResults = { deals: [], contacts: [], companies: [] };
const groups = [
  ['deals', t('Сделки'), Board, 'deal'],
  ['contacts', t('Контакты'), Contact, 'contact'],
  ['companies', t('Компании'), Company, 'company'],
];
const dealStates = [
  ['active', t('Открытые')],
  ['won', t('Успешные')],
  ['lost', t('Закрытые')],
];
export const searchPeriods = [
  ['0', t('За всё время')],
  ['7', t('За 7 дней')],
  ['30', t('За 30 дней')],
  ['90', t('За 90 дней')],
  ['365', t('За год')],
  ['custom', t('Свои даты')],
];
const stateNames = { won: t('успешно'), lost: t('закрыто') };
// к этапу дописываем исход, только если его нет в названии этапа («Закрыто и не реализовано» не дублируем)
const stageLabel = item => {
  const name = item.stage_name || '',
    extra = stateNames[item.stage_kind];
  return extra && !/успеш|закры|реализ|отказ/i.test(name) ? `${name} (${extra})` : name;
};

export const searchDetails = (key, item) =>
  key === 'deals'
    ? [item.contact_name || item.company_name, item.pipeline_name, stageLabel(item), item.owner_name]
        .filter(Boolean)
        .join(' · ')
    : key === 'contacts'
      ? [item.company_name, item.position, item.phone || item.email].filter(Boolean).join(' · ')
      : [item.phone, item.email, item.website].filter(Boolean).join(' · ') || t('Компания');

// фильтры в адресе: q, type, p (воронки), st (статусы), o (менеджеры), d (дней или custom), from/to (свои даты),
// co — сделки одной компании (ссылка «8 сделок · 4 открыты» из подсказок поиска)
const list = value => (value ? value.split(',').filter(Boolean) : []);
const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
const shortDay = v => (v ? `${v.slice(8, 10)}.${v.slice(5, 7)}.${v.slice(2, 4)}` : '…');
export const readSearchUrl = search => {
  const u = new URLSearchParams(search);
  return {
    q: u.get('q') || '',
    type: ['deals', 'contacts', 'companies'].includes(u.get('type')) ? u.get('type') : 'all',
    pipelines: list(u.get('p')),
    states: list(u.get('st')),
    owners: list(u.get('o')),
    days: searchPeriods.some(([v]) => v === u.get('d')) ? u.get('d') : '0',
    from: isDay(u.get('from')) ? u.get('from') : '',
    to: isDay(u.get('to')) ? u.get('to') : '',
    company: /^\d+$/.test(u.get('co') || '') ? u.get('co') : '',
  };
};
export const writeSearchUrl = f => {
  const u = new URLSearchParams();
  if (f.q.trim()) u.set('q', f.q.trim());
  if (f.type !== 'all') u.set('type', f.type);
  if (f.pipelines.length) u.set('p', f.pipelines.join(','));
  if (f.states.length) u.set('st', f.states.join(','));
  if (f.owners.length) u.set('o', f.owners.join(','));
  if (f.days !== '0') u.set('d', f.days);
  if (f.days === 'custom' && f.from) u.set('from', f.from);
  if (f.days === 'custom' && f.to) u.set('to', f.to);
  if (f.company) u.set('co', f.company);
  const s = u.toString();
  return s ? '?' + s : '';
};
// выбор мультифильтра в список id для API: [] — фильтра нет; null — ничего не отмечено
const picked = (allIds, selected) => {
  const st = pickState(allIds, selected);
  return st.all ? [] : st.none ? null : st.picked;
};

// период: быстрые варианты или свои даты (с какого и по какое число, включительно)
function PeriodPick({ value, from, to, onChange }) {
  const [open, setOpen] = useState(false),
    ref = useRef(null);
  useDismiss(open, () => setOpen(false), ref);
  const custom = value === 'custom',
    on = custom ? !!(from || to) : value !== '0';
  const label = custom
    ? from || to
      ? `${shortDay(from)} — ${shortDay(to)}`
      : t('Свои даты')
    : value === '0'
      ? t('Период')
      : searchPeriods.find(([v]) => v === value)[1];
  return (
    <div className="task-quick-pick" ref={ref}>
      <button
        type="button"
        className={'task-quick-btn btn' + (on ? ' btn-primary' : '')}
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <Calendar size="sm" />
        {label}
        <ChevronDown size="sm" />
      </button>
      {open && (
        <div className="task-quick-menu search-period-menu" role="listbox" aria-label={t('Период')}>
          {searchPeriods.map(([v, name]) => (
            <button
              type="button"
              role="option"
              aria-selected={v === value}
              key={v}
              className={v === value ? 'selected' : ''}
              onClick={() => {
                onChange({ days: v });
                if (v !== 'custom') setOpen(false);
              }}
            >
              <span className="task-quick-check">{v === value && <Check size="xs" />}</span>
              {name}
            </button>
          ))}
          {custom && (
            <div className="search-period-dates">
              <label>
                {t('С')}
                <DateField
                  value={from}
                  max={to || undefined}
                  clearable
                  ariaLabel={t('Период с')}
                  onChange={value => onChange({ from: value })}
                />
              </label>
              <label>
                {t('По')}
                <DateField
                  value={to}
                  min={from || undefined}
                  clearable
                  ariaLabel={t('Период по')}
                  onChange={value => onChange({ to: value })}
                />
              </label>
              <button
                type="button"
                className="search-period-done btn btn-primary btn-sm"
                onClick={() => setOpen(false)}
              >
                {t('Готово')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function SearchPage({
  api,
  pipelines = [],
  users = [],
  auth,
  onOpenDeal,
  onOpenEntity,
  onError,
  onMenu,
}) {
  const [f, setF] = useState(() => readSearchUrl(window.location.search));
  const [results, setResults] = useState(emptyResults);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef(null);
  const set = (key, value) => setF(prev => ({ ...prev, [key]: value }));
  // фильтр «Менеджеры»: своего права на сервере нет, показываем по видимости — администратору и «своему отделу»
  const showOwnerFilter = seesTeam(auth);
  const pipelineIds = useMemo(() => pipelines.map(p => String(p.id)), [pipelines]);
  const userIds = useMemo(() => users.map(u => String(u.id)), [users]);
  const stateIds = dealStates.map(([v]) => v);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const q = f.q.trim();
  const pIds = picked(pipelineIds, f.pipelines),
    sIds = picked(stateIds, f.states),
    oIds = showOwnerFilter ? picked(userIds, f.owners) : [];
  const nothingPicked = pIds === null || sIds === null || oIds === null;
  const customPeriod = f.days === 'custom',
    periodOn = customPeriod ? !!(f.from || f.to) : f.days !== '0';
  const filtered = nothingPicked || !!(pIds.length || sIds.length || oIds.length || periodOn || f.company);
  const browse = q.length < 2;
  const limit = browse && !filtered ? RECENT_LIMIT : SEARCH_PAGE_LIMIT;
  // строка запроса к /search; пустая — когда в каком-то фильтре снято всё и искать нечего
  let searchQuery = '';
  if (!nothingPicked) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (q.length >= 2) params.set('q', q);
    else params.set('browse', '1');
    if (pIds.length) params.set('pipelines', pIds.join(','));
    if (sIds.length) params.set('states', sIds.join(','));
    if (oIds.length) params.set('owners', oIds.join(','));
    if (f.company) params.set('company', f.company);
    if (customPeriod) {
      if (f.from) params.set('from', f.from);
      if (f.to) params.set('to', f.to);
    } else if (f.days !== '0') params.set('days', f.days);
    searchQuery = params.toString();
  }
  const delay = q.length >= 2 ? 200 : 0;
  const reportError = useEffectEvent(error => onError(error));

  useEffect(() => {
    const url = window.location.pathname + writeSearchUrl(f);
    if (url !== window.location.pathname + window.location.search)
      window.history.replaceState(window.history.state, '', url);
  }, [f]);
  useEffect(() => {
    setResults(emptyResults);
    if (!searchQuery) {
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    const timer = setTimeout(() => {
      api('/search?' + searchQuery)
        .then(data => {
          if (live) setResults(data);
        })
        .catch(error => {
          if (live) reportError(error);
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }, delay);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, searchQuery, delay]);

  const open = (kind, id) => (kind === 'deal' ? onOpenDeal(id) : onOpenEntity(kind, id));
  const shown = groups.filter(([key]) => f.type === 'all' || f.type === key);
  const total = results.deals.length + results.contacts.length + results.companies.length;
  const first = shown.map(([key, , , kind]) => results[key][0] && { kind, id: results[key][0].id }).find(Boolean);
  const onKeyDown = event => {
    if (event.key === 'Enter' && first) {
      event.preventDefault();
      open(first.kind, first.id);
    } else if (event.key === 'Escape' && f.q) set('q', '');
  };
  const dealFilters = !nothingPicked && !!(pIds.length || sIds.length || f.company);
  // название компании для плашки фильтра
  const [companyName, setCompanyName] = useState('');
  useEffect(() => {
    if (!f.company) return undefined;
    let live = true;
    api('/companies/' + f.company)
      .then(item => live && setCompanyName(item.name || ''))
      .catch(() => live && setCompanyName(''));
    return () => {
      live = false;
    };
  }, [api, f.company]);
  const reset = () => setF(prev => ({ ...readSearchUrl(''), q: prev.q, type: prev.type }));
  const caption =
    browse && !filtered
      ? t('Последние изменённые сделки, новые контакты и компании. Введите запрос или выберите фильтры.')
      : browse
        ? t('Всё, что подходит под фильтры. Введите запрос, чтобы сузить.')
        : t('Enter открывает первый результат.');

  return (
    <div className="search-page">
      <header className="search-page-top">
        <button className="screen-menu" title={t('Открыть меню')} onClick={onMenu}>
          <Menu size="md" />
        </button>
        <h1>{t('ПОИСК')}</h1>
      </header>
      <div className="search-page-body">
        <label className="search-page-field">
          <Search size="lg" />
          <input
            ref={inputRef}
            aria-label={t('Поиск по CRM')}
            placeholder={t('Сделка, контакт, компания, телефон или почта')}
            value={f.q}
            onChange={event => set('q', event.target.value)}
            onKeyDown={onKeyDown}
          />
          {f.q && (
            <button
              type="button"
              aria-label={t('Очистить')}
              onClick={() => {
                set('q', '');
                inputRef.current?.focus();
              }}
            >
              <Close size="md" />
            </button>
          )}
        </label>
        <div className="search-page-filters">
          <div className="search-page-tabs btn-group" role="tablist" aria-label={t('Что искать')}>
            {[['all', t('Все'), total], ...groups.map(([key, title]) => [key, title, results[key].length])].map(
              ([key, title, count]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={f.type === key}
                  className={'btn' + (f.type === key ? ' btn-primary' : '')}
                  onClick={() => set('type', key)}
                >
                  {title}
                  {!loading && !nothingPicked && <span className="btn-count">{count}</span>}
                </button>
              ),
            )}
          </div>
          <div className="search-page-picks">
            <MultiPick
              label={t('Воронка')}
              items={pipelines.map(p => [String(p.id), p.name])}
              selected={f.pipelines}
              onChange={value => set('pipelines', value)}
            />
            <MultiPick
              label={t('Статус сделки')}
              items={dealStates}
              selected={f.states}
              onChange={value => set('states', value)}
            />
            {showOwnerFilter && (
              <MultiPick
                label={t('Менеджеры')}
                items={users.map(u => [String(u.id), u.name])}
                selected={f.owners}
                onChange={value => set('owners', value)}
              />
            )}
            <PeriodPick
              value={f.days}
              from={f.from}
              to={f.to}
              onChange={change => setF(prev => ({ ...prev, ...change }))}
            />
            {f.company && (
              <button
                type="button"
                className="btn search-page-company"
                aria-label={t('Убрать фильтр по компании {0}', { 0: companyName })}
                onClick={() => set('company', '')}
              >
                {t('Компания: {0}', { 0: companyName || '…' })}
                <Close size="sm" />
              </button>
            )}
            {filtered && (
              <button type="button" className="search-page-reset btn btn-ghost" onClick={reset}>
                <Undo size="sm" /> {t('Сбросить фильтры')}
              </button>
            )}
          </div>
        </div>
        <p className="search-page-hint">
          {caption}
          {dealFilters && t(' Контакты и компании — те, что связаны с подходящими сделками.')}
          {periodOn && t(' Период: у сделок — дата изменения, у контактов и компаний — дата создания.')}
        </p>
        {nothingPicked ? (
          <p className="search-page-empty">{t('В фильтре ничего не отмечено.')}</p>
        ) : loading ? (
          <p className="search-page-empty">{t('Ищем…')}</p>
        ) : shown.every(([key]) => !results[key].length) ? (
          <p className="search-page-empty">
            {t('Ничего не найдено')}
            {filtered ? t('. Попробуйте ослабить фильтры.') : ''}
          </p>
        ) : (
          <>
            {results.fuzzy && <p className="search-page-empty">{t('Точных совпадений нет, похожие:')}</p>}
            {shown.map(([key, title, Icon, kind]) => {
              const items = results[key];
              if (!items.length) return null;
              return (
                <section className="search-page-group" key={key}>
                  <h2>
                    {title} <span>{items.length}</span>
                  </h2>
                  <div className="search-page-list">
                    {items.map(item => {
                      const href = kind === 'deal' ? pathForDeal(item.id) : pathForEntity(kind, item.id);
                      return (
                        <a
                          key={key + item.id}
                          href={href}
                          className="search-page-row"
                          onClick={event => {
                            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                              return;
                            event.preventDefault();
                            open(kind, item.id);
                          }}
                        >
                          <Icon size="md" />
                          <span>
                            <strong>{item.name}</strong>
                            <small>{searchDetails(key, item)}</small>
                          </span>
                          {kind === 'deal' && <em>{money(item.price)}</em>}
                        </a>
                      );
                    })}
                  </div>
                  {items.length >= limit && (
                    <p className="search-page-more">
                      {t('Показаны первые')} {limit}
                      {t('. Уточните запрос или фильтры, чтобы найти остальные.')}
                    </p>
                  )}
                </section>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
