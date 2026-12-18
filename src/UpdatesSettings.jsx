import { t, intlLocale } from './i18n.js';
import { useCallback, useEffect, useState } from 'react';
import { DonateBlock } from './Donate.jsx';

// today CRM: «Обновления». Администратор видит свою версию и новую из ленты
// выпусков, читает, что изменилось, и ставит её кнопкой «Обновить». Ставит версию контейнер-обновлятор: копия базы,
// новый образ с проверкой подписи (или, для установки из git, сборка по тегу выпуска), перезапуск, проверка, откат. Рядом с новой версией — блок поддержки проекта.

const STEP_LABEL = {
  backup: 'Копия базы и файлов',
  download: 'Скачивание новой версии',
  verify: 'Проверка подписи',
  // режим git (сборка из клона по тегу выпуска)
  fetch: 'Скачивание новой версии',
  'verify-tag': 'Проверка версии выпуска',
  build: 'Сборка новой версии',
  switch: 'Перезапуск CRM',
  check: 'Проверка, что CRM работает',
};
const when = iso => (iso ? new Date(iso).toLocaleString(intlLocale()) : '');

export default function UpdatesSettings({ api, onError }) {
  const [data, setData] = useState(null),
    [busy, setBusy] = useState(false),
    [confirm, setConfirm] = useState(false);
  const load = useCallback(
    (force = false) => api('/updates' + (force ? '/check' : ''), force ? { method: 'POST' } : undefined).then(setData),
    [api],
  );
  useEffect(() => {
    load().catch(onError);
  }, [load, onError]);
  const status = data?.updater?.status;
  const running = !!data?.updater?.pending || status?.state === 'running';
  // пока идёт обновление — смотрим ход раз в 3 секунды; CRM перезапускается, и пара ответов может не прийти
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => load().catch(() => {}), 3000);
    return () => clearInterval(timer);
  }, [running, load]);
  const act = async fn => {
    setBusy(true);
    try {
      await fn();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  if (!data) return <div className="settings-body">{t('Загружаем…')}</div>;
  const { current, latest, available, updater } = data;
  const install = () =>
    act(async () => {
      setConfirm(false);
      await api('/updates/install', { method: 'POST', body: { version: latest.version } });
      await load();
    });
  return (
    <div className="settings-body">
      <section className="settings-card general-card updates-card">
        <div className="settings-card-title">
          <div>
            <h2>{t('Обновления')}</h2>
            <p>{t('Новые версии today CRM бесплатны. Перед обновлением CRM сама делает копию базы.')}</p>
          </div>
        </div>
        <div className="settings-form-row">
          <span>{t('Установлена')}</span>
          <span className="settings-readonly">
            {current.version}
            {current.commit && <small className="updates-commit"> · {current.commit}</small>}
          </span>
        </div>
        {!data.feed && (
          <div className="settings-form-row">
            <span>{t('Новые версии')}</span>
            <span className="settings-readonly">{t('Проверка обновлений на этом сервере выключена.')}</span>
          </div>
        )}
        {data.feed && (
          <div className="settings-form-row">
            <span>{t('Новые версии')}</span>
            <span className="settings-readonly">
              {data.error
                ? t('Не удалось проверить: {0}', { 0: data.error })
                : available
                  ? t('Доступна версия {0}', { 0: latest.version })
                  : t('У вас последняя версия')}
              {data.checked_at && <small className="updates-checked"> · {when(data.checked_at)}</small>}
            </span>
          </div>
        )}
        {data.feed && !running && (
          <div className="settings-save">
            <button className="btn" disabled={busy} onClick={() => act(() => load(true))}>
              {busy ? t('Проверяем…') : t('Проверить обновления')}
            </button>
          </div>
        )}
      </section>

      {available && (
        <section className="settings-card general-card updates-card" aria-label={t('Новая версия')}>
          <div className="settings-card-title">
            <div>
              <h2>{t('today CRM {0}', { 0: latest.version })}</h2>
              {latest.published_at && <p>{t('Выпущена {0}', { 0: when(latest.published_at) })}</p>}
            </div>
          </div>
          {latest.notes && <div className="updates-notes">{latest.notes}</div>}
          {latest.url && (
            <div className="settings-form-row">
              <span>{t('Подробнее')}</span>
              <a href={latest.url} target="_blank" rel="noopener noreferrer">
                {t('Выпуск на GitHub')}
              </a>
            </div>
          )}
          {!updater.enabled && (
            <p className="updates-hint">
              {t('На этом сервере новую версию ставит администратор сервера. Как включить кнопку — docs/UPDATES.md.')}
            </p>
          )}
          {updater.enabled && !updater.alive && !running && (
            <p className="updates-hint">{t('Обновлятор не отвечает. Проверьте на сервере сервис updater.')}</p>
          )}
          {updater.enabled && updater.alive && !running && (
            <div className="settings-save">
              {confirm ? (
                <>
                  <span className="updates-confirm">{t('CRM перезапустится, это займёт около минуты.')}</span>
                  <button className="btn btn-primary" disabled={busy} onClick={install}>
                    {t('Да, обновить')}
                  </button>
                  <button className="btn btn-ghost" onClick={() => setConfirm(false)}>
                    {t('Отмена')}
                  </button>
                </>
              ) : (
                <button className="btn btn-primary" disabled={busy} onClick={() => setConfirm(true)}>
                  {t('Обновить до {0}', { 0: latest.version })}
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {status && (running || status.version !== current.version || status.state !== 'done') && (
        <section className="settings-card general-card updates-card" aria-live="polite">
          <div className="settings-card-title">
            <div>
              <h2>
                {running
                  ? t('Идёт обновление до {0}', { 0: status.version })
                  : status.state === 'done'
                    ? t('Обновлено до {0}', { 0: status.version })
                    : status.state === 'rolled-back'
                      ? t('Обновление отменено, вернули прежнюю версию')
                      : t('Обновление не удалось')}
              </h2>
              {!running && status.message && <p>{status.message}</p>}
            </div>
          </div>
          <ol className="updates-steps">
            {status.steps.map(step => (
              <li key={step.name} className={step.ok === true ? 'is-ok' : step.ok === false ? 'is-fail' : 'is-now'}>
                {t(STEP_LABEL[step.name] || step.name)}
              </li>
            ))}
          </ol>
          {status.state === 'done' && (
            <div className="settings-save">
              <button className="btn btn-primary" onClick={() => window.location.reload()}>
                {t('Обновить страницу')}
              </button>
            </div>
          )}
        </section>
      )}

      {(available || status?.state === 'done') && <DonateBlock compact />}
    </div>
  );
}
