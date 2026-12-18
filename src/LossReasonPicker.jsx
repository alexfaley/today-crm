import { t } from './i18n.js';
import { useEffect, useEffectEvent, useState } from 'react';
import { Check, Hide, Edit, Add, Delete, Close } from './icons.jsx';
import { addLossReason, refreshLossReasons, useLossReasons } from './loss-reasons.js';
import './loss-reasons.css';

// today CRM: выбор причины отказа — список кнопок. С правом settings.pipelines тут же добавляет новую причину,
// переименовывает, скрывает и удаляет (удалить можно только причину, которой нет ни в одной сделке; остальные — скрыть).
const dealsWord = n => (n % 10 === 1 && n % 100 !== 11 ? 'сделке' : 'сделках');
export function LossReasonList({ api, canEditReasons, current, onPick, onError, busy }) {
  const rows = useLossReasons(api).filter(row => !row.hidden);
  const [adding, setAdding] = useState(false),
    [name, setName] = useState(''),
    [saving, setSaving] = useState(false);
  const [edit, setEdit] = useState(null),
    [value, setValue] = useState(''),
    [confirm, setConfirm] = useState(null),
    [note, setNote] = useState('');
  const add = async event => {
    event.preventDefault();
    const value = name.trim();
    if (!value || saving) return;
    setSaving(true);
    try {
      const row = await addLossReason(api, value);
      setName('');
      setAdding(false);
      onPick(row.name);
    } catch (error) {
      onError?.(error);
    } finally {
      setSaving(false);
    }
  };
  const call = async (path, options, done) => {
    setSaving(true);
    try {
      const result = await api(path, options);
      await refreshLossReasons(api);
      setNote(done ? done(result) : '');
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    } finally {
      setSaving(false);
    }
  };
  const rename = async row => {
    const next = value.trim();
    if (!next || next === row.name) {
      setEdit(null);
      return;
    }
    if (
      await call('/loss-reasons/' + row.id, { method: 'PATCH', body: { name: next } }, r =>
        r.changed
          ? t('Переименовано, в том числе в {0} {1}', { 0: r.changed, 1: dealsWord(r.changed) })
          : t('Переименовано'),
      )
    )
      setEdit(null);
  };
  const stop = e => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      setEdit(null);
      setConfirm(null);
    }
  };
  return (
    <div className={'lr-list' + (canEditReasons ? ' lr-admin' : '')} role="listbox" aria-label={t('Причина отказа')}>
      {note && (
        <p className="lr-note" role="status">
          {note}
        </p>
      )}
      {rows.map(row => {
        if (canEditReasons && edit === row.id)
          return (
            <form
              className="lr-row lr-editing"
              key={row.id}
              onSubmit={e => {
                e.preventDefault();
                rename(row);
              }}
            >
              <input
                autoFocus
                maxLength={120}
                aria-label={t('Новое название причины {0}', { 0: row.name })}
                value={value}
                onChange={e => setValue(e.target.value)}
                onKeyDown={stop}
              />
              <button
                type="submit"
                className="lr-icon btn btn-icon btn-sm lr-ok"
                aria-label={t('Сохранить')}
                title={t('Сохранить')}
                disabled={saving || !value.trim()}
              >
                <Check size="sm" />
              </button>
              <button
                type="button"
                className="lr-icon btn btn-icon btn-sm"
                aria-label={t('Отменить')}
                title={t('Отменить')}
                onClick={() => setEdit(null)}
              >
                <Close size="sm" />
              </button>
              {row.deals > 0 && (
                <small>
                  {t('Название поменяется и в')} {row.deals} {dealsWord(row.deals)}
                </small>
              )}
            </form>
          );
        if (canEditReasons && confirm?.id === row.id)
          return (
            <div className="lr-row lr-confirming" key={row.id} onKeyDown={stop}>
              <span className="lr-confirm-text">
                {confirm.kind === 'delete'
                  ? t('Удалить «{0}»?', { 0: row.name })
                  : row.deals
                    ? t('Скрыть «{0}» из выбора? В {1} {2} она останется.', {
                        0: row.name,
                        1: row.deals,
                        2: dealsWord(row.deals),
                      })
                    : t('Скрыть «{0}» из выбора? Вернуть можно в настройках.', { 0: row.name })}
              </span>
              <button
                type="button"
                className="lr-danger btn btn-danger btn-sm"
                autoFocus
                disabled={saving}
                onClick={async () => {
                  if (
                    confirm.kind === 'delete'
                      ? await call('/loss-reasons/' + row.id, { method: 'DELETE' }, () =>
                          t('«{0}» удалена', { 0: row.name }),
                        )
                      : await call('/loss-reasons/' + row.id, { method: 'PATCH', body: { hidden: true } }, () =>
                          t('«{0}» скрыта из выбора', { 0: row.name }),
                        )
                  )
                    setConfirm(null);
                }}
              >
                {confirm.kind === 'delete' ? t('Удалить') : t('Скрыть')}
              </button>
              <button
                type="button"
                className="lr-icon btn btn-icon btn-sm"
                aria-label={t('Отменить')}
                onClick={() => setConfirm(null)}
              >
                <Close size="sm" />
              </button>
            </div>
          );
        return (
          <div className="lr-row" key={row.id}>
            <button
              type="button"
              role="option"
              aria-selected={current === row.name}
              className={'lr-option' + (current === row.name ? ' selected' : '')}
              disabled={busy || saving}
              onClick={() => onPick(row.name)}
            >
              {row.name}
            </button>
            {canEditReasons && (
              <span className="lr-actions">
                <button
                  type="button"
                  className="lr-icon btn btn-icon btn-sm"
                  aria-label={t('Переименовать: {0}', { 0: row.name })}
                  title={t('Переименовать')}
                  onClick={() => {
                    setConfirm(null);
                    setEdit(row.id);
                    setValue(row.name);
                  }}
                >
                  <Edit size="sm" />
                </button>
                <button
                  type="button"
                  className="lr-icon btn btn-icon btn-sm"
                  aria-label={t('Скрыть: {0}', { 0: row.name })}
                  title={t('Скрыть из выбора (в сделках останется)')}
                  onClick={() => {
                    setEdit(null);
                    setConfirm({ id: row.id, kind: 'hide' });
                  }}
                >
                  <Hide size="sm" />
                </button>
                {!row.deals && (
                  <button
                    type="button"
                    className="lr-icon btn btn-icon btn-sm lr-icon-danger"
                    aria-label={t('Удалить: {0}', { 0: row.name })}
                    title={t('Удалить')}
                    onClick={() => {
                      setEdit(null);
                      setConfirm({ id: row.id, kind: 'delete' });
                    }}
                  >
                    <Delete size="sm" />
                  </button>
                )}
              </span>
            )}
          </div>
        );
      })}
      {!rows.length && (
        <p className="lr-empty">
          {t('Причин пока нет.')}
          {canEditReasons ? t(' Добавьте первую.') : t(' Попросите администратора добавить их в настройках.')}
        </p>
      )}
      {canEditReasons &&
        (adding ? (
          <form className="lr-add" onSubmit={add}>
            <input
              autoFocus
              maxLength={120}
              placeholder={t('Новая причина')}
              aria-label={t('Новая причина отказа')}
              value={name}
              onChange={e => setName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setAdding(false);
                }
              }}
            />
            <button type="submit" disabled={!name.trim() || saving}>
              {t('Добавить')}
            </button>
            <button
              type="button"
              className="lr-icon btn btn-icon btn-sm"
              aria-label={t('Отменить')}
              onClick={() => setAdding(false)}
            >
              <Close size="sm" />
            </button>
          </form>
        ) : (
          <button type="button" className="lr-add-open btn btn-ghost" onClick={() => setAdding(true)}>
            <Add size="sm" /> {t('Новая причина')}
          </button>
        ))}
    </div>
  );
}

