import { t, tn } from './i18n.js';
import { useState } from 'react';
import { ArrowDown, ArrowUp, Check, Show, Hide, Edit, Add, Delete, Close } from './icons.jsx';
import { refreshLossReasons, useLossReasons } from './loss-reasons.js';
import './loss-reasons.css';

// today CRM: справочник причин отказа для администратора.
// Полный вид — «Настройки → Причины отказа»; compact — блок на этапе «Закрыто и не реализовано» в настройках воронки.
// Причину, которая уже стоит в сделках, удалить нельзя — только скрыть: из выбора пропадёт, в сделках останется.
const dealsWord = n => tn(n, 'сделка', 'сделки', 'сделок');

export default function LossReasonsEditor({ api, onError, compact = false }) {
  const reasons = useLossReasons(api);
  const [edit, setEdit] = useState(null),
    [value, setValue] = useState('');
  const [adding, setAdding] = useState(''),
    [busy, setBusy] = useState(false),
    [note, setNote] = useState('');
  const call = async (path, options, done) => {
    setBusy(true);
    try {
      const result = await api(path, options);
      await refreshLossReasons(api);
      if (done) setNote(done(result));
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async event => {
    event.preventDefault();
    const name = adding.trim();
    if (
      name &&
      (await call('/loss-reasons', { method: 'POST', body: { name } }, () => t('Добавлена причина «{0}»', { 0: name })))
    )
      setAdding('');
  };
  const rename = async reason => {
    const name = value.trim();
    if (!name || name === reason.name) {
      setEdit(null);
      return;
    }
    if (
      await call('/loss-reasons/' + reason.id, { method: 'PATCH', body: { name } }, r =>
        r.changed
          ? t('Переименовано, в том числе в {0} {1}', { 0: r.changed, 1: dealsWord(r.changed) })
          : t('Переименовано'),
      )
    )
      setEdit(null);
  };
  const move = (index, delta) => {
    const ids = reasons.map(r => r.id),
      target = index + delta;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    call('/loss-reasons/order', { method: 'PUT', body: { ids } });
  };
  const shown = reasons.filter(r => !r.hidden),
    hidden = reasons.filter(r => r.hidden);
  const row = (reason, index) => {
    if (edit === reason.id)
      return (
        <form
          className="lre-row editing"
          key={reason.id}
          onSubmit={e => {
            e.preventDefault();
            rename(reason);
          }}
        >
          <input
            className="field"
            autoFocus
            maxLength={120}
            aria-label={t('Новое название причины {0}', { 0: reason.name })}
            value={value}
            onChange={e => setValue(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setEdit(null);
              }
            }}
          />
          <button
            type="submit"
            className="lre-icon btn btn-icon btn-sm lre-save btn btn-primary"
            aria-label={t('Сохранить')}
            title={t('Сохранить')}
            disabled={busy || !value.trim()}
          >
            <Check size="sm" />
          </button>
          <button
            type="button"
            className="lre-icon btn btn-icon btn-sm"
            aria-label={t('Отменить')}
            title={t('Отменить')}
            onClick={() => setEdit(null)}
          >
            <Close size="sm" />
          </button>
          {reason.deals > 0 && (
            <small>
              {t('Название поменяется и в')} {reason.deals} {dealsWord(reason.deals)}
            </small>
          )}
        </form>
      );
    return (
      <div className={'lre-row' + (reason.hidden ? ' is-hidden' : '')} key={reason.id}>
        {!compact && !reason.hidden && (
          <span className="lre-move">
            <button
              type="button"
              className="lre-icon btn btn-icon btn-sm"
              aria-label={t('Выше: {0}', { 0: reason.name })}
              title={t('Выше')}
              disabled={busy || index === 0}
              onClick={() => move(reasons.indexOf(reason), -1)}
            >
              <ArrowUp size="sm" />
            </button>
            <button
              type="button"
              className="lre-icon btn btn-icon btn-sm"
              aria-label={t('Ниже: {0}', { 0: reason.name })}
              title={t('Ниже')}
              disabled={busy || index === shown.length - 1}
              onClick={() => move(reasons.indexOf(reason), 1)}
            >
              <ArrowDown size="sm" />
            </button>
          </span>
        )}
        <span className="lre-name">
          {reason.name}
          {!!reason.hidden && <em>{t('скрыта')}</em>}
        </span>
        {reason.deals !== undefined && (
          <small className="lre-count">
            {reason.deals} {dealsWord(reason.deals)}
          </small>
        )}
        <span className="lre-actions">
          <button
            type="button"
            className="lre-icon btn btn-icon btn-sm"
            aria-label={t('Переименовать: {0}', { 0: reason.name })}
            title={t('Переименовать')}
            onClick={() => {
              setEdit(reason.id);
              setValue(reason.name);
            }}
          >
            <Edit size="sm" />
          </button>
          <button
            type="button"
            className="lre-icon btn btn-icon btn-sm"
            aria-label={(reason.hidden ? t('Показать: ') : t('Скрыть: ')) + reason.name}
            title={reason.hidden ? t('Снова показывать в выборе') : t('Скрыть из выбора (в сделках останется)')}
            disabled={busy}
            onClick={() =>
              call('/loss-reasons/' + reason.id, { method: 'PATCH', body: { hidden: !reason.hidden } }, () =>
                reason.hidden
                  ? t('«{0}» снова в выборе', { 0: reason.name })
                  : t('«{0}» скрыта из выбора', { 0: reason.name }),
              )
            }
          >
            {reason.hidden ? <Show size="sm" /> : <Hide size="sm" />}
          </button>
          {!reason.deals && (
            <button
              type="button"
              className="lre-icon btn btn-icon btn-sm lre-danger btn btn-danger btn-sm"
              aria-label={t('Удалить: {0}', { 0: reason.name })}
              title={t('Удалить')}
              disabled={busy}
              onClick={() =>
                call('/loss-reasons/' + reason.id, { method: 'DELETE' }, () => t('«{0}» удалена', { 0: reason.name }))
              }
            >
              <Delete size="sm" />
            </button>
          )}
        </span>
      </div>
    );
  };
  return (
    <div className={'lre' + (compact ? ' compact' : '')}>
      {note && (
        <p className="lre-note" role="status">
          {note}
        </p>
      )}
      <div className="lre-list">
        {shown.map(row)}
        {!shown.length && <p className="lre-empty">{t('Причин пока нет — добавьте первую.')}</p>}
      </div>
      <form className="lre-add" onSubmit={add}>
        <input
          className="field"
          maxLength={120}
          placeholder={t('Новая причина отказа')}
          aria-label={t('Новая причина отказа')}
          value={adding}
          onChange={e => setAdding(e.target.value)}
        />
        <button type="submit" disabled={busy || !adding.trim()}>
          <Add size="sm" />
          {compact ? '' : t(' Добавить')}
        </button>
      </form>
      {hidden.length > 0 && (
        <details className="lre-hidden">
          <summary>
            {t('Скрытые (')}
            {hidden.length})
          </summary>
          {hidden.map(row)}
        </details>
      )}
    </div>
  );
}
