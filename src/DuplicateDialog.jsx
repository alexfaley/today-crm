// today CRM: окно «Такой контакт уже есть» (ответ 409, src/duplicate-ask.js). Видимая найденная запись — с названием
// и кнопкой «Открыть карточку»; невидимая — только ответственный (данные чужой записи сервер не отдаёт).
// Новый контакт, который уже есть: «Создать сделку с этим контактом» — воронка и этап на выбор, галочка «Дописать
// в контакт». В сделке — «Привязать к сделке». Администратору — «Всё равно создать».
// Окно и кнопки — готовые .entity-field-dialog, .btn, .check, PickMenu; здесь только раскладка.
import { t } from './i18n.js';
import { useState } from 'react';
import { PickMenu } from './PickMenu.jsx';
import { useAllStages } from './all-stages.js';
import './duplicate-dialog.css';

const filled = value => String(value ?? '').trim();

// canEnrich — галочка «Дописать в контакт» только тому, кто может править контакты и видит их телефоны (src/access.js)
export default function DuplicateDialog({
  ask,
  api,
  pipelines,
  pipelineId,
  canCreateDeal,
  canEnrich,
  onAnswer,
  onOpen,
  onDeal,
}) {
  const { duplicate: dup, mode = 'new', draft = {} } = ask;
  const contact = dup.kind === 'contact';
  const values = canEnrich && [draft.phone, draft.work_phone, draft.email].some(filled);
  const offerDeal = contact && mode === 'new' && canCreateDeal;
  const [enrich, setEnrich] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  // этапы всех видимых воронок — те же, что у «Все сделки» (запоминаются до перезагрузки страницы)
  const stages = useAllStages(api, offerDeal) || [];
  const active = stages.filter(stage => stage.kind === 'active');
  const pipeOptions = pipelines
    .filter(pipe => active.some(stage => stage.pipeline_id === pipe.id))
    .map(pipe => ({ value: String(pipe.id), label: pipe.name }));
  const [pipe, setPipe] = useState(''),
    [stage, setStage] = useState('');
  const pipeValue = pipeOptions.some(option => option.value === pipe)
    ? pipe
    : pipeOptions.find(option => option.value === String(pipelineId))?.value || pipeOptions[0]?.value || '';
  const stageOptions = active
    .filter(item => String(item.pipeline_id) === pipeValue)
    .map(item => ({ value: String(item.id), label: item.name }));
  const stageValue = stageOptions.some(option => option.value === stage) ? stage : stageOptions[0]?.value || '';
  const close = () => !busy && onAnswer(null);
  const createDeal = async () => {
    if (!stageValue || busy) return;
    setBusy(true);
    setError('');
    try {
      const created = await api('/deals/quick', {
        method: 'POST',
        body: {
          stage_id: Number(stageValue),
          contact_name: [filled(draft.first_name), filled(draft.last_name)].filter(Boolean).join(' '),
          contact_phone: filled(draft.phone),
          contact_work_phone: filled(draft.work_phone),
          contact_email: filled(draft.email),
          link_duplicate: true,
          enrich,
        },
      });
      onDeal(created.id);
    } catch (err) {
      setError(err.message || String(err));
      setBusy(false);
    }
  };
  const reason = t(dup.reason || 'совпадение');
  return (
    <div
      className="entity-field-backdrop dupe-ask-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <section
        className="entity-field-dialog dupe-ask"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dupe-ask-title"
        onKeyDown={event => {
          if (event.key === 'Escape') close();
        }}
      >
        <h2 id="dupe-ask-title">
          {dup.by === 'inn'
            ? t('Компания с таким ИНН уже есть')
            : contact
              ? t('Такой контакт уже есть')
              : t('Такая компания уже есть')}
        </h2>
        {dup.visible ? (
          <p className="dupe-ask-found">
            <span>
              «{dup.name}»: {reason}
            </span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpen(dup.kind, dup.id)}>
              {t('Открыть карточку')}
            </button>
          </p>
        ) : (
          <p>
            {reason}.{' '}
            {dup.owner_name
              ? t('Карточка вам не видна, ответственный — {0}.', { 0: dup.owner_name })
              : t('Карточка вам не видна.')}
          </p>
        )}
        {offerDeal && (
          <div className="dupe-ask-deal">
            <b>{t('Создать сделку с этим контактом')}</b>
            {pipeOptions.length ? (
              <div className="dupe-ask-pair">
                <div className="modal-pick">
                  <span>{t('Воронка')}</span>
                  <PickMenu
                    field
                    label={t('Воронка')}
                    placement="auto"
                    value={pipeValue}
                    options={pipeOptions}
                    onChange={next => {
                      setPipe(next);
                      setStage('');
                    }}
                  />
                </div>
                <div className="modal-pick">
                  <span>{t('Этап')}</span>
                  <PickMenu
                    field
                    label={t('Этап')}
                    placement="auto"
                    value={stageValue}
                    options={stageOptions}
                    onChange={setStage}
                  />
                </div>
              </div>
            ) : (
              <small>{t('Загружаем воронки…')}</small>
            )}
          </div>
        )}
        {contact && (offerDeal || mode === 'link') && values && (
          <label className="dupe-ask-enrich">
            <input className="check" type="checkbox" checked={enrich} onChange={e => setEnrich(e.target.checked)} />
            {t('Дописать в контакт новый телефон и почту')}
          </label>
        )}
        {error && (
          <p className="dupe-ask-error" role="alert">
            {error}
          </p>
        )}
        <footer>
          <button type="button" onClick={close} disabled={busy}>
            {t('Отмена')}
          </button>
          {dup.force && (
            <button type="button" className="btn" disabled={busy} onClick={() => onAnswer({ force_duplicate: true })}>
              {mode === 'edit' ? t('Всё равно сохранить') : t('Всё равно создать')}
            </button>
          )}
          {mode === 'link' && (
            <button
              type="button"
              className="btn btn-primary"
              autoFocus
              disabled={busy}
              onClick={() => onAnswer({ link_duplicate: true, enrich })}
            >
              {t('Привязать к сделке')}
            </button>
          )}
          {offerDeal && (
            <button
              type="button"
              className="btn btn-primary"
              autoFocus
              disabled={busy || !stageValue}
              onClick={createDeal}
            >
              {busy ? t('Создаём…') : t('Создать сделку')}
            </button>
          )}
        </footer>
      </section>
    </div>
  );
}