// окно «Причина отказа» — при переносе карточки в «Закрыто и не реализовано» на доске
export default function LossReasonDialog({ api, canEditReasons, dealName, stageName, onConfirm, onCancel, onError }) {
  const [busy, setBusy] = useState(false);
  const cancel = useEffectEvent(() => onCancel());
  useEffect(() => {
    const key = e => {
      if (e.key === 'Escape') cancel();
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  return (
    <div
      className="lr-backdrop"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <section className="lr-dialog" role="dialog" aria-modal="true" aria-labelledby="lr-title">
        <header>
          <h2 id="lr-title">{t('Почему не получилось?')}</h2>
          <button type="button" aria-label={t('Закрыть')} onClick={onCancel}>
            <Close size="md" />
          </button>
        </header>
        <p>
          {dealName ? (
            <>
              «{dealName}» → {stageName || t('Закрыто и не реализовано')}.
            </>
          ) : null}{' '}
          {t('Без причины закрыть сделку нельзя.')}
        </p>
        <LossReasonList
          api={api}
          canEditReasons={canEditReasons}
          busy={busy}
          onError={onError}
          onPick={async reason => {
            setBusy(true);
            try {
              await onConfirm(reason);
            } finally {
              setBusy(false);
            }
          }}
        />
        <footer>
          <button type="button" className="lr-cancel btn" onClick={onCancel}>
            {t('Отмена')}
          </button>
        </footer>
      </section>
    </div>
  );
}
