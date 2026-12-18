// today CRM: список «Приглашения» под пользователями: для кого, роль, воронки, срок, статус,
// кто пригласил; у действующих — «Отозвать». Сервер отдаёт только приглашения, которые кадровик видит (seeInvite);
// токенов в списке нет. Пустой список не показывается.
import { t } from './i18n.js';
import { useEffect, useEffectEvent, useState } from 'react';
import { accessLabel, inviteStatusText } from './invite-form.js';
import './invites.css';

export default function InviteList({ api, revision, onError }) {
  const [rows, setRows] = useState([]),
    [confirm, setConfirm] = useState(null),
    [busy, setBusy] = useState(false),
    [tick, setTick] = useState(0);
  const reportError = useEffectEvent(error => onError(error));
  // перечитать: новое приглашение из окна (revision) или отзыв (tick)
  useEffect(() => {
    let live = true;
    api('/invites')
      .then(list => live && setRows(list))
      .catch(error => live && reportError(error));
    return () => {
      live = false;
    };
  }, [api, revision, tick]);
  const revoke = async id => {
    if (confirm !== id) return setConfirm(id);
    setBusy(true);
    try {
      await api(`/invites/${id}`, { method: 'DELETE' });
    } catch (error) {
      onError(error);
    } finally {
      setConfirm(null);
      setBusy(false);
      setTick(value => value + 1);
    }
  };
  if (!rows.length) return null;
  return (
    <section className="invite-list" aria-labelledby="invite-list-title">
      <h3 id="invite-list-title">{t('Приглашения')}</h3>
      <div className="invite-table-wrap">
        <table className="invite-table">
          <thead>
            <tr>
              <th scope="col">{t('Для кого')}</th>
              <th scope="col">{t('Роль')}</th>
              <th scope="col">{t('Воронки')}</th>
              <th scope="col">{t('Срок')}</th>
              <th scope="col">{t('Статус')}</th>
              <th scope="col">{t('Пригласил')}</th>
              <th scope="col">
                <span className="invite-sr">{t('Действия')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.id} className={row.status === 'active' ? '' : 'invite-done'}>
                <td>
                  {row.note || '—'}
                  {row.user_name && <small>{t('Гость: {0}', { 0: row.user_name })}</small>}
                </td>
                <td>{row.role_name}</td>
                <td>{row.pipelines.map(p => p.name).join(', ') || '—'}</td>
                <td>{accessLabel(row.access)}</td>
                <td>{inviteStatusText(row.status)}</td>
                <td>{row.author_name || '—'}</td>
                <td>
                  {row.status === 'active' && (
                    <button
                      type="button"
                      className={'btn btn-sm' + (confirm === row.id ? ' btn-danger' : '')}
                      disabled={busy}
                      onClick={() => revoke(row.id)}
                      onBlur={() => confirm === row.id && !busy && setConfirm(null)}
                    >
                      {confirm === row.id ? t('Точно отозвать?') : t('Отозвать')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
