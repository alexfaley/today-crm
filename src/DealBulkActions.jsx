import { money } from './money.js';
import { t, intlLocale } from './i18n.js';
import { useState } from 'react';
import { PickMenu } from './PickMenu.jsx';
import { Reschedule, Edit, Share, Refresh, Tag, Delete, Close, Copy } from './icons.jsx';
import CustomValueInput from './CustomValueInput.jsx';
import DueTimePicker from './DueTimePicker.jsx';
import ImportantToggle from './ImportantToggle.jsx';
import { LossReasonList } from './LossReasonPicker.jsx';
import { taskTypes } from './task-types.js';
import './deal-list.css';
import Select from './Select.jsx';
import { checkRequired } from './required.js';
import { can, mayCopyDeals, ownerChoices } from './access.js';

const fmtCount = value => new Intl.NumberFormat(intlLocale()).format(Number(value) || 0);
const pad = n => String(n).padStart(2, '0');
const dateKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const tomorrow = () => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return dateKey(d);
};
const titles = {
  owner: t('Сменить ответственного'),
  stage: t('Изменить этап'),
  task: t('Добавить задачу'),
  field: t('Изменить поле'),
  tags: t('Редактировать теги'),
  delete: t('Удалить сделки?'),
  copy: t('Копировать сделки'),
};

