// today CRM, телефон: «База» — контакты и компании списком (на телефоне открывался список
// компьютера — шапка не помещалась, фильтр и окно колонок наезжали друг на друга). Как сделки на телефоне: вверху
// выбор «Контакты / Компании / Все», крупный поиск, быстрые фильтры чипами; у строки трубка. Колонок, массовых
// действий и настроек на телефоне нет.
import { quiet } from './quiet.js';
import { useEffect, useEffectEvent, useState } from 'react';
import { t, tn } from './i18n.js';
import { api } from './api.js';
import { Add } from './icons.jsx';
import { CallButton, FindBar, MobileTop, initials } from './MobileParts.jsx';
import ListMore from './ListMore.jsx';

const PAGE = 50;
const KINDS = [
  ['contacts', 'Контакты'],
  ['companies', 'Компании'],
  ['all', 'Все'],
];
const KIND_OF = { contacts: 'contact', companies: 'company', all: 'all' };
// быстрые фильтры — те же, что в фильтре списков на компьютере
const QUICK = [
  ['', 'Все записи'],
  ['overdue', 'С просроченными задачами'],
  ['no_tasks', 'Без задач'],
  ['no_deals', 'Без сделок'],
  ['unassigned', 'Без ответственного'],
];
const query = (kind, quick, page) => {
  const params = new URLSearchParams({ kind: KIND_OF[kind], page: String(page), page_size: String(PAGE) });
  if (quick === 'unassigned') params.set('owner_id', 'unassigned');
  else if (quick) params.set('preset', quick);
  return `/entity-list?${params}`;
};

export default function MobileEntities({ view, revision, onMenu, onSearch, onView, onNew, onOpenEntity }) {
  const [quick, setQuick] = useState('');
  const [list, setList] = useState({ items: [], total: 0, page: 1, pages: 1, key: '' });
  const [loading, setLoading] = useState(false);
  const key = `${view}|${quick}|${revision}`;
  const load = async page => {
    setLoading(true);
    try {
      const data = await api(query(view, quick, page));
      setList(prev => ({
        items: page > 1 && prev.key === key ? [...prev.items, ...data.items] : data.items,
        total: data.total,
        page: data.page,
        pages: data.pages,
        key,
      }));
    } finally {
      setLoading(false);
    }
  };
  // новый список (раздел, поиск) — первая страница заново
  const loadFirst = useEffectEvent(() => load(1).catch(quiet('список базы на телефоне')));
  useEffect(() => {
    loadFirst();
  }, [key]);
  const ready = list.key === key;
  const noun =
    view === 'contacts'
      ? tn(list.total, 'контакт', 'контакта', 'контактов')
      : view === 'companies'
        ? tn(list.total, 'компания', 'компании', 'компаний')
        : tn(list.total, 'запись', 'записи', 'записей');
  return (
    <div className="m-screen m-entities">
      <MobileTop title={t('База')} onMenu={onMenu}>
        <button
          type="button"
          className="m-icon m-icon-line"
          aria-label={view === 'companies' ? t('Новая компания') : t('Новый контакт')}
          onClick={() => onNew(view === 'companies' ? 'company' : 'contact')}
        >
          <Add size="md" />
        </button>
      </MobileTop>
      <FindBar onOpen={onSearch} />
      <div className="m-chips" role="tablist">
        {KINDS.map(([k, label]) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={view === k}
            className={'m-chip' + (view === k ? ' on' : '')}
            onClick={() => onView(k)}
          >
            {t(label)}
          </button>
        ))}
      </div>
      <div className="m-chips m-chips-scroll" aria-label={t('Быстрые фильтры')}>
        {QUICK.map(([k, label]) => (
          <button
            key={k || 'all'}
            type="button"
            aria-pressed={quick === k}
            className={'m-chip' + (quick === k ? ' on' : '')}
            onClick={() => setQuick(k)}
          >
            {t(label)}
          </button>
        ))}
      </div>
      <p className="m-sum">{ready ? `${list.total} ${noun}` : '…'}</p>
      <div className="m-scroll">
        {ready && !list.items.length && <p className="m-empty">{t('Записей по этим условиям нет.')}</p>}
        {list.items.map(item => {
          const kind = item._kind || KIND_OF[view];
          const sub =
            kind === 'contact'
              ? [item.company_name, item.position].filter(Boolean).join(' · ')
              : [view === 'all' ? t('компания') : '', item.website].filter(Boolean).join(' · ');
          return (
            <div
              key={kind + item.id}
              role="button"
              tabIndex={0}
              className="m-row"
              onClick={() => onOpenEntity(kind, item.id)}
              onKeyDown={event => event.key === 'Enter' && onOpenEntity(kind, item.id)}
            >
              <span className="m-badge-box">{initials(item.name)}</span>
              <span className="m-row-body">
                <b>{item.name || `#${item.id}`}</b>
                {sub && <small>{sub}</small>}
                {(item.phone || item.email) && <small className="m-row-hit">{item.phone || item.email}</small>}
              </span>
              <CallButton phone={item.phone} label={item.name} />
            </div>
          );
        })}
        <ListMore
          shown={list.items.length}
          total={list.total}
          loading={loading}
          onMore={() => list.page < list.pages && !loading && load(list.page + 1)}
        />
      </div>
    </div>
  );
}
