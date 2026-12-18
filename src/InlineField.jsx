import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import { PickMenu } from './PickMenu.jsx';
import RecordPicker from './RecordPicker.jsx';
import CopyButton from './CopyButton.jsx';
import PhoneInput from './PhoneInput.jsx';
import EmailInput from './EmailInput.jsx';
import MoneyInput from './MoneyInput.jsx';
import { moneyValue } from './money-mask.js';
import { formatPhone, validEmail } from './phone-mask.js';
import { Check, ChevronDown, Close } from './icons.jsx';
import './deal-page.css';

// kind: 'contact' | 'company' — выбор записи с поиском по всей базе (RecordPicker); options — короткий список (PickMenu).
// Выбор из списка сохраняет сразу, без кнопок ✓ и ✕: Esc или щелчок мимо — отмена.
// type: 'money' — бюджет: пусто вместо нуля, маска «1 234 567 ₽».
// type: 'phone' и 'work-phone' — телефон с маской (у рабочего ещё «доб.»), 'email' — почта с проверкой.
// onCreate — у выбора записи строка «+ Создать …» с введённым названием (RecordPicker).
// editable=false: значение только для чтения (нет права маршрута, которым поле сохраняется): без кнопки правки
export default function InlineField({
  label,
  value,
  display,
  options,
  kind,
  type = 'text',
  onSave,
  onOpen,
  onCreate,
  editable = true,
}) {
  const [editing, setEditing] = useState(false),
    [draft, setDraft] = useState(type === 'money' && !Number(value) ? '' : String(value ?? '')),
    [busy, setBusy] = useState(false),
    [checkEmail, setCheckEmail] = useState(false);
  useEffect(() => {
    if (!editing) {
      setDraft(type === 'money' && !Number(value) ? '' : String(value ?? ''));
      setCheckEmail(false);
    }
  }, [value, editing, type]);
  const saveValue = async raw => {
    if (busy) return;
    if (type === 'email' && !validEmail(raw)) return setCheckEmail(true);
    setBusy(true);
    try {
      const next =
        type === 'money'
          ? moneyValue(raw)
          : type === 'number'
            ? Number(raw) || 0
            : type === 'select' || kind
              ? Number(raw) || null
              : raw;
      const ok = await onSave(next);
      if (ok !== false) setEditing(false);
    } finally {
      setBusy(false);
    }
  };
  const save = () => saveValue(draft);
  return (
    <div className={'deal-inline-row ' + (editing ? 'editing' : '')}>
      <span className="deal-inline-label">{label}</span>
      <div className="deal-inline-value">
        {editing ? (
          <div className="deal-inline-editor">
            {kind ? (
              <RecordPicker
                field
                defaultOpen
                kind={kind}
                label={label}
                value={draft}
                display={display}
                onChange={v => {
                  setDraft(String(v ?? ''));
                  saveValue(String(v ?? ''));
                }}
                onCreate={onCreate}
                onDismiss={() => setEditing(false)}
              />
            ) : options ? (
              <PickMenu
                field
                defaultOpen
                label={label}
                placement="auto"
                value={draft}
                options={[{ value: '', label: '—' }, ...options.map(o => ({ value: String(o.id), label: o.name }))]}
                onChange={v => {
                  setDraft(String(v));
                  saveValue(String(v));
                }}
                onDismiss={() => setEditing(false)}
              />
            ) : type === 'textarea' ? (
              <textarea
                className="field"
                autoFocus
                value={draft}
                onChange={e => setDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Escape') setEditing(false);
                  if (e.key === 'Enter' && e.ctrlKey) save();
                }}
              />
            ) : type === 'money' ? (
              <MoneyInput
                autoFocus
                aria-label={label}
                value={draft}
                onChange={setDraft}
                onKeyDown={e => {
                  if (e.key === 'Escape') setEditing(false);
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    save();
                  }
                }}
              />
            ) : type === 'phone' || type === 'work-phone' || type === 'email' ? (
              (() => {
                const keys = e => {
                  if (e.key === 'Escape') setEditing(false);
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    save();
                  }
                };
                return type === 'email' ? (
                  <span className="deal-inline-email">
                    <EmailInput
                      autoFocus
                      aria-label={label}
                      value={draft}
                      showError={checkEmail}
                      onChange={setDraft}
                      onKeyDown={keys}
                    />
                  </span>
                ) : (
                  <PhoneInput
                    autoFocus
                    ext={type === 'work-phone'}
                    aria-label={label}
                    value={draft}
                    onChange={setDraft}
                    onKeyDown={keys}
                  />
                );
              })()
            ) : (
              <input
                className="field"
                autoFocus
                type={type === 'number' ? 'number' : 'text'}
                min={type === 'number' ? 0 : undefined}
                value={draft}
                onChange={e => setDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Escape') setEditing(false);
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    save();
                  }
                }}
              />
            )}
            {!kind && !options && (
              <>
                <button aria-label={t('Сохранить {0}', { 0: label })} onClick={save} disabled={busy}>
                  <Check size="sm" />
                </button>
                <button aria-label={t('Отменить {0}', { 0: label })} onClick={() => setEditing(false)}>
                  <Close size="sm" />
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="deal-inline-display">
            {editable ? (
              <button
                className="deal-inline-text"
                onClick={() => setEditing(true)}
                title={t('Изменить: {0}', { 0: label })}
              >
                {/* телефон, записанный до масок, показываем по маске; в базе он не меняется */}
                {(display ?? (type === 'phone' || type === 'work-phone' ? formatPhone(value) : value)) || '…'}
              </button>
            ) : (
              <span className="deal-inline-text is-readonly">
                {(display ?? (type === 'phone' || type === 'work-phone' ? formatPhone(value) : value)) || '—'}
              </span>
            )}
            {/* число — как есть, без пробелов и «₽»: в таблицу вставляется числом */}
            {!options && (
              <CopyButton value={type === 'number' || type === 'money' ? value : (display ?? value)} label={label} />
            )}
            {onOpen && value && (
              <button className="deal-inline-open" onClick={onOpen} title={t('Открыть карточку')}>
                <ChevronDown size="sm" />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
