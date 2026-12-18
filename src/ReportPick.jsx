// today CRM: выбор нескольких значений в фильтрах «Отчётов» (воронки, менеджеры, сотрудники журнала)
// и в поле «Воронки» окна сотрудника.
// Пустой выбор — все; ['∅'] — сняты все.
// sections (выбор воронок, «как в меню у пользователя») — разделы по порядку меню: избранное,
// воронки, группы с галочкой на всю группу, архив свёрнутым; при поиске — плоский список найденного.
import { t } from './i18n.js';
import React, { useEffect, useState } from 'react';
import { Archive, ChevronDown, ChevronRight, Important, Layers } from './icons.jsx';
import { pickState, pickToggle, pickAll, pickSet, pickPart, matchesQuery, SEARCH_MIN } from './pick-select.js';
import { reportPickSections } from './pipeline-tree.js';
import './report-pick.css';

// выбор воронок с разделами меню; «все» — как и раньше, все воронки вместе с архивными
export function PipelinePick({ pipelines, pipelineGroups = [], favorites = [], ...rest }) {
  const { sections, order } = reportPickSections(pipelines, pipelineGroups, favorites);
  return (
    <Pick
      {...rest}
      items={order.map(p => [String(p.id), p.name])}
      sections={sections.map(s => ({ ...s, ids: s.pipelines.map(p => String(p.id)) }))}
    />
  );
}

export default function Pick({ label, items, selected, onChange, allLabel, noneLabel = null, sections = null }) {
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState(''),
    [archiveOpen, setArchiveOpen] = useState(false);
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);
  const searchable = items.length > SEARCH_MIN,
    view = searchable ? items.filter(([, name]) => matchesQuery(name, query)) : items;
  // пустой выбор = все; ['∅'] = сняты все
  const ids = items.map(([id]) => String(id)),
    { all, none, isOn } = pickState(ids, selected),
    names = items.filter(([id]) => !all && isOn(String(id))).map(([, n]) => n);
  const toggle = id => onChange(pickToggle(ids, selected, id));
  const nameOf = new Map(items.map(([id, name]) => [String(id), name]));
  const option = (id, key = id) => {
    const on = isOn(String(id));
    return (
      <button
        type="button"
        key={key}
        role="option"
        aria-selected={on}
        className={on ? 'selected' : ''}
        onClick={() => toggle(id)}
      >
        <span className="rep-check">{on && '✓'}</span>
        {nameOf.get(String(id))}
      </button>
    );
  };
  // заголовок раздела с галочкой на весь раздел: ✓ — все, «–» — часть
  const sectionHead = (section, title, icon, extra = null) => {
    const { allOn, someOn } = pickPart(ids, selected, section.ids);
    return (
      <div className={'rep-menu-head' + (section.kind === 'favorites' ? ' rep-menu-fav' : '')}>
        <button
          type="button"
          className={'rep-menu-headpick' + (allOn ? ' selected' : '')}
          aria-pressed={allOn}
          aria-label={allOn ? t('Снять раздел: {0}', { 0: title }) : t('Отметить раздел: {0}', { 0: title })}
          onClick={() => onChange(pickSet(ids, selected, section.ids, !allOn))}
        >
          <span className="rep-check">{allOn ? '✓' : someOn ? '–' : ''}</span>
          {icon}
          <span className="rep-menu-headname">{title}</span>
        </button>
        {extra}
      </div>
    );
  };
  const renderSections = () =>
    sections.map((section, index) => {
      const sep = index > 0 && <div className="rep-menu-sep" />;
      if (section.kind === 'favorites')
        return (
          <React.Fragment key={section.key}>
            {sectionHead(section, t('Избранное'), <Important size="sm" fill="currentColor" />)}
            {section.ids.map(id => option(id, 'f' + id))}
          </React.Fragment>
        );
      if (section.kind === 'group')
        return (
          <React.Fragment key={section.key}>
            {sep}
            {sectionHead(section, section.group.name, <Layers size="sm" />)}
            <div className="rep-menu-indent">{section.ids.map(id => option(id))}</div>
          </React.Fragment>
        );
      if (section.kind === 'archive') {
        const { on } = pickPart(ids, selected, section.ids);
        // свёрнут, пока в нём ничего не отмечено отдельно от остальных
        const shown = archiveOpen || (!all && on > 0);
        return (
          <React.Fragment key={section.key}>
            {sep}
            {sectionHead(
              section,
              t('Архив'),
              <Archive size="sm" />,
              <button
                type="button"
                className="rep-menu-fold"
                aria-expanded={shown}
                aria-label={shown ? t('Свернуть архив') : t('Показать архив')}
                onClick={() => setArchiveOpen(v => !v)}
              >
                <span className="btn-count">{section.ids.length}</span>
                {shown ? <ChevronDown size="sm" /> : <ChevronRight size="sm" />}
              </button>,
            )}
            {shown && <div className="rep-menu-indent">{section.ids.map(id => option(id))}</div>}
          </React.Fragment>
        );
      }
      return (
        <React.Fragment key={section.key}>
          {index > 0 && sections[index - 1].kind === 'favorites' && (
            <>
              {sep}
              <div className="rep-menu-title">{t('Воронки')}</div>
            </>
          )}
          {index > 0 && sections[index - 1].kind === 'group' && sep}
          {section.ids.map(id => option(id))}
        </React.Fragment>
      );
    });
  return (
    <div className="rep-pick">
      <button
        type="button"
        className={'rep-btn btn' + (all ? '' : ' btn-primary')}
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
      >
        {label}
        <b className="btn-value">
          {all
            ? allLabel
            : none
              ? noneLabel || t('ничего')
              : names.length === 1
                ? names[0]
                : t('{0} из {1}', { 0: names.length, 1: items.length })}
        </b>
        <ChevronDown size="sm" />
      </button>
      {open && (
        <>
          <button className="rep-scrim" aria-label={t('Закрыть')} onClick={() => setOpen(false)} />
          <div className="rep-menu" role="listbox">
            {searchable && (
              <input
                className="pick-menu-search"
                type="search"
                autoFocus
                placeholder={t('Найти по имени')}
                aria-label={t('Найти по имени')}
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
            )}
            {searchable && query && !view.length && <span className="pick-menu-empty">{t('Никого не нашли')}</span>}
            {items.length > 1 && (
              <button
                type="button"
                className={'rep-menu-allrow' + (all ? ' selected' : '')}
                onClick={() => onChange(pickAll(ids, selected))}
              >
                <span className="rep-check">{all ? '✓' : !none ? '–' : ''}</span>
                {all ? t('Снять всё') : t('Выбрать всё')}
              </button>
            )}
            {sections && !query ? renderSections() : view.map(([id]) => option(id))}
          </div>
        </>
      )}
    </div>
  );
}
