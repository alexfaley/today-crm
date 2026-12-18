import { t } from './i18n.js';
import { useState } from 'react';
import { Close } from './icons.jsx';
import { fieldChoices } from './CustomValueInput.jsx';
import Select from './Select.jsx';
import './field-add.css';

export default function CustomFieldEditor({ initial, onClose, onSave }) {
  const [name, setName] = useState(initial?.name || ''),
    [entityType, setEntityType] = useState(initial?.entity_type || 'deal'),
    [fieldType, setFieldType] = useState(initial?.field_type || 'text'),
    [options, setOptions] = useState(fieldChoices(initial).join('\n')),
    [apiOnly, setApiOnly] = useState(!!initial?.api_only),
    [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await onSave({
        name: name.trim(),
        api_only: apiOnly,
        ...(!initial?.id ? { entity_type: entityType, field_type: fieldType } : {}),
        ...(fieldType === 'select'
          ? {
              options: options
                .split('\n')
                .map(item => item.trim())
                .filter(Boolean),
            }
          : {}),
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="modal-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={initial?.id ? t('Изменить поле') : t('Новое поле')}
      >
        <div className="modal-head">
          <h2>{initial?.id ? t('Изменить поле') : t('Новое поле')}</h2>
          <button aria-label={t('Закрыть')} onClick={onClose}>
            <Close size="md" />
          </button>
        </div>
        <form className="modal-form" onSubmit={submit}>
          <label>
            {t('Название поля')}
            <input
              className="field required-hint"
              required
              autoFocus
              maxLength={120}
              value={name}
              onChange={event => setName(event.target.value)}
            />
          </label>
          {!initial?.id && (
            <>
              <label>
                {t('Раздел')}
                <Select className="field" value={entityType} onChange={event => setEntityType(event.target.value)}>
                  <option value="deal">{t('Сделка')}</option>
                  <option value="contact">{t('Контакт')}</option>
                  <option value="company">{t('Компания')}</option>
                </Select>
              </label>
              <label>
                {t('Тип поля')}
                <Select className="field" value={fieldType} onChange={event => setFieldType(event.target.value)}>
                  <option value="text">{t('Текст')}</option>
                  <option value="number">{t('Число')}</option>
                  <option value="date">{t('Дата')}</option>
                  <option value="url">{t('Ссылка')}</option>
                  <option value="select">{t('Список')}</option>
                </Select>
              </label>
            </>
          )}
          {fieldType === 'select' && (
            <label>
              {t('Варианты списка')}
              <textarea
                className="field required-hint"
                required
                value={options}
                onChange={event => setOptions(event.target.value)}
                placeholder={t('Новый лид\nВ работе\nГотово')}
                rows={7}
              />
              <small>{t('По одному варианту в строке. Вариант с сохранёнными значениями удалить нельзя.')}</small>
            </label>
          )}

          <label className="field-add-api">
            <input
              className="check"
              type="checkbox"
              checked={apiOnly}
              onChange={event => setApiOnly(event.target.checked)}
            />
            {t('Только из API')}
          </label>
          <div className="modal-actions">
            <button type="button" onClick={onClose} disabled={busy}>
              {t('Отмена')}
            </button>
            <button className="btn btn-primary" disabled={busy}>
              {busy ? t('Сохраняем…') : t('Сохранить')}
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
