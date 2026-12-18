import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import { PickMenu } from './PickMenu.jsx';
import { Calendar, Undo, Close } from './icons.jsx';
import './deal-filter.css';
import DateField from './DateField.jsx';
import ListMore from './ListMore.jsx';
import { usePagedList } from './paged-list.js';

export const emptyEntityFilter = {
  preset: '',
  owner_id: '',
  tag: '',
  created_from: '',
  created_to: '',
};

export default function EntityFilter({ kind, filter, users, onApply, onReset, onClose }) {
  const [draft, setDraft] = useState(filter),
    [tagSearch, setTagSearch] = useState('');
  useEffect(() => {
    setDraft(filter);
  }, [filter]);
  // теги ищет сервер по всем записям: в меню первые 100 по частоте, остальные — поиском или «Ещё»
  const [tagQuery, setTagQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setTagQuery(tagSearch.trim()), 250);
    return () => clearTimeout(timer);
  }, [tagSearch]);
  const tagList = usePagedList(`/entity-tags?kind=${kind}${tagQuery ? '&q=' + encodeURIComponent(tagQuery) : ''}`);
  const change = (key, value) => setDraft(current => Object.assign({}, current, { [key]: value }));
  return (
    <>
      <button className="deal-filter-scrim" aria-label={t('Закрыть фильтр')} onClick={onClose} />
      <section className="deal-filter entity-filter" aria-label={t('Фильтр списков')}>
        <div className="deal-filter-columns">
          <div className="deal-filter-presets">
            <h3>{t('БЫСТРЫЕ ФИЛЬТРЫ')}</h3>
            <button
              className={!Object.values(draft).some(Boolean) ? 'selected' : ''}
              onClick={() => onApply(emptyEntityFilter)}
            >
              {t('Полный список')}
            </button>
            <button
              className={draft.preset === 'no_tasks' ? 'selected' : ''}
              onClick={() => onApply({ ...emptyEntityFilter, preset: 'no_tasks' })}
            >
              {t('Без задач')}
            </button>
            <button
              className={draft.preset === 'overdue' ? 'selected' : ''}
              onClick={() => onApply({ ...emptyEntityFilter, preset: 'overdue' })}
            >
              {t('С просроченными задачами')}
            </button>
            <button
              className={draft.preset === 'no_deals' ? 'selected' : ''}
              onClick={() => onApply({ ...emptyEntityFilter, preset: 'no_deals' })}
            >
              {t('Без сделок')}
            </button>
            <button
              onClick={() => onApply({ ...emptyEntityFilter, owner_id: 'unassigned' })}
              className={draft.owner_id === 'unassigned' ? 'selected' : ''}
            >
              {t('Без ответственного')}
            </button>
          </div>
          <div className="deal-filter-properties">
            <h3>{t('СВОЙСТВА')}</h3>
            <label>
              {t('Дата создания')}
              <div className="filter-date-pair">
                <Calendar size="sm" />
                <DateField
                  value={draft.created_from}
                  max={draft.created_to || undefined}
                  clearable
                  ariaLabel={t('Дата создания с')}
                  onChange={value => change('created_from', value)}
                />
                <span>—</span>
                <DateField
                  value={draft.created_to}
                  min={draft.created_from || undefined}
                  clearable
                  ariaLabel={t('Дата создания по')}
                  onChange={value => change('created_to', value)}
                />
              </div>
            </label>
            <label>
              {t('Ответственный')}
              <PickMenu
                field
                label={t('Ответственный')}
                placement="auto"
                value={String(draft.owner_id ?? '')}
                options={[
                  { value: '', label: t('Все сотрудники') },
                  { value: 'unassigned', label: t('Не назначен') },
                  ...users.map(u => ({ value: String(u.id), label: u.name })),
                ]}
                onChange={v => change('owner_id', v)}
              />
            </label>
            <label>
              {t('Тег')}
              <input
                className="field"
                value={draft.tag}
                onChange={event => change('tag', event.target.value)}
                placeholder={t('Точное название тега')}
              />
            </label>
          </div>
          <div className="deal-filter-tags">
            <h3>{t('ТЕГИ')}</h3>
            <input
              className="field"
              value={tagSearch}
              onChange={event => setTagSearch(event.target.value)}
              placeholder={t('Найти тег')}
            />
            <div className="deal-filter-tag-list">
              {tagList.items.map(item => (
                <button key={item.tag} onClick={() => change('tag', item.tag)}>
                  <span>{item.tag}</span>
                  <small>{item.count}</small>
                </button>
              ))}
            </div>
            <ListMore
              shown={tagList.items.length}
              total={tagList.total}
              loading={tagList.loading}
              onMore={tagList.more}
            />
            {tagList.ready && !tagList.items.length && <p>{tagQuery ? t('Ничего не нашли') : t('Тегов пока нет')}</p>}
          </div>
        </div>
        <footer className="deal-filter-actions">
          <button
            onClick={() => {
              setDraft(emptyEntityFilter);
              onReset();
            }}
          >
            <Undo size="sm" /> {t('Сбросить')}
          </button>
          <button className="deal-filter-close" onClick={onClose}>
            <Close size="sm" /> {t('Закрыть')}
          </button>
          <button className="btn btn-primary" onClick={() => onApply(draft)}>
            {t('Применить')}
          </button>
        </footer>
      </section>
    </>
  );
}
