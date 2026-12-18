// today CRM: окна создания и правки — сделка, задача, контакт, компания, пользователь, воронка, этап, поле
// (вынесены из main.jsx)
import { t as tr } from './i18n.js';
import { useEffect, useEffectEvent, useState } from 'react';
import { Close } from './icons.jsx';
import NewDealForm from './NewDealForm.jsx';
import TaskComposer from './TaskComposer.jsx';
import CustomFieldEditor from './CustomFieldEditor.jsx';
import { activeReasonNames, useLossReasons } from './loss-reasons.js';
import Select from './Select.jsx';
import { api } from './api.js';
import {
  accessTermText,
  assignable,
  can,
  mayManageUserAuth,
  mayPlaceInGroupAuth,
  roleDescription,
  userRoleChoices,
} from './access.js';
import { ACCESS_CHOICES, accessBody } from './invite-form.js';
import DateField from './DateField.jsx';
import { toKey } from './floating-panel.js';
import { journalDay, journalTime } from './journal-date.js';
import './user-editor.css';
import Pick from './ReportPick.jsx';
import { pickState } from './pick-select.js';
import RecordPicker from './RecordPicker.jsx';
import PhoneInput from './PhoneInput.jsx';
import MoneyInput from './MoneyInput.jsx';
import EmailInput from './EmailInput.jsx';
import { validEmail, validEmailList } from './phone-mask.js';
import { ONE_OF_HINT, checkRequired } from './required.js';
import { dealNumberName } from './deal-number.js';
import { DuplicateHint } from './DuplicateHint.jsx';

