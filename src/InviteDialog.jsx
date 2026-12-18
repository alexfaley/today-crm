// today CRM: окно «Пригласить гостя». Кадровик выбирает гостевую роль, воронки и срок
// доступа, сервер отдаёт одноразовую ссылку /invite/<токен>; ссылка показывается только здесь — в базе лежит её хеш.
// Роли и воронки окна — те, что я могу выдать (inviteRoles, invitePipelines в src/access.js); решает сервер.
import { t } from './i18n.js';
import { useState } from 'react';
import Select from './Select.jsx';
import Pick from './ReportPick.jsx';
import DateField from './DateField.jsx';
import { copyText } from './CopyButton.jsx';
import { Check, Copy } from './icons.jsx';
import { pickState } from './pick-select.js';
import { ACCESS_CHOICES, accessBody, inviteUrl, linkLifeText, minAccessDate } from './invite-form.js';
import './invites.css';

export default function InviteDialog({ roles, pipelines, api, onClose, onCreated }) {
  const [note, setNote] = useState(''),
    [roleId, setRoleId] = useState(String(roles[0]?.id ?? '')),
    // одна воронка — сразу выбрана; иначе кадровик выбирает сам
    [pipeIds, setPipeIds] = useState(pipelines.length === 1 ? [String(pipelines[0].id)] : []),
    [choice, setChoice] = useState('14'),
    [date, setDate] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [link, setLink] = useState(''),
    // до какого времени действует ссылка: expires_at ответа (неделя или раньше — по сроку доступа «до даты»)
    [linkExpires, setLinkExpires] = useState(null),
    [copied, setCopied] = useState('');
  // выбор в ReportPick: [] — все, ['∅'] — ни одной; в состоянии — явный список номеров
  const pipeOptions = pipelines.map(p => [String(p.id), p.name]),
    pipeKeys = pipeOptions.map(([id]) => id);
  const pipeSelected = !pipeIds.length
    ? ['∅']
    : pipeKeys.length > 1 && pipeKeys.every(id => pipeIds.includes(id))
      ? []
      : pipeIds;
  const pickPipes = next => {
    const state = pickState(pipeKeys, next);
    setPipeIds(state.all ? pipeKeys : state.none ? [] : state.picked);
  };
  const access = accessBody(choice, date);
  const ready = !!roleId && pipeIds.length > 0 && !!access;
  async function submit(event) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api('/invites', {
        method: 'POST',
        body: { note: note.trim(), role_id: Number(roleId), pipeline_ids: pipeIds.map(Number), access },
      });
      setLink(inviteUrl(result.path));
      setLinkExpires(result.expires_at);
      onCreated?.();
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }
  const copy = async () => {
    setCopied((await copyText(link)) ? 'done' : 'fail');
  };
  return (
    <div
      className="entity-field-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <form
        className="entity-field-dialog invite-dialog"
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        aria-label={t('Пригласить гостя')}
      >
        <h2>{t('Пригласить гостя')}</h2>
        {link ? (
          <>
            <p>{t('Отправьте ссылку гостю. По ней он заведёт себе вход и увидит только выбранные воронки.')}</p>
            <label>
              {t('Ссылка приглашения')}
              <span className="invite-link">
                <input className="field" readOnly value={link} onFocus={event => event.target.select()} />
                <button
                  type="button"
                  className="btn btn-ghost invite-copy"
                  aria-label={t('Скопировать ссылку')}
                  title={copied === 'done' ? t('Скопировано') : t('Скопировать ссылку')}
                  onClick={copy}
                >
                  {copied === 'done' ? <Check size="sm" /> : <Copy size="sm" />}
                </button>
              </span>
            </label>
            <p className="invite-hint">{linkLifeText(linkExpires)}</p>
            {copied && (
              <p className="invite-hint" role="status">
                {copied === 'done' ? t('Скопировано') : t('Не удалось скопировать')}
              </p>
            )}
            <footer>
              <button type="button" onClick={onClose}>
                {t('Готово')}
              </button>
              <button type="button" className="btn btn-primary" onClick={copy}>
                <Copy size="sm" />
                {t('Скопировать')}
              </button>
            </footer>
          </>
        ) : (
          <>
            <p>{t('Гость видит только выбранные воронки и ничего не меняет.')}</p>
            <label className="invite-row">
              <span>{t('Для кого')}</span>
              <input
                className="field"
                maxLength={120}
                value={note}
                placeholder={t('Необязательно: имя или компания')}
                onChange={event => setNote(event.target.value)}
              />
            </label>
            <div className="invite-row">
              <span>{t('Роль')}</span>
              <Select
                className="field"
                aria-label={t('Роль')}
                value={roleId}
                onChange={event => setRoleId(event.target.value)}
              >
                {roles.map(role => (
                  <option key={role.id} value={String(role.id)}>
                    {role.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="invite-row">
              <span>{t('Воронки')}</span>
              <Pick
                label={t('Воронки')}
                allLabel={t('все')}
                noneLabel={t('не выбраны')}
                items={pipeOptions}
                selected={pipeSelected}
                onChange={pickPipes}
              />
            </div>
            <div className="invite-row">
              <span id="invite-access">{t('Срок доступа')}</span>
              <div className="btn-group invite-access" role="group" aria-labelledby="invite-access">
                {ACCESS_CHOICES.map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={'btn btn-sm' + (choice === key ? ' active' : '')}
                    aria-pressed={choice === key}
                    onClick={() => setChoice(key)}
                  >
                    {t(label)}
                  </button>
                ))}
              </div>
              {choice === 'date' && (
                <DateField
                  value={date}
                  onChange={setDate}
                  min={minAccessDate()}
                  ariaLabel={t('Доступ до даты')}
                  required
                />
              )}
            </div>
            {error && (
              <p className="invite-error" role="alert">
                {error}
              </p>
            )}
            <footer>
              <button type="button" onClick={onClose} disabled={busy}>
                {t('Отмена')}
              </button>
              <button className="btn btn-primary" disabled={!ready || busy}>
                {busy ? t('Создаём…') : t('Создать ссылку')}
              </button>
            </footer>
          </>
        )}
      </form>
    </div>
  );
}
