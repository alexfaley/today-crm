import { useEffect, useState } from 'react';
import { apiPage } from './api.js';
import { t } from './i18n.js';
import MailingForm, { accountKey, accountLabel } from './MailingForm.jsx';
import './mailings.css';

const states = {
  draft: t('Черновик'),
  running: t('Идёт'),
  paused: t('Приостановлена'),
  done: t('Завершена'),
  stopped: t('Остановлена'),
};
const reasons = {
  hours: t('Ждём начала отправки по Москве'),
  limit: t('Дневной лимит исчерпан. Продолжим завтра.'),
  errors: t('Пять ошибок доставки подряд'),
  access: t('Нет доступа к аккаунту или рассылкам'),
  pending: t('Ждём подтверждения доставки'),
  timeout: t('Мостик не подтвердил отправку за 30 минут'),
  reauth: t('Нужен повторный вход'),
  offline: t('Нет связи'),
};
const statuses = {
  waiting: t('В очереди'),
  pending: t('Отправляется'),
  sent: t('Отправлено'),
  failed: t('Ошибка'),
  skipped: t('Пропущено'),
};
const SIZE = 20;

function Recipients({ items, offset = 0 }) {
  return (
    <ol className="mailing-people" start={offset + 1}>
      {items.map((item, index) => (
        <li key={offset + index}>
          <div className="mailing-line">
            <span>{[item.contact_name, item.deal_name].filter(Boolean).join(' · ') || t('Сделка недоступна')}</span>
            {item.status && <small>{statuses[item.status]}</small>}
          </div>
        </li>
      ))}
    </ol>
  );
}

function Paged({ path, refresh, onError, children }) {
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null);
  useEffect(() => {
    let live = true,
      timer;
    const load = () =>
      apiPage(path + '?limit=' + SIZE + '&offset=' + offset)
        .then(result => {
          if (!live) return;
          setPage(result);
          if (refresh || result.items.some(row => row.state === 'running')) timer = setTimeout(load, 5000);
        })
        .catch(error => live && onError?.(error));
    load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [offset, path, refresh, onError]);
  if (!page) return <p role="status">{t('Загрузка…')}</p>;
  const move = value => {
    setPage(null);
    setOffset(value);
  };
  return (
    <>
      {children(page.items, offset)}
      {(offset > 0 || page.next != null) && (
        <div className="mailing-actions">
          <button type="button" className="btn btn-sm" disabled={!offset} onClick={() => move(offset - SIZE)}>
            {t('Назад')}
          </button>
          <span>
            {offset + 1}–{offset + page.items.length} / {page.total}
          </span>
          <button type="button" className="btn btn-sm" disabled={page.next == null} onClick={() => move(page.next)}>
            {t('Далее')}
          </button>
        </div>
      )}
    </>
  );
}

