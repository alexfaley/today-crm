import { t } from './i18n.js';
import { useEffect, useEffectEvent, useState } from 'react';
import { More, Add, Search } from './icons.jsx';
import Select from './Select.jsx';
import InviteDialog from './InviteDialog.jsx';
import InviteList from './InviteList.jsx';
import { invitePipelines, inviteRoles } from './access.js';

// «Добавить пользователя», меню отделов и окно сотрудника — право settings.users (маршруты /api/users, /api/user-groups).
// Гости включены (guests из /api/settings) — ещё «Пригласить гостя» и список «Приглашения»
export default function UserSettings({
  auth,
  pipelines = [],
  guests = false,
  users,
  groups,
  canManageUsers,
  api,
  onError,
  onRefresh,
  onAddUser,
  onEditUser,
}) {
  const [query, setQuery] = useState(''),
    [groupFilter, setGroupFilter] = useState('all'),
    [roleFilter, setRoleFilter] = useState('all'),
    [groupDialog, setGroupDialog] = useState(null),
    [groupName, setGroupName] = useState(''),
    [saving, setSaving] = useState(false),
    [menu, setMenu] = useState(false),
    [roles, setRoles] = useState([]),
    [inviting, setInviting] = useState(false),
    [invites, setInvites] = useState(0);
  // гостевые роли — из /api/roles, только когда приглашения включены и есть право на сотрудников
  const invitesOn = guests && canManageUsers;
  const reportError = useEffectEvent(error => onError(error));
  useEffect(() => {
    if (!invitesOn) return undefined;
    let live = true;
    api('/roles')
      .then(list => live && setRoles(list))
      .catch(error => live && reportError(error));
    return () => {
      live = false;
    };
  }, [api, invitesOn]);
  // кого и куда я могу пригласить (зеркала mayInviteGuest); нет ни роли, ни воронки — кнопки нет
  const guestRoles = invitesOn ? inviteRoles(auth, roles) : [],
    guestPipelines = invitesOn ? invitePipelines(auth, pipelines) : [];
  const mayInvite = guestRoles.length > 0 && guestPipelines.length > 0;
  // роли в фильтре — те, что стоят у сотрудников списка (список ролей /api/roles открыт не всем), по названию
  const roleOptions = [
    ...new Map(users.filter(user => user.role_id != null).map(user => [user.role_id, user.role_name])).entries(),
  ].sort(([, a], [, b]) => String(a).localeCompare(String(b), 'ru'));
  // отключённые идут после действующих
  const filtered = users
    .filter(
      user =>
        (groupFilter === 'all' || (groupFilter === 'none' ? !user.group_id : user.group_id === Number(groupFilter))) &&
        (roleFilter === 'all' || String(user.role_id) === roleFilter) &&
        [user.name, user.email, user.group_name, user.role_name]
          .join(' ')
          .toLocaleLowerCase('ru')
          .includes(query.toLocaleLowerCase('ru')),
    )
    .sort((a, b) => Boolean(a.disabled_at) - Boolean(b.disabled_at));
  const openGroup = group => {
    setGroupDialog(group || {});
    setGroupName(group?.name || '');
    setMenu(false);
  };
  const saveGroup = async event => {
    event.preventDefault();
    if (!groupName.trim()) return;
    setSaving(true);
    try {
      await api(groupDialog.id ? '/user-groups/' + groupDialog.id : '/user-groups', {
        method: groupDialog.id ? 'PATCH' : 'POST',
        body: { name: groupName.trim() },
      });
      setGroupDialog(null);
      await onRefresh();
    } catch (error) {
      onError(error);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="settings-users">
      <div className="settings-list-toolbar user-list-toolbar">
        <label>
          <Search size="md" />
          <input value={query} onChange={event => setQuery(event.target.value)} aria-label={t('Поиск пользователей')} />
        </label>
        <div className="user-list-actions">
          <Select
            className="field"
            aria-label={t('Фильтр по отделу')}
            value={groupFilter}
            onChange={event => setGroupFilter(event.target.value)}
          >
            <option value="all">{t('Все отделы')}</option>
            <option value="none">{t('Без отдела')}</option>
            {groups.map(group => (
              <option key={group.id} value={group.id}>
                {group.name}
              </option>
            ))}
          </Select>
          <Select
            className="field"
            aria-label={t('Фильтр по роли')}
            value={roleFilter}
            onChange={event => setRoleFilter(event.target.value)}
          >
            <option value="all">{t('Все роли')}</option>
            {roleOptions.map(([id, name]) => (
              <option key={id} value={String(id)}>
                {name}
              </option>
            ))}
          </Select>
          {canManageUsers && (
            <div className="user-list-more">
              <button
                className="user-list-more-button"
                aria-label={t('Действия с группами')}
                onClick={() => setMenu(value => !value)}
              >
                <More size="md" />
              </button>
              {menu && (
                <div className="user-list-more-menu">
                  <button onClick={() => openGroup(null)}>{t('Создать группу')}</button>
                  {groups.map(group => (
                    <button key={group.id} onClick={() => openGroup(group)}>
                      {t('Переименовать:')} {group.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {mayInvite && (
            <button className="btn" onClick={() => setInviting(true)}>
              {t('Пригласить гостя')}
            </button>
          )}
          {canManageUsers && (
            <button className="btn btn-primary" onClick={onAddUser}>
              <Add size="sm" /> {t('ДОБАВИТЬ ПОЛЬЗОВАТЕЛЯ')}
            </button>
          )}
        </div>
      </div>
      <div className="settings-users-table">
        <div className="settings-users-head">
          <span>{t('ИМЯ')}</span>
          <span>{t('ОТДЕЛ')}</span>
          <span>E-MAIL</span>
          <span>{t('РОЛЬ')}</span>
        </div>
        {filtered.map(user => (
          <div className={'settings-users-row' + (user.disabled_at ? ' disabled' : '')} key={user.id}>
            <button disabled={!canManageUsers} onClick={() => onEditUser(user)}>
              {user.name}
            </button>
            <span>{user.group_name || '—'}</span>
            <span title={user.email}>{user.email}</span>
            <span>
              {user.role_name || '—'}
              {user.disabled_at && ` · ${t('Отключён')}`}
            </span>
          </div>
        ))}
        {!filtered.length && <p className="settings-no-results">{t('Пользователи не найдены')}</p>}
      </div>
      <div className="settings-list-footer">
        {t('Всего:')} {filtered.length}
      </div>
      {invitesOn && <InviteList api={api} revision={invites} onError={onError} />}
      {inviting && (
        <InviteDialog
          roles={guestRoles}
          pipelines={guestPipelines}
          api={api}
          onClose={() => setInviting(false)}
          onCreated={() => setInvites(value => value + 1)}
        />
      )}
      {groupDialog && (
        <div
          className="entity-field-backdrop"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setGroupDialog(null);
          }}
        >
          <form
            className="entity-field-dialog"
            onSubmit={saveGroup}
            role="dialog"
            aria-modal="true"
            aria-label={groupDialog.id ? t('Переименовать группу') : t('Создать группу')}
          >
            <h2>{groupDialog.id ? t('Переименовать группу') : t('Создать группу')}</h2>
            <p>{t('Группа помогает организовать сотрудников в списке.')}</p>
            <label>
              {t('Название')}
              <input
                className="field required-hint"
                autoFocus
                required
                maxLength={120}
                value={groupName}
                onChange={event => setGroupName(event.target.value)}
              />
            </label>
            <footer>
              <button type="button" onClick={() => setGroupDialog(null)} disabled={saving}>
                {t('Отмена')}
              </button>
              <button className="btn btn-primary" disabled={saving}>
                {saving ? t('Сохраняем…') : t('Сохранить')}
              </button>
            </footer>
          </form>
        </div>
      )}
    </div>
  );
}
