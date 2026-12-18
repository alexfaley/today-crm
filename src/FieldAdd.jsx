import { t } from './i18n.js';
import { useRef, useState } from 'react';
import { Check, Add, Delete, Close } from './icons.jsx';
import { checkRequired } from './required.js';
import Select from './Select.jsx';
import { useDismiss } from './use-dismiss.js';
import './field-add.css';

export const fieldTypes = [
  ['text', t('Текст')],
  ['select', t('Список')],
  ['url', t('Ссылка')],
  ['date', t('Дата')],
  ['number', t('Число')],
];

const emptyDraft = () => ({ name: '', type: 'text', options: ['', ''], apiOnly: false });

export default function FieldAdd({ onAdd, open, onClose, label = 'поле' }) {
  const [draft, setDraft] = useState(emptyDraft),
    [busy, setBusy] = useState(false),
    ref = useRef(null);
  const close = () => {
    setDraft(emptyDraft());
    onClose();
  };
  const setOption = (index, text) =>
    setDraft(d => ({ ...d, options: d.options.map((item, i) => (i === index ? text : item)) }));
  useDismiss(open, close, ref);
  if (!open) return null;
  const add = async event => {
    event.preventDefault();
    if (busy) return;
    const options = draft.options.map(item => item.trim()).filter(Boolean);
    // у списка нужен хотя бы один вариант — пустые окошки подсвечиваются после ✓
    if (draft.type === 'select' && !options.length) return checkRequired(event.currentTarget);
    if (!draft.name.trim()) return;
    setBusy(true);
    try {
      const extra = { api_only: draft.apiOnly, ...(draft.type === 'select' ? { options: [...new Set(options)] } : {}) };
      if ((await onAdd(draft.name.trim(), draft.type, extra)) !== false) close();
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      ref={ref}
      className="deal-inline-row editing field-add-row"
      onSubmit={add}
      aria-label={t('Новое {0}', { 0: label })}
    >
      <input
        className="field field-add-name"
        autoFocus
        autoComplete="off"
        required
        maxLength={120}
        placeholder={t('Название')}
        aria-label={t('Название нового поля{0}', { 0: label === 'поле' ? '' : ` (${label})` })}
        value={draft.name}
        onChange={event => setDraft(d => ({ ...d, name: event.target.value }))}
      />
      <div className="deal-inline-value">
        <div className="deal-inline-editor">
          <Select
            className="field"
            aria-label={t('Тип поля')}
            value={draft.type}
            onChange={event => setDraft(d => ({ ...d, type: event.target.value }))}
          >
            {fieldTypes.map(([value, title]) => (
              <option key={value} value={value}>
                {title}
              </option>
            ))}
          </Select>
          <button type="submit" aria-label={t('Добавить поле')} disabled={busy}>
            <Check size="sm" />
          </button>
          <button type="button" aria-label={t('Не добавлять поле')} onClick={close}>
            <Close size="sm" />
          </button>
        </div>
      </div>
      <div className="field-add-more">
        {draft.type === 'select' && (
          <div className="field-add-options">
            {draft.options.map((option, index) => (
              <div className="field-add-option" key={index}>
                <input
                  className="field"
                  maxLength={120}
                  placeholder={t('Вариант')}
                  aria-label={t('Вариант {0}', { 0: index + 1 })}
                  data-one-of="options"
                  value={option}
                  onChange={event => setOption(index, event.target.value)}
                />
                {draft.options.length > 1 && (
                  <button
                    type="button"
                    className="field-add-option-remove"
                    aria-label={t('Убрать вариант {0}', { 0: index + 1 })}
                    onClick={() => setDraft(d => ({ ...d, options: d.options.filter((_, i) => i !== index) }))}
                  >
                    <Delete size="sm" />
                  </button>
                )}
              </div>
            ))}
            {draft.options.length < 50 && (
              <button
                type="button"
                className="deal-more-fields btn btn-ghost field-add-option-add"
                onClick={() => setDraft(d => ({ ...d, options: [...d.options, ''] }))}
              >
                <Add size="xs" /> {t('вариант')}
              </button>
            )}
          </div>
        )}
        <label className="field-add-api">
          <input
            type="checkbox"
            className="check"
            checked={draft.apiOnly}
            onChange={event => setDraft(d => ({ ...d, apiOnly: event.target.checked }))}
          />
          {t('Только из API')}
        </label>
      </div>
    </form>
  );
}

// строка ссылок под полями: «ещё N» / «скрыть пустые» и «+ поле»; extra — свои ссылки (порядок полей сделки)
export function FieldLinks({ hidden, expanded, onToggle, onAddField, children }) {
  return (
    <div className="deal-fields-links field-links">
      {hidden > 0 && (
        <button type="button" className="deal-more-fields btn btn-ghost" onClick={onToggle}>
          {expanded ? t('скрыть пустые') : t('ещё {0}', { 0: hidden })}
        </button>
      )}
      {onAddField && (
        <button type="button" className="deal-more-fields btn btn-ghost field-add-open" onClick={onAddField}>
          <Add size="xs" /> {t('поле')}
        </button>
      )}
      {children}
    </div>
  );
}
