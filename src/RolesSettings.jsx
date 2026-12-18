// «Настройки» → «Роли» слева список ролей, справа правка одной роли —
// название, видимость сделок, воронки, таблица «Действия», ряды кнопок прав, история роли. Можно ли править роль,
// решает сервер (mayChangeRole); экран по зеркалу mayEditRole показывает чужую или более широкую роль только для чтения.
import { useEffect, useEffectEvent, useState } from 'react';
import { t, tn } from './i18n.js';
import Select from './Select.jsx';
import { mayAssignRole, mayEditRole, roleMoveAllowed, roleSummary } from './access.js';
import { ACTION_COLUMNS, ACTION_ROWS, CHIP_GROUPS, bodyOf, draftChanged, draftOf, visibleCodes } from './role-form.js';
import { journalDay, journalTime } from './journal-date.js';
import './roles.css';

const NEW = 'new';
const DEAL_SCOPES = [
  ['all', t('Все')],
  ['group', t('Своего отдела')],
  ['own', t('Только свои')],
];
const PIPELINE_SCOPES = [
  ['all', t('Все')],
  ['assigned', t('Только назначенные')],
];

export default function RolesSettings({ auth, users, api, onError, onRefresh }) {
  const [catalog, setCatalog] = useState([]),
    [roles, setRoles] = useState([]),
    [selected, setSelected] = useState(null),
    [draft, setDraft] = useState(null),
    // действие, отложенное из-за несохранённых правок: выбрать другую роль, новую роль, копию
    [pending, setPending] = useState(null),
    [history, setHistory] = useState([]),
    [historyVersion, setHistoryVersion] = useState(0),
    [confirmDelete, setConfirmDelete] = useState(false),
    [moveDialog, setMoveDialog] = useState(null),
    [busy, setBusy] = useState(false);
  const reportError = useEffectEvent(error => onError(error));

  const role = selected === NEW ? null : roles.find(r => r.id === selected) || null;
  const editable = selected === NEW || mayEditRole(auth, role);
  const changed = !!draft && draftChanged(draft, role);
  const kind = role?.kind || 'staff';
  const shown = new Set(visibleCodes(kind, catalog));
  const short = new Map(catalog.map(right => [right.code, t(right.short)]));

  // открыть роль: list — список ролей, из которого брать её данные (после записи — свежий, а не из прошлой отрисовки)
  const show = (id, list) => {
    setSelected(id);
    setDraft(draftOf(id === NEW ? null : list.find(r => r.id === id) || null));
    setPending(null);
    setConfirmDelete(false);
  };
  const loadRoles = async () => {
    const list = await api('/roles');
    setRoles(list);
    return list;
  };

  useEffect(() => {
    Promise.all([api('/rights'), api('/roles')])
      .then(([rights, list]) => {
        setCatalog(rights);
        setRoles(list);
        if (list[0]) {
          setSelected(list[0].id);
          setDraft(draftOf(list[0]));
        }
      })
      .catch(error => reportError(error));
  }, [api]);

  // история роли: последние 20 строк журнала прав, новые сверху
  useEffect(() => {
    if (typeof selected !== 'number') return setHistory([]);
    let live = true;
    api(`/access-history?type=role&id=${selected}`)
      .then(rows => live && setHistory(rows))
      .catch(error => live && reportError(error));
    return () => {
      live = false;
    };
  }, [api, selected, historyVersion]);

  // смена роли на экране при несохранённых правках не происходит сразу: сначала «Сохранить» или «Отменить правки».
  // action получает список ролей: после «Сохранить» — перечитанный с сервера, иначе роль откроется с данными до записи
  const guarded = action => (changed ? setPending(() => action) : action(roles));

  const copy = async source => {
    setBusy(true);
    try {
      const made = await api('/roles', { method: 'POST', body: { copy_of: source.id } });
      show(made.id, await loadRoles());
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      const saved =
        selected === NEW
          ? await api('/roles', { method: 'POST', body: { kind: 'staff', ...bodyOf(draft) } })
          : await api('/roles/' + role.id, { method: 'PATCH', body: bodyOf(draft) });
      const list = await loadRoles();
      setHistoryVersion(v => v + 1);
      if (pending) pending(list);
      else show(saved.id, list);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const discard = () => {
    if (pending) pending(roles);
    else show(selected, roles);
  };

  // сотрудники роли, и отключённые тоже: сервер переводит всех. Список сотрудников мог устареть — берём большее
  const holders = target =>
    Math.max(target.users || 0, (users || []).filter(user => String(user.role_id) === String(target.id)).length);

  const remove = async moveTo => {
    setBusy(true);
    try {
      await api('/roles/' + role.id + (moveTo ? `?move_to=${moveTo}` : ''), { method: 'DELETE' });
      setMoveDialog(null);
      const list = await loadRoles();
      if (list[0]) show(list[0].id, list);
      if (moveTo) await onRefresh?.();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const askDelete = () => {
    const count = holders(role);
    if (count) return setMoveDialog({ count, target: '' });
    if (!confirmDelete) return setConfirmDelete(true);
    remove(null);
  };

  const toggle = code =>
    setDraft(d => ({
      ...d,
      rights: d.rights.includes(code) ? d.rights.filter(c => c !== code) : [...d.rights, code],
    }));
  const has = code => !!draft?.rights.includes(code);

  const rows = ACTION_ROWS.filter(row => Object.values(row.cells).some(code => code && shown.has(code)));
  const groups = CHIP_GROUPS.map(group => ({ ...group, codes: group.codes.filter(code => shown.has(code)) })).filter(
    group => group.codes.length,
  );
  // куда перевести сотрудников удаляемой роли: не через границу гостя (гостей — на гостевую, сотрудников — на обычную)
  // и только роли, которые мне можно назначить
  const moveTargets = roles.filter(r => r.id !== role?.id && roleMoveAllowed(role, r) && mayAssignRole(auth, r));

  return (
    <div className="settings-body roles-settings">
      <div className="settings-section-heading">
        <div>
          <h2>{t('Роли')}</h2>
          <p>{t('Права сотрудника задаёт его роль. Поправили роль — права поменялись у всех, у кого она стоит.')}</p>
        </div>
      </div>
      <div className="roles-layout">
        <div className="roles-list">
          <ul aria-label={t('Список ролей')}>
            {roles.map(r => (
              <li key={r.id} className={'roles-item' + (r.id === selected ? ' active' : '')}>
                {/* своя же карточка ничего не меняет: правки остаются, «Правки не сохранены» не нужно */}
                <button
                  aria-current={r.id === selected || undefined}
                  onClick={() => r.id !== selected && guarded(list => show(r.id, list))}
                >
                  <span className="roles-item-name">
                    <strong>{r.name}</strong>
                    {r.kind === 'owner' && <span className="roles-badge">{t('основная')}</span>}
                    {r.kind === 'guest' && <span className="roles-badge">{t('гость')}</span>}
                  </span>
                  <small>{roleSummary(r)}</small>
                </button>
              </li>
            ))}
          </ul>
          <button className="btn" disabled={busy} onClick={() => selected !== NEW && guarded(list => show(NEW, list))}>
            + {t('Новая роль')}
          </button>
        </div>
        {draft && (
          <section className="settings-card roles-editor" aria-label={t('Правка роли')}>
            <header className="roles-editor-head">
              <input
                className="field roles-name"
                aria-label={t('Название роли')}
                placeholder={t('Название роли')}
                value={draft.name}
                maxLength={80}
                autoFocus={selected === NEW}
                disabled={!editable}
                onChange={event => setDraft(d => ({ ...d, name: event.target.value }))}
              />
              {pending ? (
                <div className="roles-editor-actions" role="alert">
                  <span className="roles-unsaved">{t('Правки не сохранены')}</span>
                  <button className="btn" disabled={busy} onClick={discard}>
                    {t('Отменить правки')}
                  </button>
                  <button className="btn btn-primary" disabled={busy || !draft.name.trim()} onClick={save}>
                    {t('Сохранить')}
                  </button>
                </div>
              ) : (
                <div className="roles-editor-actions">
                  {role && (
                    <button className="btn" disabled={busy} onClick={() => guarded(() => copy(role))}>
                      {t('Копировать')}
                    </button>
                  )}
                  {role && editable && !role.builtin && (
                    <button className="btn btn-danger" disabled={busy} onClick={askDelete}>
                      {confirmDelete ? t('Точно удалить?') : t('Удалить')}
                    </button>
                  )}
                  {editable && (
                    <button
                      className="btn btn-primary"
                      disabled={busy || !changed || !draft.name.trim()}
                      onClick={save}
                    >
                      {t('Сохранить')}
                    </button>
                  )}
                </div>
              )}
            </header>
            {!editable && (
              <p className="roles-readonly">
                {role?.kind === 'owner'
                  ? t('Роль администратора не меняется. Нужна похожая — сделайте копию.')
                  : t('Эта роль шире вашей или это ваша роль: её можно только посмотреть или скопировать.')}
              </p>
            )}
            {kind !== 'guest' && (
              <div className="roles-scope">
                <span id="roles-deal-scope">{t('Видит сделки')}</span>
                <div className="btn-group" role="group" aria-labelledby="roles-deal-scope">
                  {DEAL_SCOPES.map(([value, label]) => (
                    <button
                      key={value}
                      className={'btn' + (draft.deal_scope === value ? ' active' : '')}
                      aria-pressed={draft.deal_scope === value}
                      disabled={!editable}
                      onClick={() => setDraft(d => ({ ...d, deal_scope: value }))}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="roles-scope">
              <span id="roles-pipeline-scope">{t('Воронки')}</span>
              {kind === 'guest' ? (
                // гость видит все сделки только назначенных воронок
                <span className="roles-scope-text">{t('Только назначенные')}</span>
              ) : (
                <div className="btn-group" role="group" aria-labelledby="roles-pipeline-scope">
                  {PIPELINE_SCOPES.map(([value, label]) => (
                    <button
                      key={value}
                      className={'btn' + (draft.pipeline_scope === value ? ' active' : '')}
                      aria-pressed={draft.pipeline_scope === value}
                      disabled={!editable}
                      onClick={() => setDraft(d => ({ ...d, pipeline_scope: value }))}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {rows.length > 0 && (
              <div className="roles-block">
                <h3>{t('Действия')}</h3>
                <div className="roles-table-wrap">
                  <table className="roles-actions">
                    <thead>
                      <tr>
                        <th />
                        {ACTION_COLUMNS.map(([key, label]) => (
                          <th key={key} scope="col">
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map(row => (
                        <tr key={row.label}>
                          <th scope="row">{row.label}</th>
                          {ACTION_COLUMNS.map(([key, label]) => {
                            const code = row.cells[key];
                            return (
                              <td key={key}>
                                {code && shown.has(code) ? (
                                  <input
                                    type="checkbox"
                                    className="check"
                                    aria-label={`${row.label}: ${label.toLocaleLowerCase()}`}
                                    checked={has(code)}
                                    disabled={!editable}
                                    onChange={() => toggle(code)}
                                  />
                                ) : (
                                  <span aria-hidden="true">—</span>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            {groups.map(group => (
              <div className="roles-block" key={group.title}>
                <h3>{group.title}</h3>
                <div className="roles-chips" role="group" aria-label={group.title}>
                  {group.codes.map(code => (
                    <button
                      key={code}
                      className={'btn btn-sm' + (has(code) ? ' btn-success' : '')}
                      aria-pressed={has(code)}
                      disabled={!editable}
                      onClick={() => toggle(code)}
                    >
                      {short.get(code) || code}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            {role && (
              <div className="roles-block">
                <h3>{t('История роли')}</h3>
                {history.length ? (
                  <ul className="roles-history">
                    {history.map(row => (
                      <li key={row.id}>
                        <small>
                          {journalDay(row.created_at)} {journalTime(row.created_at)}
                          {row.author_name ? ` · ${row.author_name}` : ''}
                        </small>
                        <span>{row.text}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="roles-history-empty">{t('Изменений пока нет')}</p>
                )}
              </div>
            )}
          </section>
        )}
      </div>
      {moveDialog && role && (
        <div
          className="entity-field-backdrop"
          onMouseDown={event => {
            if (event.target === event.currentTarget && !busy) setMoveDialog(null);
          }}
        >
          <form
            className="entity-field-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('Удалить роль «{0}»', { 0: role.name })}
            onSubmit={event => {
              event.preventDefault();
              if (moveDialog.target) remove(moveDialog.target);
            }}
          >
            <h2>{t('Удалить роль «{0}»', { 0: role.name })}</h2>
            <p>
              {t('Перевести {0} {1} на роль:', {
                0: moveDialog.count,
                1: tn(moveDialog.count, 'сотрудника', 'сотрудников', 'сотрудников'),
              })}
            </p>
            <Select
              className="field"
              aria-label={t('Новая роль сотрудников')}
              value={moveDialog.target}
              required
              onChange={event => setMoveDialog(d => ({ ...d, target: event.target.value }))}
            >
              <option value="">{t('Выберите роль')}</option>
              {moveTargets.map(r => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
            <footer>
              <button type="button" onClick={() => setMoveDialog(null)} disabled={busy}>
                {t('Отмена')}
              </button>
              <button className="btn btn-danger" disabled={busy || !moveDialog.target}>
                {t('Удалить и перевести')}
              </button>
            </footer>
          </form>
        </div>
      )}
    </div>
  );
}
