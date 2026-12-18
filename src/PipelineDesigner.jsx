import { quiet } from './quiet.js';
import { t as tr } from './i18n.js';
import React, { useEffect, useEffectEvent, useState } from 'react';
import PipelinePicker from './PipelinePicker.jsx';
import LossReasonsEditor from './LossReasonsEditor.jsx';
import { Back, Grip, Add, Close, Done, FileUpload, Note, Delete, Paint } from './icons.jsx';
import ColorPicker from './ColorPicker.jsx';

const stageColors = [
  '#fffeb2',
  '#ffdc7f',
  '#c1e0ff',
  '#98cbff',
  '#deff81',
  '#87f2c0',
  '#f9deff',
  '#ccc8f9',
  '#ffc8c8',
  '#ebffb1',
];
import './pipeline-designer.css';
import { appPath } from './app-base.js';
import { TriggerCards, TriggerDrawer } from './StageTriggers.jsx';
import Select from './Select.jsx';
import { can } from './access.js';

// цвет этапа: толстая цветная линия под названием; при наведении — рамка, кисть и подсказка,
// по щелчку — палитра. Не администратору линия просто показывает цвет
function StageColor({ stage, api, canEdit, onSaved, onError }) {
  const [open, setOpen] = useState(false);
  if (!canEdit) return <div className="designer-lane-color" style={{ background: stage.color }} />;
  return (
    <div className="designer-lane-color-wrap">
      <button
        type="button"
        className="designer-lane-color is-editable has-tip tip-below"
        data-tip={tr('Цвет этапа — нажмите, чтобы сменить')}
        aria-label={tr('Цвет этапа {0}', { 0: stage.name })}
        style={{ background: stage.color }}
        onClick={() => setOpen(v => !v)}
      >
        <Paint size="xs" />
      </button>
      {open && (
        <ColorPicker
          api={api}
          title={tr('Цвет этапа «{0}»', { 0: stage.name })}
          value={stage.color}
          className="designer-color-picker"
          onClose={() => setOpen(false)}
          onPick={async color => {
            setOpen(false);
            try {
              await api('/stages/' + stage.id, { method: 'PATCH', body: { name: stage.name, color } });
              await onSaved();
            } catch (error) {
              onError(error);
            }
          }}
        />
      )}
    </div>
  );
}

