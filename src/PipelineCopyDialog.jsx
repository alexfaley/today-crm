import { t, intlLocale } from './i18n.js';
import { useEffect, useState } from 'react';
import { Close } from './icons.jsx';
import Select from './Select.jsx';
import { ownerChoices } from './access.js';
import { quiet } from './quiet.js';

const fmtCount = value => new Intl.NumberFormat(intlLocale()).format(Number(value) || 0);
const NAME_MAX = 120;
// предел копии воронки — как у сервера (COPY_MAX в server/deal-copy.js): больше — сервер ответит 400 тем же текстом
const COPY_MAX = 10000;

// «Копировать» воронку: новая воронка с теми же этапами и копии всех её сделок на первом
// рабочем этапе. Название копии и ответственный копий — здесь: один сотрудник на все или «как в исходной».
// Галочка «Открыть копию тем же сотрудникам» назначает копию тем, кому назначена исходная; до нажатия окно говорит,
// кто из ответственных копий её не увидит (роль с «только назначенными воронками», GET …/copy-preview).
// Грузится отдельным файлом (src/screens.jsx): окно открывается редко, главному файлу оно не нужно.
// Копирование большой воронки занимает время: кнопка ждёт ответа сервера, окно закрывается после него.
export default function PipelineCopyDialog({ pipeline, api, auth, users, onDone, onClose, onError }) {
  const [name, setName] = useState(() => t('{0} (копия)', { 0: pipeline.name }).slice(0, NAME_MAX)),
    [owner, setOwner] = useState('source'),
    [assign, setAssign] = useState(true),
    [busy, setBusy] = useState(false),
    [info, setInfo] = useState(null);
  // сколько сделок скопируется, на какой этап они встанут и кто из ответственных копию не увидит — до нажатия
  useEffect(() => {
    let alive = true;
    api(`/pipelines/${pipeline.id}/copy-preview?owner_id=${encodeURIComponent(owner)}&assign=${assign ? 1 : 0}`)
      .then(preview => {
        if (alive) setInfo(preview);
      })
      .catch(quiet('предпросмотр копии воронки'));
    return () => {
      alive = false;
    };
  }, [api, pipeline.id, owner, assign]);
  const close = () => !busy && onClose();
  const tooMany = info != null && info.count > COPY_MAX;
  const submit = async event => {
    event.preventDefault();
    if (busy || !name.trim() || tooMany) return;
    setBusy(true);
    try {
      const created = await api(`/pipelines/${pipeline.id}/copy`, {
        method: 'POST',
        body: { name: name.trim(), owner_id: owner === 'source' ? null : Number(owner), assign },
      });
      await onDone(created);
    } catch (error) {
      onError(error);
      setBusy(false);
    }
  };
  const title = t('Копировать воронку «{0}»', { 0: pipeline.name });
  return (
    <div
      className="modal-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <section className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button type="button" aria-label={t('Закрыть')} onClick={close}>
            <Close size="md" />
          </button>
        </div>
        <form className="modal-form" onSubmit={submit}>
          <label>
            {t('Название копии')}
            <input
              className="field required-hint"
              required
              autoFocus
              maxLength={NAME_MAX}
              value={name}
              onChange={event => setName(event.target.value)}
            />
          </label>
          <label>
            {t('Ответственный за сделки')}
            <Select
              className="field"
              aria-label={t('Ответственный за сделки')}
              value={owner}
              onChange={event => setOwner(event.target.value)}
            >
              <option value="source">{t('Как в исходной')}</option>
              {ownerChoices(auth, users).map(user => (
                <option key={user.id} value={String(user.id)}>
                  {user.name}
                </option>
              ))}
            </Select>
          </label>
          <label className="check-label">
            <input
              className="check"
              type="checkbox"
              checked={assign}
              onChange={event => setAssign(event.target.checked)}
            />
            {t('Открыть копию тем же сотрудникам, что исходную')}
          </label>
          {info?.hidden?.length > 0 && (
            <p className="modal-warning" role="alert">
              {t(
                'Не увидят свои сделки в копии: {0}. У их роли только назначенные воронки: назначьте им копию в «Сотрудниках».',
                {
                  0: info.hidden.map(user => user.name).join(', '),
                },
              )}
            </p>
          )}
          {tooMany && (
            <p role="alert">
              {t(
                'Сделок в воронке: {0}. Копия воронки берёт не больше {1}: создайте воронку и скопируйте сделки частями через «Копировать в»',
                { 0: fmtCount(info.count), 1: fmtCount(COPY_MAX) },
              )}
            </p>
          )}
          <p>
            {info
              ? t('Скопируются этапы и сделки: {0}. Все сделки встанут на первый этап «{1}».', {
                  0: fmtCount(info.count),
                  1: info.stage,
                })
              : t('Скопируются этапы и все сделки. Все сделки встанут на первый этап.')}{' '}
            {t('Контакты и компании останутся общими. Задачи, примечания и файлы не копируются.')}
          </p>
          <div className="modal-actions">
            <button type="button" onClick={close} disabled={busy}>
              {t('Отмена')}
            </button>
            <button className="btn btn-primary" disabled={busy || !name.trim() || tooMany}>
              {busy ? t('Копируем…') : t('Копировать')}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
