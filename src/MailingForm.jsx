import { useEffect, useState } from 'react';
import { accountStatus } from './access.js';
import { t } from './i18n.js';

export const accountKey = row => row.integration_id + ':' + (row.channel || row.code);
export const accountLabel = row => [row.name, row.title, accountStatus(row)].filter(Boolean).join(' · ');
const empty = { name: '', text: '', pause_sec: 60, start_time: '10:00', end_time: '20:00' };

export default function MailingForm({ api, accounts, users, initial, busy, onSave, onCancel, onError }) {
  const [values, setValues] = useState(() =>
    initial
      ? { ...initial, ...JSON.parse(initial.filters), account: accountKey(initial) }
      : { ...empty, account: accountKey(accounts[0]) },
  );
  const [pipelines, setPipelines] = useState([]);
  const [stages, setStages] = useState([]);
  useEffect(() => {
    let live = true;
    api('/pipelines')
      .then(rows => live && setPipelines(rows))
      .catch(error => live && onError?.(error));
    return () => {
      live = false;
    };
  }, [api, onError]);
  useEffect(() => {
    if (!values.pipeline_id) return;
    let live = true;
    api('/stages?pipeline_id=' + values.pipeline_id)
      .then(rows => live && setStages(rows))
      .catch(error => live && onError?.(error));
    return () => {
      live = false;
    };
  }, [api, values.pipeline_id, onError]);
  const field = key => ({
    className: 'field',
    value: values[key] ?? '',
    onChange: event => {
      const value = event.target.value;
      if (key === 'pipeline_id') setStages([]);
      setValues({ ...values, [key]: value, ...(key === 'pipeline_id' && { stage_id: '' }) });
    },
  });
  const account = accounts.find(a => accountKey(a) === values.account);
  const submit = event => {
    event.preventDefault();
    const filters = {};
    for (const key of ['owner_id', 'pipeline_id', 'stage_id', 'min_days', 'max_days']) {
      if (values[key] != null && values[key] !== '') filters[key] = Number(values[key]);
    }
    if (values.tag?.trim()) filters.tag = values.tag.trim();
    const { name, text, pause_sec, start_time, end_time } = values;
    onSave({
      name,
      text,
      pause_sec: Number(pause_sec),
      start_time,
      end_time,
      filters,
      integration_id: account.integration_id,
      channel: account.code,
    });
  };
  return (
    <form className="mailing-panel" onSubmit={submit}>
      <h3>{initial ? t('Изменить черновик') : t('Новая рассылка')}</h3>
      <p className="mailing-hint">
        {t(
          'Рассылка уйдёт только тем, кто уже писал этому аккаунту. За массовые сообщения незнакомым людям Telegram блокирует аккаунты.',
        )}
      </p>
      <div className="mailing-grid">
        <label>
          {t('Название')}
          <input {...field('name')} required maxLength={120} autoFocus />
        </label>
        <label>
          {t('Аккаунт мессенджера')}
          <select {...field('account')} required>
            {!account && <option value="">{t('Выберите аккаунт')}</option>}
            {accounts.map(a => (
              <option key={accountKey(a)} value={accountKey(a)}>
                {accountLabel(a)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        {t('Текст сообщения')}
        <textarea {...field('text')} rows={4} maxLength={4096} required />
      </label>
      <small>
        {t('В черновике {имя} заменится именем контакта, {менеджер} — вашим именем, {сделка} — названием сделки.')}
      </small>
      <h3>{t('Получатели')}</h3>
      <div className="mailing-grid">
        <label>
          {t('Воронка')}
          <select {...field('pipeline_id')}>
            <option value="">{t('Все воронки')}</option>
            {pipelines.map(p => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('Этап')}
          <select {...field('stage_id')} disabled={!values.pipeline_id}>
            <option value="">{t('Все этапы')}</option>
            {stages.map(s => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('Ответственный')}
          <select {...field('owner_id')}>
            <option value="">{t('Все')}</option>
            {users.map(u => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('Тег сделки')}
          <input {...field('tag')} maxLength={120} />
        </label>
        <label>
          {t('Дней с последнего сообщения, от')}
          <input {...field('min_days')} type="number" min="0" max="36500" />
        </label>
        <label>
          {t('Дней с последнего сообщения, до')}
          <input {...field('max_days')} type="number" min={values.min_days || 0} max="36500" />
        </label>
      </div>
      <h3>{t('Время отправки по Москве')}</h3>
      <div className="mailing-grid">
        <label>
          {t('С')}
          <input {...field('start_time')} type="time" required />
        </label>
        <label>
          {t('До')}
          <input {...field('end_time')} type="time" required />
        </label>
        <label>
          {t('Пауза, секунд')}
          <input {...field('pause_sec')} type="number" min="20" max="86400" required />
        </label>
        <small>{t('К каждой паузе добавится до 10 секунд. За сутки клиент получит не больше одной рассылки.')}</small>
      </div>
      <div className="mailing-actions">
        <button
          className="btn btn-primary"
          type="submit"
          disabled={busy || !account || !values.name.trim() || !values.text.trim()}
        >
          {t('Сохранить и проверить получателей')}
        </button>
        <button className="btn" type="button" disabled={busy} onClick={onCancel}>
          {t('Отмена')}
        </button>
      </div>
    </form>
  );
}