export default function MailingPage({ api, users, onBack, onError }) {
  const [accounts, setAccounts] = useState(null);
  const [form, setForm] = useState(null);
  const [preview, setPreview] = useState(null);
  const [expanded, setExpanded] = useState(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    api('/mailings/accounts')
      .then(rows => live && setAccounts(rows))
      .catch(error => live && onError?.(error));
    return () => {
      live = false;
    };
  }, [api, onError]);
  const request = async (path, body, method = 'POST') => {
    if (busy) return;
    setBusy(true);
    try {
      const data = await api('/mailings' + path, { method, body });
      setForm(null);
      setPreview(data.mailing ? data : null);
      setExpanded(null);
      setVersion(v => v + 1);
    } catch (error) {
      onError?.(error);
    } finally {
      setBusy(false);
    }
  };
  const action = (row, name) => request('/' + row.id + '/' + name);
  const account = row => {
    const found = accounts?.find(a => accountKey(a) === accountKey(row));
    return found ? accountLabel(found) : row.channel;
  };
  const close = () => {
    setPreview(null);
    setForm(null);
  };
  return (
    <section className="mailing-page">
      <div className="mailing-line">
        <div className="mailing-actions">
          <button type="button" className="btn btn-sm" disabled={busy} onClick={form || preview ? close : onBack}>
            ← {form || preview ? t('Рассылки') : t('Диалоги')}
          </button>
          <h2>{t('Рассылки')}</h2>
        </div>
        {!form && !preview && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !accounts?.length}
            onClick={() => setForm({})}
          >
            {t('Новая рассылка')}
          </button>
        )}
      </div>
      {accounts?.length === 0 && <p>{t('Нет доступных аккаунтов для отправки')}</p>}
      {form ? (
        <MailingForm
          api={api}
          users={users}
          accounts={accounts}
          busy={busy}
          onError={onError}
          initial={form.id ? form : null}
          onCancel={() => setForm(null)}
          onSave={body => (form.id ? request('/' + form.id, body, 'PUT') : request('', body))}
        />
      ) : preview ? (
        <div className="mailing-panel">
          <h3>{preview.mailing.name}</h3>
          <small>
            {account(preview.mailing)} · {preview.mailing.start_time}–{preview.mailing.end_time} {t('МСК')}
          </small>
          <div className="mailing-hint">{preview.mailing.text}</div>
          <b>{t('Получателей — {0} из 2 000 возможных', { 0: preview.count })}</b>
          <small>{t('Показаны первые 20. Список обновится и зафиксируется при запуске.')}</small>
          <div className="mailing-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !preview.count}
              onClick={() => action(preview.mailing, 'start')}
            >
              {t('Запустить рассылку')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy || !accounts?.length}
              onClick={() => setForm(preview.mailing)}
            >
              {t('Изменить черновик')}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={close}>
              {t('Оставить в черновиках')}
            </button>
          </div>
          <Recipients items={preview.items} />
        </div>
      ) : (
        <Paged key={version} path="/mailings" onError={onError}>
          {items =>
            !items.length ? (
              <p>{t('Рассылок пока нет')}</p>
            ) : (
              items.map(row => (
                <article className="mailing-panel" key={row.id}>
                  <div className="mailing-line">
                    <h3>{row.name}</h3>
                    <b>{states[row.state]}</b>
                  </div>
                  <small>
                    {account(row)} · {row.start_time}–{row.end_time} {t('МСК')}
                  </small>
                  {row.reason && <div role="status">{reasons[row.reason]}</div>}
                  {row.total > 0 && (
                    <div className="mailing-line">
                      <progress
                        max={row.total}
                        value={row.sent + row.errors + row.skipped}
                        aria-label={t('Ход рассылки')}
                      />
                      <span>
                        {t('Отправлено {0} из {1} · Ошибок {2} · Пропущено {3}', {
                          0: row.sent,
                          1: row.total,
                          2: row.errors,
                          3: row.skipped,
                        })}
                      </span>
                    </div>
                  )}
                  <div className="mailing-actions">
                    {row.state === 'draft' && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => action(row, 'preview')}
                      >
                        {t('Проверить получателей')}
                      </button>
                    )}
                    {row.state === 'running' && (
                      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => action(row, 'pause')}>
                        {t('Приостановить')}
                      </button>
                    )}
                    {row.state === 'paused' && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => action(row, 'resume')}
                      >
                        {t('Продолжить')}
                      </button>
                    )}
                    {row.total > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        aria-expanded={expanded === row.id}
                        onClick={() => setExpanded(expanded === row.id ? null : row.id)}
                      >
                        {t('Получатели')}
                      </button>
                    )}
                    {['running', 'paused', 'draft'].includes(row.state) && (
                      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => action(row, 'stop')}>
                        {t('Остановить')}
                      </button>
                    )}
                  </div>
                  {expanded === row.id && (
                    <>
                      <div className="mailing-hint">{row.text}</div>
                      <Paged
                        path={'/mailings/' + row.id + '/recipients'}
                        refresh={row.state === 'running'}
                        onError={onError}
                      >
                        {(rows, offset) => <Recipients items={rows} offset={offset} />}
                      </Paged>
                    </>
                  )}
                </article>
              ))
            )
          }
        </Paged>
      )}
    </section>
  );
}