// all — «выбраны все по фильтру» ({ count, amount, pipelines }): номеров нет, сервер возьмёт сделки по тому же запросу
export default function DealBulkActions({
  selected,
  all = null,
  totalCount,
  onSelectAll,
  onClear,
  onClose,
  active = false,
  api,
  users,
  auth,
  onError,
  onBulk,
}) {
  const [action, setAction] = useState(''),
    [target, setTarget] = useState(''),
    [busy, setBusy] = useState(false);
  const [stageOptions, setStageOptions] = useState([]),
    [lossReason, setLossReason] = useState('');
  // «Копировать в»: любая рабочая воронка и любой её этап; ответственный копий — как в исходной
  // или один сотрудник на все, как у копии воронки
  const [pipelineOptions, setPipelineOptions] = useState([]),
    [copyPipeline, setCopyPipeline] = useState(''),
    [copyOwner, setCopyOwner] = useState('source');
  const [fieldOptions, setFieldOptions] = useState([]),
    [fieldValue, setFieldValue] = useState('');
  const [tagMode, setTagMode] = useState('add'),
    [tags, setTags] = useState('');
  const [taskTitle, setTaskTitle] = useState(''),
    [taskDate, setTaskDate] = useState(tomorrow()),
    [taskTime, setTaskTime] = useState(''),
    [taskType, setTaskType] = useState('Связаться'),
    [taskOwner, setTaskOwner] = useState('deal'),
    [important, setImportant] = useState(false);
  if (!selected.length && !all && !active) return null;
  const count = all ? all.count : selected.length,
    none = !count;
  const ids = all ? null : selected.map(deal => deal.id),
    sum = all ? all.amount : selected.reduce((total, deal) => total + (Number(deal.price) || 0), 0);
  // ответственный и исполнитель — в пределах видимости сделок: свои — я, отдел — сотрудники отдела, все — все
  const ownOnly = auth.deal_scope !== 'all' && auth.deal_scope !== 'group',
    allowedUsers = ownerChoices(auth, users);
  const taskUsers = allowedUsers;
  // этапы воронки для «Копировать в»: по умолчанию первый рабочий
  const loadCopyStages = async pipelineId => {
    const stages = await api('/stages?pipeline_id=' + pipelineId);
    setStageOptions(stages);
    setTarget(String(stages.find(stage => stage.kind === 'active')?.id || stages[0]?.id || ''));
    setLossReason('');
  };
  const choose = async kind => {
    if (kind === 'delete') setLossReason('');
    if (kind === 'copy') {
      try {
        const working = (await api('/pipelines')).filter(pipeline => !pipeline.archived_at);
        if (!working.length) return;
        // по умолчанию — воронка выбранных сделок, если она одна
        const own = new Set(all ? all.pipelines : selected.map(deal => deal.pipeline_id));
        const start = working.find(pipeline => own.size === 1 && own.has(pipeline.id)) || working[0];
        setPipelineOptions(working);
        setCopyPipeline(String(start.id));
        setCopyOwner('source');
        await loadCopyStages(start.id);
      } catch (error) {
        onError(error);
        return;
      }
    }
    if (kind === 'stage') {
      const pipelines = new Set(all ? all.pipelines : selected.map(deal => deal.pipeline_id));
      if (pipelines.size !== 1) {
        onError(new Error(t('Для смены этапа выберите сделки одной воронки')));
        return;
      }
      try {
        const stages = await api('/stages?pipeline_id=' + [...pipelines][0]);
        setStageOptions(stages);
        setTarget(String(stages.find(stage => stage.kind === 'active')?.id || stages[0]?.id || ''));
        setLossReason('');
      } catch (error) {
        onError(error);
        return;
      }
    } else if (kind === 'field') {
      try {
        const fields = await api('/custom-fields?entity_type=deal');
        if (!fields.length) {
          onError(new Error(t('Сначала создайте дополнительное поле сделки в настройках')));
          return;
        }
        setFieldOptions(fields);
        setTarget(String(fields[0].id));
        setFieldValue('');
      } catch (error) {
        onError(error);
        return;
      }
    } else if (kind === 'owner') setTarget(String(ownOnly ? auth.id : allowedUsers[0]?.id || ''));
    else if (kind === 'tags') {
      setTagMode('add');
      setTags('');
    } else if (kind === 'task') {
      setTaskTitle('');
      setTaskDate(tomorrow());
      setTaskTime('');
      setTaskType('Связаться');
      setTaskOwner(ownOnly ? String(auth.id) : 'deal');
      setImportant(false);
    }
    setAction(kind);
  };
  const taskPayload = () => {
    const [y, m, d] = taskDate.split('-').map(Number),
      local = new Date(y, m - 1, d),
      allDay = !taskTime;
    if (allDay) local.setHours(23, 59, 0, 0);
    else {
      const [h, min] = taskTime.split(':').map(Number);
      local.setHours(h, min, 0, 0);
    }
    return {
      title: taskTitle.trim(),
      task_type: taskType,
      due_at: local.toISOString(),
      all_day: allDay,
      duration_minutes: 0,
      important,
      ...(taskOwner === 'deal' ? { owner_mode: 'deal' } : { owner_id: Number(taskOwner) }),
    };
  };
  const apply = async event => {
    // пустой текст задачи — розовая подсказка после нажатия
    if (action === 'task' && !taskTitle.trim()) return checkRequired(event.currentTarget.closest('[role="dialog"]'));
    setBusy(true);
    const payload =
      action === 'owner'
        ? { owner_id: Number(target) }
        : action === 'copy'
          ? {
              stage_id: Number(target),
              loss_reason: lossReason,
              owner_id: copyOwner === 'source' ? null : Number(copyOwner),
            }
          : action === 'stage'
            ? { stage_id: Number(target), loss_reason: lossReason }
            : action === 'task'
              ? taskPayload()
              : action === 'field'
                ? { field_id: Number(target), value: fieldValue }
                : action === 'tags'
                  ? { mode: tagMode, tags }
                  : { loss_reason: lossReason };
    try {
      if (await onBulk(action, ids, payload)) {
        setAction('');
        onClear();
        onClose?.();
      }
    } finally {
      setBusy(false);
    }
  };
  const activeField = fieldOptions.find(({ id }) => id === Number(target));
  const needReason =
    action === 'delete' ||
    (['stage', 'copy'].includes(action) && stageOptions.find(stage => stage.id === Number(target))?.kind === 'lost');
  const disabled =
    busy ||
    (['owner', 'stage', 'field', 'copy'].includes(action) && !target) ||
    (needReason && !lossReason) ||
    (action === 'tags' && tagMode !== 'replace' && !tags.trim());
  return (
    <>
      <div className="tc-bulk-bar" role="toolbar" aria-label={t('Массовые действия со сделками')}>
        <button type="button" disabled={none} onClick={() => choose('owner')}>
          <Refresh size="sm" />
          {t('см. отв.')}
        </button>
        <button type="button" disabled={none} onClick={() => choose('task')}>
          <Reschedule size="sm" />
          {t('доб. задачу')}
        </button>
        <button type="button" disabled={none} onClick={() => choose('stage')}>
          <Share size="sm" />
          {t('изм. этап')}
        </button>
        <button type="button" disabled={none} onClick={() => choose('field')}>
          <Edit size="sm" />
          {t('изм. поле')}
        </button>
        <button
          type="button"
          disabled={none}
          className="tc-bulk-danger btn btn-danger"
          onClick={() => choose('delete')}
        >
          <Delete size="sm" />
          {t('удалить')}
        </button>
        <button type="button" disabled={none} onClick={() => choose('tags')}>
          <Tag size="sm" />
          {t('ред. теги')}
        </button>
        {mayCopyDeals(auth) && (
          <button type="button" disabled={none} onClick={() => choose('copy')}>
            <Copy size="sm" />
            {t('копировать в')}
          </button>
        )}
        <span className="tc-bulk-sum">
          {t('Выбрано')} {fmtCount(count)} {t('на')} {money(sum)}
        </span>
        {onSelectAll && !all && totalCount > count && (
          <button type="button" className="tc-bulk-all" onClick={onSelectAll}>
            {t('выбрать все')} {fmtCount(totalCount)}
          </button>
        )}
        <button
          type="button"
          className="tc-bulk-close"
          onClick={() => {
            setAction('');
            onClear();
            onClose?.();
          }}
        >
          {t('закрыть')}
          <Close size="md" />
        </button>
      </div>
      {action && (
        <div
          className="deal-bulk-backdrop"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setAction('');
          }}
        >
          <section
            className={'deal-bulk-dialog' + (action === 'task' ? ' deal-bulk-task' : '')}
            role="dialog"
            aria-modal="true"
            aria-label={titles[action]}
          >
            <h2>{titles[action]}</h2>
            <p>
              {t('Выбрано сделок:')} {fmtCount(count)}
            </p>
            {action === 'owner' && (
              <label>
                {t('Ответственный')}
                <PickMenu
                  field
                  label={t('Ответственный')}
                  placement="auto"
                  value={String(target)}
                  options={allowedUsers.map(u => ({ value: String(u.id), label: u.name }))}
                  onChange={v => setTarget(String(v))}
                />
              </label>
            )}
            {action === 'copy' && (
              <label>
                {t('Воронка')}
                <Select
                  aria-label={t('Воронка')}
                  value={copyPipeline}
                  onChange={event => {
                    setCopyPipeline(event.target.value);
                    loadCopyStages(event.target.value).catch(onError);
                  }}
                >
                  {pipelineOptions.map(pipeline => (
                    <option value={pipeline.id} key={pipeline.id}>
                      {pipeline.name}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            {(action === 'stage' || action === 'copy') && (
              <>
                <label>
                  {t('Этап')}
                  <Select
                    aria-label={t('Этап')}
                    value={target}
                    onChange={event => {
                      setTarget(event.target.value);
                      setLossReason('');
                    }}
                  >
                    {stageOptions.map(stage => (
                      <option value={stage.id} key={stage.id}>
                        {stage.name}
                      </option>
                    ))}
                  </Select>
                </label>
                {stageOptions.find(stage => stage.id === Number(target))?.kind === 'lost' && (
                  <div className="deal-bulk-reason">
                    <span>{t('Причина отказа — обязательно')}</span>
                    <LossReasonList
                      api={api}
                      canEditReasons={can(auth, 'settings.pipelines')}
                      current={lossReason}
                      onError={onError}
                      onPick={setLossReason}
                    />
                  </div>
                )}
              </>
            )}
            {action === 'task' && (
              <>
                <div className="deal-bulk-task-row">
                  <span>{t('Срок')}</span>
                  <DueTimePicker
                    date={taskDate}
                    time={taskTime}
                    taskType={taskType}
                    onChange={({ date, time }) => {
                      setTaskDate(date);
                      setTaskTime(time);
                    }}
                  />
                </div>
                <label>
                  {t('Кому')}
                  <PickMenu
                    field
                    label={t('Кому задача')}
                    placement="auto"
                    value={String(taskOwner)}
                    options={[
                      ...(!ownOnly ? [{ value: 'deal', label: t('Ответственному за сделку') }] : []),
                      ...taskUsers.map(u => ({ value: String(u.id), label: u.name })),
                    ]}
                    onChange={v => setTaskOwner(String(v))}
                  />
                </label>
                <label>
                  {t('Тип задачи')}
                  <Select
                    aria-label={t('Тип задачи')}
                    value={taskType}
                    onChange={event => setTaskType(event.target.value)}
                  >
                    {taskTypes.map(type => (
                      <option key={type} value={type}>
                        {t(type)}
                      </option>
                    ))}
                  </Select>
                </label>
                <label>
                  {t('Что нужно сделать')}
                  <textarea
                    className="field required-hint"
                    autoFocus
                    required
                    maxLength={500}
                    rows={3}
                    value={taskTitle}
                    onChange={event => setTaskTitle(event.target.value)}
                  />
                </label>
                <div className="deal-bulk-task-row">
                  <ImportantToggle value={important} onChange={setImportant} />
                </div>
              </>
            )}
            {action === 'field' && (
              <>
                <label>
                  {t('Поле')}
                  <Select
                    aria-label={t('Поле')}
                    value={target}
                    onChange={event => {
                      setTarget(event.target.value);
                      setFieldValue('');
                    }}
                  >
                    {fieldOptions.map(field => (
                      <option value={field.id} key={field.id}>
                        {field.name}
                      </option>
                    ))}
                  </Select>
                </label>
                <label>
                  {t('Значение')}
                  <CustomValueInput field={activeField} value={fieldValue} onChange={setFieldValue} autoFocus />
                </label>
              </>
            )}
            {action === 'tags' && (
              <>
                <label>
                  {t('Действие')}
                  <Select
                    aria-label={t('Действие с тегами')}
                    value={tagMode}
                    onChange={event => setTagMode(event.target.value)}
                  >
                    <option value="add">{t('Добавить')}</option>
                    <option value="remove">{t('Убрать')}</option>
                    <option value="replace">{t('Заменить все')}</option>
                  </Select>
                </label>
                <label>
                  {t('Теги через запятую')}
                  <input
                    className="field"
                    autoFocus
                    maxLength={1000}
                    value={tags}
                    onChange={event => setTags(event.target.value)}
                    placeholder={t('Например: горячий, повторный')}
                  />
                </label>
              </>
            )}
            {action === 'copy' && (
              <label>
                {t('Ответственный за копии')}
                <Select
                  aria-label={t('Ответственный за копии')}
                  value={copyOwner}
                  onChange={event => setCopyOwner(event.target.value)}
                >
                  <option value="source">{t('Как в исходной')}</option>
                  {allowedUsers.map(user => (
                    <option key={user.id} value={String(user.id)}>
                      {user.name}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            {action === 'copy' && (
              <p>
                {t('Копии получат те же контакты, компании, поля и теги. Задачи, примечания и файлы не копируются.')}
              </p>
            )}
            {action === 'delete' && (
              <>
                <p>{t('Сделки исчезнут из воронок и отчётов. Их можно восстановить в корзине.')}</p>
                {/* причина закрытия обязательна, как при удалении одной сделки */}
                <div className="deal-bulk-reason">
                  <span>{t('Причина закрытия — обязательно')}</span>
                  <LossReasonList
                    api={api}
                    canEditReasons={can(auth, 'settings.pipelines')}
                    current={lossReason}
                    onError={onError}
                    onPick={setLossReason}
                  />
                </div>
              </>
            )}
            <div className="deal-bulk-actions">
              <button onClick={() => setAction('')} disabled={busy}>
                {t('Отмена')}
              </button>
              <button
                className={'btn ' + (action === 'delete' ? 'btn-danger' : 'btn-primary')}
                onClick={apply}
                disabled={disabled}
              >
                {busy
                  ? t('Сохраняем…')
                  : action === 'delete'
                    ? t('Удалить')
                    : action === 'task'
                      ? t('Поставить {0}', { 0: fmtCount(count) })
                      : action === 'copy'
                        ? t('Копировать')
                        : t('Применить')}
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