function localInput(value) {
  const moment = new Date(value);
  const local = new Date(moment.getTime() - moment.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}
function today() {
  return localInput(Date.now());
}

export default function Modal({
  type,
  initial,
  stages,
  users,
  groups,
  currentUser,
  pipeline,
  onClose,
  onOpenEntity,
  onSave,
  onChanged,
  onError,
}) {
  const reasonNames = activeReasonNames(useLossReasons(api));
  const defaults = {
    name: '',
    title: '',
    price: 0,
    stage_id: initial?.stage_id || stages[0]?.id,
    owner_id: initial?.owner_id || currentUser.id,
    company_id: '',
    contact_id: '',
    pipeline_id: pipeline,
    source: '',
    tags: '',
    description: '',
    loss_reason: '',
    due_at: today(),
    duration_minutes: 30,
    all_day: false,
    task_type: 'Связаться',
    color: '#bcd3f6',
    entity_type: 'deal',
    field_type: 'text',
  };
  const [form, setForm] = useState({
    ...defaults,
    ...initial,
    ...(type === 'task' && initial?.due_at ? { due_at: localInput(initial.due_at) } : {}),
  });
  const [busy, setBusy] = useState(false),
    [checkEmail, setCheckEmail] = useState(false),
    [contactTried, setContactTried] = useState(false);
  const set = (key, val) => setForm(f => ({ ...f, [key]: val }));
  const title = {
    deal: initial?.id ? tr('Изменить сделку') : tr('Новая сделка'),
    task: initial?.id ? tr('Изменить задачу') : tr('Новая задача'),
    contact: initial?.id ? tr('Изменить контакт') : tr('Новый контакт'),
    company: initial?.id ? tr('Изменить компанию') : tr('Новая компания'),
    user: initial?.id ? tr('Изменить сотрудника') : tr('Новый сотрудник'),
    pipeline: initial?.id ? tr('Изменить воронку') : tr('Новая воронка'),
    stage: initial?.id ? tr('Изменить этап') : tr('Новый этап'),
    customField: initial?.id ? tr('Изменить поле') : tr('Новое поле'),
  }[type];
  const submit = async e => {
    e.preventDefault();
    // новый контакт: обязательно хотя бы одно поле — имя, фамилия, телефон, почта, компания,
    // должность; пусто всё — подсвечиваем группу полей после нажатия «Сохранить»
    if (type === 'contact' && !initial?.id) {
      const filled = ['first_name', 'last_name', 'phone', 'work_phone', 'email', 'company_id', 'position'].some(key =>
        String(form[key] ?? '').trim(),
      );
      if (!filled) {
        setContactTried(true);
        return checkRequired(e.currentTarget);
      }
    } else if (!checkRequired(e.currentTarget)) return; // обязательные списки (причина отказа и т. п.)
    // почту с ошибкой не сохраняем
    if (
      type === 'contact' &&
      (!validEmail(form.email) || !validEmail(form.email2 || '') || !validEmailList(form.email3 || ''))
    )
      return setCheckEmail(true);
    setBusy(true);
    const data = { ...form };
    // контакт: имя и фамилия уходят отдельно, «Имя Фамилия» сервер собирает сам
    if (type === 'contact') {
      data.first_name = String(form.first_name ?? '').trim();
      data.last_name = String(form.last_name ?? '').trim();
      delete data.name;
    }
    if (type === 'deal') {
      data.price = Number(data.price) || 0;
      data.stage_id = Number(data.stage_id);
      data.owner_id = Number(data.owner_id) || null;
      data.company_id = Number(data.company_id) || null;
      data.contact_id = Number(data.contact_id) || null;
    }
    if (type === 'task') {
      data.owner_id = Number(data.owner_id) || null;
      data.deal_id = Number(data.deal_id) || null;
      data.contact_id = Number(data.contact_id) || null;
      data.company_id = Number(data.company_id) || null;
      if (data.due_at) {
        const due = new Date(data.due_at);
        if (data.all_day) due.setHours(23, 59, 0, 0);
        data.due_at = due.toISOString();
      } else data.due_at = null;
      data.duration_minutes = data.all_day ? 0 : Number(data.duration_minutes) || 0;
      data.all_day = !!data.all_day;
    }
    if (type === 'contact') data.company_id = Number(data.company_id) || null;
    if (type === 'stage') data.pipeline_id = Number(data.pipeline_id);
    await onSave(data);
    setBusy(false);
  };
  const field = (label, key, props = {}) => (
    <label key={key}>
      {label}
      <input
        className={'field' + (props.required ? ' required-hint' : '')}
        value={form[key] ?? ''}
        onChange={e => set(key, e.target.value)}
        {...props}
      />
    </label>
  );
  const select = (label, key, opts, extra = {}) => (
    <label key={key}>
      {label}
      <Select
        className="field"
        {...extra}
        value={form[key] ?? ''}
        onChange={e =>
          setForm(current =>
            type === 'task' && ['deal_id', 'contact_id', 'company_id'].includes(key) && e.target.value
              ? { ...current, deal_id: '', contact_id: '', company_id: '', [key]: e.target.value }
              : { ...current, [key]: e.target.value },
          )
        }
      >
        {opts.map(([v, t]) => (
          <option value={v} key={v} disabled={extra.required && v === ''}>
            {t}
          </option>
        ))}
      </Select>
    </label>
  );
  // контакт и компания — поиск по всей базе на сервере; текущее имя берём из самой записи
  const [pickedNames, setPickedNames] = useState({
    contact_id: initial?.contact_name || '',
    company_id: initial?.company_name || '',
  });
  const picker = (label, key, kind) => (
    <label key={key}>
      {label}
      <RecordPicker
        field
        kind={kind}
        label={label}
        value={form[key] ?? ''}
        display={pickedNames[key]}
        onChange={(id, item) => {
          set(key, id);
          setPickedNames(current => ({ ...current, [key]: item?.name || '' }));
        }}
      />
    </label>
  );
  if (type === 'task')
    return <TaskComposer initial={initial} users={users} currentUser={currentUser} onClose={onClose} onSave={onSave} />;
  if (type === 'deal' && !initial?.id)
    return (
      <NewDealForm
        stages={stages}
        users={users}
        currentUser={currentUser}
        onClose={onClose}
        onSave={onSave}
        onOpenEntity={onOpenEntity}
      />
    );
  if (type === 'customField') return <CustomFieldEditor initial={initial} onClose={onClose} onSave={onSave} />;
  if (type === 'user')
    return (
      <UserEditor
        initial={initial}
        groups={groups}
        currentUser={currentUser}
        onClose={onClose}
        onSave={onSave}
        onChanged={onChanged}
        onError={onError}
      />
    );
  return (
    <div
      className="modal-backdrop"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal">
        <div className="modal-head">
          <h2>{title}</h2>
          <button onClick={onClose}>
            <Close size="md" />
          </button>
        </div>
        <form onSubmit={submit} className="modal-form">
          {type === 'deal' && (
            <>
              {field(tr('Название сделки'), 'name', {
                autoFocus: true,
                placeholder: initial?.id ? dealNumberName(initial.id) : tr('Название сделки'),
              })}
              {select(
                tr('Этап'),
                'stage_id',
                stages.map(s => [s.id, s.name]),
              )}
              {stages.find(stage => stage.id === Number(form.stage_id))?.kind === 'lost' &&
                select(
                  tr('Причина отказа — обязательно'),
                  'loss_reason',
                  [['', tr('Выберите причину')], ...reasonNames.map(reason => [reason, reason])],
                  { required: true },
                )}
              <label>
                {tr('Бюджет')}
                <MoneyInput aria-label={tr('Бюджет')} value={form.price} onChange={value => set('price', value)} />
              </label>
              {select(
                tr('Ответственный'),
                'owner_id',
                assignable(users, form.owner_id).map(u => [u.id, u.name]),
              )}
              {picker(tr('Контакт'), 'contact_id', 'contact')}
              {picker(tr('Компания'), 'company_id', 'company')}
              {field(tr('Источник'), 'source', { placeholder: tr('Сайт, рекомендация, outreach…') })}
              {field(tr('Теги'), 'tags', { placeholder: tr('Через запятую') })}
              <label>
                {tr('Описание')}
                <textarea
                  className="field"
                  value={form.description || ''}
                  onChange={e => set('description', e.target.value)}
                />
              </label>
            </>
          )}
          {type === 'contact' && (
            <>
              {/* имя и фамилия — два поля и в базе */}
              {field(tr('Имя'), 'first_name', { autoFocus: true, 'data-one-of': 'contact' })}
              {field(tr('Фамилия'), 'last_name', { 'data-one-of': 'contact' })}
              {picker(tr('Компания'), 'company_id', 'company')}
              {select(
                tr('Ответственный'),
                'owner_id',
                assignable(users, form.owner_id).map(u => [u.id, u.name]),
              )}
              {field(tr('Должность'), 'position')}
              <label>
                {tr('Мобильный')}
                <PhoneInput
                  data-one-of={initial?.id ? undefined : 'contact'}
                  value={form.phone || ''}
                  onChange={value => set('phone', value)}
                />
              </label>
              <label>
                {tr('Рабочий')}
                <PhoneInput
                  ext
                  data-one-of={initial?.id ? undefined : 'contact'}
                  value={form.work_phone || ''}
                  onChange={value => set('work_phone', value)}
                />
              </label>
              <label>
                Email
                <EmailInput
                  data-one-of={initial?.id ? undefined : 'contact'}
                  value={form.email || ''}
                  showError={checkEmail}
                  onChange={value => set('email', value)}
                />
              </label>
              <label>
                {tr('Почта 2')}
                <EmailInput value={form.email2 || ''} showError={checkEmail} onChange={value => set('email2', value)} />
              </label>
              <label>
                {tr('Почта 3')}
                <EmailInput
                  list
                  value={form.email3 || ''}
                  showError={checkEmail}
                  onChange={value => set('email3', value)}
                />
              </label>
              {contactTried &&
                !['first_name', 'last_name', 'phone', 'work_phone', 'email', 'company_id', 'position'].some(key =>
                  String(form[key] ?? '').trim(),
                ) && (
                  <p className="one-of-hint" role="alert">
                    {ONE_OF_HINT}
                  </p>
                )}
              {!initial?.id && (
                <DuplicateHint api={api} kind="contact" form={form} onOpen={id => onOpenEntity('contact', id)} />
              )}
              {field(tr('Теги'), 'tags', { placeholder: tr('Через запятую') })}
              <label>
                {tr('Примечание')}
                <textarea className="field" value={form.notes || ''} onChange={e => set('notes', e.target.value)} />
              </label>
            </>
          )}
          {type === 'company' && (
            <>
              {field(tr('Название компании'), 'name', { required: true, autoFocus: true })}
              {select(
                tr('Ответственный'),
                'owner_id',
                assignable(users, form.owner_id).map(u => [u.id, u.name]),
              )}
              {field(tr('Сайт'), 'website')}
              {field(tr('Адрес'), 'address')}
              {field('Телефон', 'phone')}
              {field('Email', 'email', { type: 'email' })}
              {field(tr('Почта 2'), 'email2', { type: 'email' })}
              {field(tr('Почта 3'), 'email3')}
              {!initial?.id && (
                <DuplicateHint api={api} kind="company" form={form} onOpen={id => onOpenEntity('company', id)} />
              )}
              {field(tr('Теги'), 'tags', { placeholder: tr('Через запятую') })}
              <label>
                {tr('Примечание')}
                <textarea className="field" value={form.notes || ''} onChange={e => set('notes', e.target.value)} />
              </label>
            </>
          )}
          {type === 'pipeline' && field(tr('Название воронки'), 'name', { required: true, autoFocus: true })}
          {type === 'customField' && (
            <>
              {!initial?.id &&
                select(tr('Раздел'), 'entity_type', [
                  ['deal', tr('Сделка')],
                  ['contact', tr('Контакт')],
                  ['company', tr('Компания')],
                ])}
              {field(tr('Название поля'), 'name', { required: true, autoFocus: true })}
              {!initial?.id &&
                select(tr('Тип'), 'field_type', [
                  ['text', tr('Текст')],
                  ['number', tr('Число')],
                  ['date', tr('Дата')],
                  ['url', tr('Ссылка')],
                ])}
            </>
          )}
          {type === 'stage' && (
            <>
              {field(tr('Название этапа'), 'name', { required: true, autoFocus: true })}
              {field(tr('Цвет'), 'color', { type: 'color' })}
            </>
          )}
          <div className="modal-actions">
            <button type="button" onClick={onClose}>
              {tr('Отмена')}
            </button>
            <button className="btn btn-primary" disabled={busy}>
              {tr('Сохранить')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// новый пароль сотруднику: администратор вводит и передаёт сам, все входы сотрудника завершаются
function ResetPassword({ userId }) {
  const [password, setPassword] = useState(''),
    [state, setState] = useState('');
  const submit = async () => {
    if (password.length < 10) return setState(tr('Пароль — от 10 знаков'));
    setState(tr('Сохраняем…'));
    try {
      await api(`/users/${userId}/password`, { method: 'POST', body: { password } });
      setPassword('');
      setState(tr('Пароль изменён. Сотрудник войдёт заново с новым паролем'));
    } catch (error) {
      setState(error.message);
    }
  };
  return (
    <div className="user-password-reset">
      <label>
        {tr('Новый пароль')}
        <input
          className="field"
          type="password"
          autoComplete="new-password"
          minLength={10}
          value={password}
          onChange={event => {
            setPassword(event.target.value);
            setState('');
          }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              submit();
            }
          }}
          placeholder={tr('Не менее 10 символов')}
        />
      </label>
      <button type="button" className="btn" disabled={!password} onClick={submit}>
        {tr('Задать пароль')}
      </button>
      {state && (
        <p className="user-password-state" role="status">
          {state}
        </p>
      )}
    </div>
  );
}

// окно сотрудника: роль с подписью, что она даёт, отдел, воронки (у роли на назначенных),
// «Отключить» / «Включить», история прав. У гостя: роли — только гостевые, воронки
// обязательны, «Доступ до» — новый срок кнопками, нынешний подписью. Можно ли менять сотрудника, решает сервер
// (mayManageUser); окно по зеркалу
// mayManageUserAuth показывает чужого сотрудника только для чтения
function UserEditor({ initial, groups, currentUser, onClose, onSave, onChanged, onError }) {
  const auth = currentUser;
  const isNew = !initial?.id;
  const [form, setForm] = useState({
    name: initial?.name || '',
    email: initial?.email || '',
    password: '',
    role_id: initial?.role_id || '',
    // кадровик своего отдела ставит нового сотрудника только в свой отдел (mayPlaceInGroup)
    group_id: initial?.group_id || (isNew && !mayPlaceInGroupAuth(auth, null) ? auth?.group_id || '' : ''),
  });
  const [roles, setRoles] = useState(null);
  // назначенные воронки сотрудника (номера строками) и воронки, которые видит тот, кто правит (/api/pipelines)
  const [pipeIds, setPipeIds] = useState(() => (initial?.pipeline_ids || []).map(String));
  const [pipelines, setPipelines] = useState([]);
  // новый срок гостя: '' — не менять, иначе ключ ACCESS_CHOICES; для «Дата» — день ГГГГ-ММ-ДД
  const [term, setTerm] = useState('');
  const [termDate, setTermDate] = useState('');
  const [history, setHistory] = useState([]);
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const [keysNote, setKeysNote] = useState('');
  const set = (key, value) => setForm(current => Object.assign({}, current, { [key]: value }));
  const reportError = useEffectEvent(error => onError?.(error));
  // нового заводит тот, кому открыта кнопка «Добавить» (settings.users); пока роли не загружены — только чтение
  const editable = roles !== null && (isNew || mayManageUserAuth(auth, initial, roles));
  // роли загружены: новому сотруднику по умолчанию готовый «Менеджер» (по заготовке, имя могли поменять), иначе
  // первая обычная из тех, что я назначаю
  const rolesLoaded = useEffectEvent(list => {
    setRoles(list);
    const choices = userRoleChoices(auth, list, initial);
    setForm(current =>
      current.role_id
        ? current
        : {
            ...current,
            role_id: (choices.find(r => r.builtin === 'manager') || choices.find(r => r.kind === 'staff'))?.id || '',
          },
    );
  });
  useEffect(() => {
    let live = true;
    api('/roles')
      .then(list => live && rolesLoaded(list))
      .catch(reportError);
    api('/pipelines')
      .then(list => live && setPipelines(list))
      .catch(reportError);
    return () => {
      live = false;
    };
  }, []);
  // история прав сотрудника: последние 20 строк, новые сверху. Сервер отдаёт её тому, кто сотрудника правит
  const userId = initial?.id;
  useEffect(() => {
    if (!userId || !editable) return;
    let live = true;
    api(`/access-history?type=user&id=${userId}`)
      .then(rows => live && setHistory(rows))
      .catch(error => live && reportError(error));
    return () => {
      live = false;
    };
  }, [userId, editable]);
  const role = (roles || []).find(r => String(r.id) === String(form.role_id));
  // гость: роль гостевая (сменить её можно только на гостевую)
  const guest = role?.kind === 'guest' || initial?.role_kind === 'guest';
  // поле «Воронки» — у роли на назначенных воронках
  const assigned = role?.pipeline_scope === 'assigned';
  // выбор в ReportPick: [] — все, ['∅'] — ни одной; в состоянии — явный список номеров
  const pipeOptions = pipelines.map(p => [String(p.id), p.name]),
    pipeKeys = pipeOptions.map(([id]) => id);
  const pipeSelected = !pipeIds.length
    ? ['∅']
    : pipeKeys.length && pipeKeys.every(id => pipeIds.includes(id))
      ? []
      : pipeIds;
  const pickPipes = next => {
    const state = pickState(pipeKeys, next);
    setPipeIds(state.all ? pipeKeys : state.none ? [] : state.picked);
  };
  // роли, которые я назначаю (у гостя — гостевые); нынешняя роль остаётся в списке, даже если её назначить нельзя
  const listed = userRoleChoices(auth, roles, initial);
  // отделы, куда я ставлю сотрудника (mayPlaceInGroup); нынешний остаётся в списке
  const placeable = id => mayPlaceInGroupAuth(auth, id) || String(id ?? '') === String(initial?.group_id ?? '');
  const submit = async event => {
    event.preventDefault();
    if (!editable) return;
    // у гостя хотя бы одна воронка и срок, если его меняют, выбран целиком (у «Дата» — день); сервер проверит то же
    if (guest && !pipeIds.length) return onError?.(new Error(tr('Выберите воронки гостя')));
    const access = guest && term ? accessBody(term, termDate) : undefined;
    if (access === null) return onError?.(new Error(tr('Проверьте срок доступа')));
    setBusy(true);
    try {
      const common = {
        name: form.name,
        email: form.email,
        role_id: Number(form.role_id),
        group_id: Number(form.group_id) || null,
        ...(assigned ? { pipeline_ids: pipeIds.map(Number) } : {}),
        ...(access ? { access_until: access } : {}),
      };
      await onSave(isNew ? { ...common, password: form.password } : common);
    } finally {
      setBusy(false);
    }
  };
  const toggle = async enable => {
    setBusy(true);
    try {
      await api(`/users/${initial.id}/${enable ? 'enable' : 'disable'}`, { method: 'POST' });
      await onChanged?.();
    } catch (error) {
      setConfirmOff(false);
      onError?.(error);
    } finally {
      setBusy(false);
    }
  };
  // личные ключи сотрудника одной кнопкой: с подтверждением и итогом числом
  const revokeKeys = async () => {
    if (!window.confirm(tr('Отозвать все личные ключи сотрудника?'))) return;
    setBusy(true);
    try {
      const { revoked } = await api(`/users/${initial.id}/revoke-keys`, { method: 'POST' });
      setKeysNote(tr('Отозвано ключей: {0}', { 0: revoked }));
    } catch (error) {
      onError?.(error);
    } finally {
      setBusy(false);
    }
  };
  const pipeNames = pipelines
    .filter(p => pipeIds.includes(String(p.id)))
    .map(p => p.name)
    .join(', ');
  return (
    <div
      className="modal-backdrop user-editor-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside className="user-editor">
        <form onSubmit={submit}>
          <header className="user-editor-top">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              {editable || roles === null ? tr('Отменить') : tr('Закрыть')}
            </button>
            {(editable || roles === null) && (
              <button className="btn btn-primary" disabled={busy || !editable}>
                {busy ? tr('Сохраняем…') : tr('Сохранить')}
              </button>
            )}
          </header>
          <div className="user-editor-scroll">
            <section className="user-editor-card user-editor-profile">
              <div className="user-editor-avatar">{(form.name || '?').trim().slice(0, 1).toUpperCase()}</div>
              <div className="user-editor-fields">
                {roles !== null && !editable && (
                  <p className="user-editor-note">{tr('Только просмотр: у вас нет прав менять этого сотрудника')}</p>
                )}
                <label>
                  {tr('Имя')}
                  <input
                    className="field required-hint"
                    required
                    disabled={!editable}
                    maxLength={120}
                    value={form.name}
                    onChange={event => set('name', event.target.value)}
                  />
                </label>
                <label>
                  Email
                  <input
                    className="field required-hint"
                    required
                    disabled={!editable}
                    type="email"
                    maxLength={254}
                    value={form.email}
                    onChange={event => set('email', event.target.value)}
                  />
                </label>
                <label>
                  {tr('Отдел')}
                  <Select
                    className="field"
                    aria-label={tr('Отдел')}
                    disabled={!editable}
                    value={form.group_id}
                    onChange={event => set('group_id', event.target.value)}
                  >
                    {placeable(null) && <option value="">{tr('Без отдела')}</option>}
                    {groups
                      .filter(group => placeable(group.id))
                      .map(group => (
                        <option key={group.id} value={group.id}>
                          {group.name}
                        </option>
                      ))}
                  </Select>
                </label>
                <div className="user-editor-row">
                  <span>{tr('Роль')}</span>
                  <div className="user-editor-role">
                    <Select
                      className="field"
                      aria-label={tr('Роль')}
                      disabled={!editable}
                      value={form.role_id}
                      onChange={event => set('role_id', event.target.value)}
                    >
                      {listed.map(r => (
                        <option key={r.id} value={r.id}>
                          {r.name}
                        </option>
                      ))}
                    </Select>
                    {role && <p className="user-editor-role-summary">{roleDescription(role)}</p>}
                  </div>
                </div>
                {assigned && (
                  <div className="user-editor-row">
                    {tr('Воронки')}
                    {editable ? (
                      <Pick
                        label={tr('Воронки')}
                        allLabel={tr('все')}
                        items={pipeOptions}
                        selected={pipeSelected}
                        onChange={pickPipes}
                      />
                    ) : (
                      <span>{pipeNames || '—'}</span>
                    )}
                  </div>
                )}
                {guest && !isNew && (
                  <div className="user-editor-row">
                    <span>{tr('Доступ до')}</span>
                    <div className="user-editor-role">
                      {editable && (
                        <span className="user-editor-term btn-group" role="group" aria-label={tr('Доступ до')}>
                          {ACCESS_CHOICES.map(([key, label]) => (
                            <button
                              key={key}
                              type="button"
                              className={'btn' + (term === key ? ' active' : '')}
                              aria-pressed={term === key}
                              onClick={() => setTerm(current => (current === key ? '' : key))}
                            >
                              {label}
                            </button>
                          ))}
                        </span>
                      )}
                      {editable && term === 'date' && (
                        <DateField
                          value={termDate}
                          min={toKey(new Date(Date.now() + 86400000))}
                          ariaLabel={tr('Дата')}
                          onChange={setTermDate}
                        />
                      )}
                      <p className="user-editor-role-summary">
                        {tr('сейчас: {0}', { 0: accessTermText(initial.access_until) })}
                      </p>
                    </div>
                  </div>
                )}
                {isNew && (
                  <label>
                    {tr('Пароль')}
                    <input
                      className="field required-hint"
                      required
                      type="password"
                      minLength={10}
                      value={form.password}
                      onChange={event => set('password', event.target.value)}
                      placeholder={tr('Не менее 10 символов')}
                    />
                  </label>
                )}
                {!isNew && editable && <ResetPassword userId={initial.id} />}
              </div>
            </section>
            {!isNew && editable && String(initial.id) !== String(auth?.id) && (
              <section className="user-editor-card user-editor-access">
                {initial.disabled_at ? (
                  <button type="button" className="btn" disabled={busy} onClick={() => toggle(true)}>
                    {tr('Включить')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={confirmOff ? 'btn btn-danger' : 'btn'}
                    disabled={busy}
                    onClick={() => (confirmOff ? toggle(false) : setConfirmOff(true))}
                  >
                    {confirmOff ? tr('Точно отключить?') : tr('Отключить')}
                  </button>
                )}
                <p>{tr('Вход и сессии закрываются сразу, сделки и история остаются. Включить можно обратно.')}</p>
                {can(auth, 'settings.users') && (
                  <>
                    <button type="button" className="btn" disabled={busy} onClick={revokeKeys}>
                      {tr('Отозвать личные ключи')}
                    </button>
                    <p>
                      {keysNote ||
                        tr('Ключи API и MCP сотрудника перестанут работать. Общие ключи интеграций не затрагиваются.')}
                    </p>
                  </>
                )}
              </section>
            )}
            {!isNew && editable && (
              <section className="user-editor-card user-editor-history">
                <h3>{tr('История')}</h3>
                {history.length ? (
                  <ul aria-label={tr('История')}>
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
                  <p>{tr('Изменений пока нет')}</p>
                )}
              </section>
            )}
          </div>
        </form>
      </aside>
    </div>
  );
}