export default function PipelineDesigner({
  auth,
  pipeline,
  pipelines,
  pipelineGroups,
  pipelineFavorites,
  stages,
  revision = 0,
  api,
  onError,
  onBack,
  onSelectPipeline,
  onEditPipeline,
  onEditStage,
  onAddStage,
  onRefresh,
}) {
  const [triggers, setTriggers] = useState([]),
    [editing, setEditing] = useState(null),
    [users, setUsers] = useState([]),
    [saving, setSaving] = useState(false);
  const [forms, setForms] = useState([]),
    [creatingForm, setCreatingForm] = useState(false),
    [formTitle, setFormTitle] = useState(tr('Форма заявки'));
  const [addingAt, setAddingAt] = useState(null),
    [newStageName, setNewStageName] = useState(''),
    [removing, setRemoving] = useState(null),
    [moveTo, setMoveTo] = useState('');
  const current = pipelines.find(({ id }) => id === pipeline);
  // этапы, порядок, цвета, триггеры, причины отказа и удаление воронки — маршруты settings.pipelines
  const canEditPipelines = can(auth, 'settings.pipelines');
  // удалить воронку — здесь, в настройках; сервер удаляет
  // только пустую: без сделок, заявок и форм, иначе подскажет отправить в архив
  const [deleting, setDeleting] = useState(false);
  const deletePipeline = async () => {
    setSaving(true);
    try {
      await api('/pipelines/' + pipeline, { method: 'DELETE' });
      setDeleting(false);
      await onRefresh?.();
      onBack();
    } catch (err) {
      setDeleting(false);
      onError(err);
    } finally {
      setSaving(false);
    }
  };
  const isActive = stage => stage.kind === 'active';
  const active = stages.filter(isActive);
  const terminal = stages.filter(stage => !isActive(stage));
  // сколько сделок на этапах и из каких источников — считает сервер по всей воронке
  const [counts, setCounts] = useState({ stages: {}, sources: [] });
  useEffect(() => {
    if (!pipeline) return;
    let live = true;
    Promise.all([api(`/deals/board?pipeline_id=${pipeline}&per=0`), api(`/deals/facets?pipeline_id=${pipeline}`)])
      .then(([board, facets]) => {
        if (live)
          setCounts({
            stages: Object.fromEntries(board.stages.map(item => [item.id, item.count])),
            sources: facets.sourceCounts,
          });
      })
      .catch(quiet('числа сделок в настройке воронки'));
    return () => {
      live = false;
    };
  }, [api, pipeline, revision]);
  const sources = counts.sources,
    onStage = id => counts.stages[id] || 0;
  const reportError = useEffectEvent(error => onError(error));
  // триггеры перечитываются и после правки этапов: у удалённого этапа их больше нет
  useEffect(() => {
    if (!pipeline) return;
    api('/pipelines/' + pipeline + '/triggers')
      .then(setTriggers)
      .catch(error => reportError(error));
  }, [api, pipeline, stages]);
  useEffect(() => {
    api('/users').then(setUsers).catch(quiet('сотрудники в настройке воронки'));
  }, [api]);
  useEffect(() => {
    if (!pipeline) return;
    api('/pipelines/' + pipeline + '/forms')
      .then(setForms)
      .catch(error => reportError(error));
  }, [api, pipeline]);
  const reorder = async (from, to) => {
    if (from === to || to < 0 || to >= active.length) return;
    const ids = active.map(s => s.id);
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved);
    try {
      await api('/pipelines/' + pipeline + '/stage-order', { method: 'PUT', body: { ids } });
      await onRefresh(pipeline);
    } catch (err) {
      onError(err);
    }
  };
  const insertStage = async e => {
    e.preventDefault();
    if (!newStageName.trim() || saving) return;
    setSaving(true);
    try {
      await api('/stages', {
        method: 'POST',
        body: {
          pipeline_id: pipeline,
          name: newStageName.trim(),
          position: addingAt,
          color: stageColors[(stages.length + addingAt) % stageColors.length],
        },
      });
      setAddingAt(null);
      setNewStageName('');
      await onRefresh(pipeline);
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };
  const askRemove = stage => {
    const count = onStage(stage.id);
    setRemoving({ stage, count });
    setMoveTo(String(active.find(s => s.id !== stage.id)?.id || ''));
  };
  const removeStage = async () => {
    setSaving(true);
    try {
      await api('/stages/' + removing.stage.id + (removing.count ? '?move_to=' + moveTo : ''), { method: 'DELETE' });
      setRemoving(null);
      await onRefresh(pipeline);
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };
  // название этапа: с правом — кнопка правки этапа (PATCH /api/stages/:id), без права — просто подпись
  const stageName = stage =>
    canEditPipelines ? (
      <button onClick={() => onEditStage(stage)}>{stage.name.toUpperCase()}</button>
    ) : (
      <span>{stage.name.toUpperCase()}</span>
    );
  const gap = index =>
    canEditPipelines && (
      <div className="designer-gap" key={'gap' + index}>
        <button
          title={tr('Добавить этап сюда')}
          aria-label={tr('Добавить этап сюда')}
          onClick={() => {
            setAddingAt(index);
            setNewStageName('');
          }}
        >
          <Add size="sm" />
        </button>
        {addingAt === index && (
          <form className="designer-gap-form" onSubmit={insertStage}>
            <input
              className="field"
              autoFocus
              placeholder={tr('Название этапа')}
              required
              value={newStageName}
              maxLength={120}
              onChange={e => setNewStageName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape') setAddingAt(null);
              }}
            />
            <div>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {tr('Добавить')}
              </button>
              <button type="button" onClick={() => setAddingAt(null)}>
                {tr('Отмена')}
              </button>
            </div>
          </form>
        )}
      </div>
    );
  const createForm = async e => {
    e.preventDefault();
    setSaving(true);
    try {
      await api('/pipelines/' + pipeline + '/forms', { method: 'POST', body: { title: formTitle } });
      setForms(await api('/pipelines/' + pipeline + '/forms'));
      setCreatingForm(false);
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };
  const toggleForm = async form => {
    try {
      await api('/forms/' + form.id, { method: 'PATCH', body: { title: form.title, active: !form.active } });
      setForms(await api('/pipelines/' + pipeline + '/forms'));
    } catch (err) {
      onError(err);
    }
  };
  return (
    <div className="pipeline-designer">
      <header className="designer-toolbar">
        <div className="designer-title designer-title-picker">
          <PipelinePicker
            withArchived
            pipelines={pipelines}
            pipelineGroups={pipelineGroups}
            favorites={pipelineFavorites}
            pipeline={pipeline}
            onSelect={id => onSelectPipeline(id)}
          />
        </div>
        <button className="designer-back" onClick={onBack}>
          <Back size="sm" /> {tr('НАЗАД')}
        </button>
        {/* переименование, порядок, новые этапы и правка этапа — маршруты с правом settings.pipelines */}
        {canEditPipelines && (
          <>
            <button className="designer-edit-name" onClick={() => onEditPipeline(current)}>
              <Note size="sm" /> {tr('ПЕРЕИМЕНОВАТЬ')}
            </button>
            <button className="designer-edit-name" onClick={() => setDeleting(true)}>
              <Delete size="sm" /> {tr('УДАЛИТЬ')}
            </button>
          </>
        )}
      </header>
      <div className="designer-content">
        <aside className="designer-sources">
          <h2>{tr('ИСТОЧНИКИ СДЕЛОК')}</h2>
          <div className="designer-source-note">
            <Note size="lg" />
            <div>
              <b>{tr('Ручное добавление')}</b>
              <small>{tr('Сделки, созданные в today CRM')}</small>
            </div>
          </div>
          <div className="designer-source-note">
            <FileUpload size="lg" />
            <div>
              <b>{tr('Импорт CSV')}</b>
              <small>{tr('Загрузка сделок из файла')}</small>
            </div>
          </div>
          <div className="designer-forms-head">
            <h3>{tr('ВЕБ-ФОРМЫ')}</h3>
            {canEditPipelines && (
              <button onClick={() => setCreatingForm(true)}>
                <Add size="sm" /> {tr('Добавить')}
              </button>
            )}
          </div>
          {forms.map(form => (
            <div className="designer-form-card" key={form.id}>
              <div>
                <b>{form.title}</b>
                {canEditPipelines ? (
                  <button onClick={() => toggleForm(form)}>{form.active ? tr('Активна') : tr('Выключена')}</button>
                ) : (
                  <span>{form.active ? tr('Активна') : tr('Выключена')}</span>
                )}
              </div>
              <a href={appPath('/forms/' + form.token)} target="_blank" rel="noreferrer">
                {window.location.origin}
                {appPath('/forms/' + form.token)}
              </a>
            </div>
          ))}
          {!forms.length && <p>{tr('Создайте форму, чтобы заявки с сайта попадали во «Входящие».')}</p>}
          <h3>{tr('ИСТОЧНИКИ В ВОРОНКЕ')}</h3>
          {sources.length ? (
            sources.map(([source, count]) => (
              <div className="designer-source" key={source}>
                <span>{source}</span>
                <b>{count}</b>
              </div>
            ))
          ) : (
            <p>{tr('Добавьте сделку, чтобы увидеть источники')}</p>
          )}
        </aside>
        <div className="designer-grid-wrap">
          <div className="designer-grid">
            <div className="designer-lane unassigned">
              <div className="designer-lane-head">
                <span>{tr('ВХОДЯЩИЕ')}</span>
              </div>
              <div className="designer-lane-desc">{tr('Новые заявки можно распределять по рабочим этапам.')}</div>
              <div className="designer-empty-cell">
                {tr('Автоматизация для этого этапа появится вместе с подключением каналов.')}
              </div>
            </div>
            {active.map((stage, index) => {
              return (
                <React.Fragment key={stage.id}>
                  {gap(index)}
                  <div
                    className="designer-lane"
                    draggable={canEditPipelines}
                    onDragStart={e => {
                      e.dataTransfer.setData('text/plain', String(stage.id));
                    }}
                    onDragOver={e => e.preventDefault()}
                    onDrop={e => {
                      e.preventDefault();
                      const from = active.findIndex(s => s.id === Number(e.dataTransfer.getData('text/plain')));
                      if (from >= 0) reorder(from, index);
                    }}
                  >
                    <div className="designer-lane-head">
                      {canEditPipelines && <Grip size="sm" />}
                      {stageName(stage)}
                      {canEditPipelines && (
                        <div className="designer-stage-actions">
                          <button
                            title={tr('Переместить влево')}
                            disabled={index === 0}
                            onClick={() => reorder(index, index - 1)}
                          >
                            <Back size="xs" />
                          </button>
                          <button
                            title={tr('Переместить вправо')}
                            disabled={index === active.length - 1}
                            onClick={() => reorder(index, index + 1)}
                          >
                            <Back size="xs" style={{ transform: 'rotate(180deg)' }} />
                          </button>
                          <button
                            className="designer-stage-delete btn btn-icon btn-sm"
                            title={tr('Удалить этап')}
                            aria-label={tr('Удалить этап {0}', { 0: stage.name })}
                            onClick={() => askRemove(stage)}
                          >
                            <Delete size="sm" />
                          </button>
                        </div>
                      )}
                    </div>
                    <StageColor
                      stage={stage}
                      api={api}
                      canEdit={canEditPipelines}
                      onSaved={() => onRefresh(pipeline)}
                      onError={onError}
                    />
                    <div className="designer-lane-desc">
                      {onStage(stage.id)} {tr('сделок на этапе')}
                    </div>
                    <TriggerCards
                      stage={stage}
                      triggers={triggers.filter(t => t.stage_id === stage.id)}
                      users={users}
                      stages={active}
                      canEdit={canEditPipelines}
                      onOpen={(st, t) => setEditing({ stage: st, trigger: t })}
                      onAdd={st => setEditing({ stage: st, trigger: null })}
                    />
                  </div>
                </React.Fragment>
              );
            })}
            {gap(active.length)}
            {terminal.map(stage => (
              <div className="designer-lane terminal" key={stage.id}>
                <div className="designer-lane-head">
                  <Done size="sm" />
                  {stageName(stage)}
                </div>
                <StageColor
                  stage={stage}
                  api={api}
                  canEdit={canEditPipelines}
                  onSaved={() => onRefresh(pipeline)}
                  onError={onError}
                />
                <div className="designer-lane-desc">
                  {onStage(stage.id)} {tr('сделок')}
                </div>
                {stage.kind === 'lost' && canEditPipelines && (
                  <div className="designer-lane-reasons">
                    <h4>{tr('ПРИЧИНЫ ОТКАЗА')}</h4>
                    <p>{tr('Общие для всех воронок. Без причины сделку сюда не перевести.')}</p>
                    <LossReasonsEditor api={api} onError={onError} compact />
                  </div>
                )}
              </div>
            ))}
            {canEditPipelines && (
              <div className="designer-add-lane">
                <button onClick={onAddStage}>
                  <Add size="md" /> {tr('ДОБАВИТЬ ЭТАП')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
      {editing && (
        <TriggerDrawer
          stage={editing.stage}
          trigger={editing.trigger}
          users={users}
          stages={active}
          dealsOnStage={onStage(editing.stage.id)}
          api={api}
          onError={onError}
          onClose={() => setEditing(null)}
          onSaved={saved => {
            setTriggers(list => [...list.filter(t => t.id !== saved.id), saved]);
            setEditing(null);
          }}
          onDeleted={id => {
            setTriggers(list => list.filter(t => t.id !== id));
            setEditing(null);
          }}
        />
      )}
      {deleting && (
        <div
          className="designer-drawer-backdrop"
          onMouseDown={e => {
            if (e.target === e.currentTarget) setDeleting(false);
          }}
        >
          <div className="designer-drawer">
            <header>
              <h2>{tr('Удалить воронку «{0}»?', { 0: current?.name || '' })}</h2>
              <button aria-label={tr('Отмена')} onClick={() => setDeleting(false)}>
                <Close size="md" />
              </button>
            </header>
            <p>
              {tr(
                'Удалить можно только пустую воронку: без сделок, заявок и форм. Если в ней есть сделки, отправьте её в архив в меню «Сделки».',
              )}
            </p>
            <div className="designer-drawer-actions">
              <button className="btn btn-danger" onClick={deletePipeline} disabled={saving}>
                {tr('Удалить воронку')}
              </button>
              <button className="btn btn-primary" onClick={() => setDeleting(false)}>
                {tr('Отмена')}
              </button>
            </div>
          </div>
        </div>
      )}
      {removing && (
        <div
          className="designer-drawer-backdrop"
          onMouseDown={e => {
            if (e.target === e.currentTarget) setRemoving(null);
          }}
        >
          <div className="designer-drawer">
            <header>
              <h2>
                {tr('Удалить этап «')}
                {removing.stage.name}»?
              </h2>
              <button onClick={() => setRemoving(null)}>
                <Close size="md" />
              </button>
            </header>
            {removing.count ? (
              <>
                <p>
                  {tr('На этапе')} {removing.count}{' '}
                  {tr('сделок. Куда их перенести? Переход попадёт в историю каждой сделки.')}
                </p>
                <label>
                  {tr('Перенести в этап')}
                  <Select className="field" value={moveTo} onChange={e => setMoveTo(e.target.value)}>
                    {active
                      .filter(s => s.id !== removing.stage.id)
                      .map(s => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                  </Select>
                </label>
              </>
            ) : (
              <p>{tr('Сделок на этапе нет. Триггеры этапа тоже удалятся.')}</p>
            )}
            <div className="designer-drawer-actions">
              <button
                className="designer-remove btn btn-icon btn-sm"
                onClick={removeStage}
                disabled={saving || (removing.count > 0 && !moveTo)}
              >
                {tr('Удалить этап')}
              </button>
              <button className="btn btn-primary" onClick={() => setRemoving(null)}>
                {tr('Отмена')}
              </button>
            </div>
          </div>
        </div>
      )}
      {creatingForm && (
        <div
          className="designer-drawer-backdrop"
          onMouseDown={e => {
            if (e.target === e.currentTarget) setCreatingForm(false);
          }}
        >
          <div className="designer-drawer">
            <header>
              <h2>{tr('Новая веб-форма')}</h2>
              <button onClick={() => setCreatingForm(false)}>
                <Close size="md" />
              </button>
            </header>
            <p>{tr('Публичная ссылка примет заявку и добавит её во «Входящие» этой воронки.')}</p>
            <form onSubmit={createForm}>
              <label>
                {tr('Название формы')}
                <input
                  className="field required-hint"
                  value={formTitle}
                  onChange={e => setFormTitle(e.target.value)}
                  maxLength={120}
                  required
                  autoFocus
                />
              </label>
              <div className="designer-drawer-actions">
                <button className="btn btn-primary" disabled={saving}>
                  {tr('СОЗДАТЬ ФОРМУ')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
