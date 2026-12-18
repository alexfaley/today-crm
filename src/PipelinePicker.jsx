import { t } from './i18n.js';
import React, { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Check, ChevronDown, Layers } from './icons.jsx';
import './pipeline-picker.css';
import { useDismiss } from './use-dismiss.js';
import { pickerSections } from './pipeline-tree.js';

// today CRM: выбор воронки в шапке — своё меню вместо системного <select className="field">.
// Воронки с галочкой у текущей, ниже «Все сделки» (если передан onAll); клавиши ↑ ↓ Enter Esc. Тот же выбор — в настройках воронки.
// Группы воронок: черта, подзаголовок группы и её воронки; клавиши подзаголовки пропускают.
// Избранное сотрудника — первым разделом «ИЗБРАННОЕ», ниже «ВОРОНКИ» со всеми (избранные там тоже есть).
export default function PipelinePicker({
  pipelines,
  pipelineGroups = [],
  withArchived = false,
  favorites = [],
  pipeline,
  allMode,
  onSelect,
  onAll,
}) {
  const [open, setOpen] = useState(false),
    [active, setActive] = useState(0);
  const ref = useRef(null),
    listRef = useRef(null);
  const sections = pickerSections(pipelines, pipelineGroups, pipeline, { withArchived, favorites });
  const items = [
    ...sections.flatMap((section, index) =>
      section.pipelines.map((p, at) => ({
        key: (section.favorites ? 'favorite-' : '') + p.id,
        label: p.name,
        selected: !allMode && p.id === pipeline,
        run: () => onSelect(p.id),
        // подзаголовок группы — перед её первой воронкой; черта — перед группой и после неё
        group: at === 0 ? section.group : null,
        sepBefore: at === 0 && index > 0 && (section.group || sections[index - 1].group),
        // после избранного — подзаголовок «ВОРОНКИ» над общим списком
        allTitle: at === 0 && index > 0 && sections[index - 1].favorites,
      })),
    ),
    ...(onAll
      ? [
          {
            key: 'all',
            label: t('Все сделки'),
            note: t('все воронки списком'),
            selected: allMode,
            run: onAll,
            all: true,
          },
        ]
      : []),
  ];
  const current = allMode ? t('Все сделки') : pipelines.find(p => p.id === pipeline)?.name || t('Воронка');
  // при открытии подсвечена текущая воронка
  const highlightSelected = useEffectEvent(() =>
    setActive(
      Math.max(
        0,
        items.findIndex(item => item.selected),
      ),
    ),
  );
  useEffect(() => {
    if (!open) return;
    highlightSelected();
  }, [open]);
  useDismiss(open, () => setOpen(false), ref, { escape: false });
  useEffect(() => {
    if (open) listRef.current?.querySelectorAll('[role=option]')[active]?.focus();
  }, [open, active]);
  const pick = item => {
    setOpen(false);
    if (!item.selected || item.all) item.run();
  };
  const onKeyDown = e => {
    if (!open && ['ArrowDown', 'Enter', ' '].includes(e.key)) {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      ref.current?.querySelector('button')?.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(i => Math.min(items.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(i => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(items[active]);
    }
  };
  return (
    <div className={'pipeline-picker' + (open ? ' open' : '')} ref={ref} onKeyDown={onKeyDown}>
      <button
        type="button"
        className="pipeline-picker-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={t('Выбрать воронку')}
        onClick={() => setOpen(v => !v)}
      >
        <span>{current.toUpperCase()}</span>
        <ChevronDown size="sm" />
      </button>
      {open && (
        <div className="pipeline-picker-menu" role="listbox" aria-label={t('Воронки')} ref={listRef}>
          <div className="pipeline-picker-title">{sections[0]?.favorites ? t('ИЗБРАННОЕ') : t('ВОРОНКИ')}</div>
          {items.map((item, index) => (
            <React.Fragment key={item.key}>
              {(item.all || item.sepBefore) && <div className="pipeline-picker-sep" />}
              {item.allTitle && <div className="pipeline-picker-title">{t('ВОРОНКИ')}</div>}
              {item.group && (
                <div className="pipeline-picker-group">
                  <Layers size="sm" /> {item.group.name}
                </div>
              )}
              <button
                type="button"
                role="option"
                aria-selected={item.selected}
                tabIndex={index === active ? 0 : -1}
                className={(item.selected ? 'selected' : '') + (index === active ? ' active' : '')}
                onMouseEnter={() => setActive(index)}
                onClick={() => pick(item)}
              >
                <span className="pipeline-picker-icon">
                  {item.all ? <Layers size="sm" /> : item.selected ? <Check size="sm" /> : null}
                </span>
                <span className="pipeline-picker-label">
                  {item.label}
                  {item.note && <small>{item.note}</small>}
                </span>
                {item.all && item.selected && <Check size="sm" className="pipeline-picker-tail" />}
              </button>
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
