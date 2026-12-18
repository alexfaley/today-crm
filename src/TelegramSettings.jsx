import TelegramHistory from './TelegramHistory.jsx';
import TelegramSelectAll from './TelegramSelectAll.jsx';
import TelegramLoader from './TelegramLoader.jsx';
import { useEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { Chat, ChevronLeft, ChevronRight, Telegram, Add } from './icons.jsx';
import { chatLabel, matchesChat, followTelegramLink, telegram } from './telegram.js';
import './telegram.css';

function Modes({ value, change, name = 'policy' }) {
  return (
    <fieldset className="tg-modes">
      <legend>{t('Какие чаты передавать в CRM')}</legend>
      {['all', 'selected'].map(mode => (
        <label key={mode} className="tg-check">
          <input type="radio" name={name} value={mode} checked={value === mode} onChange={() => change(mode)} />
          {mode === 'all' ? t('Все личные чаты') : t('Только выбранные')}
        </label>
      ))}
    </fieldset>
  );
}

function Picker({ account, done, close, request, groups }) {
  const [list, setList] = useState(null);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState(new Set());
  const [mode, setMode] = useState('selected');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState('new');
  const [retry, setRetry] = useState(0);
  // Список запрашивается только после нажатия «Выбрать чаты». Поиск продолжает загрузку до последней страницы.
  useEffect(() => {
    if (!page) return;
    const controller = new AbortController();
    setError('');
    request({ action: groups ? 'groups' : 'dialogs', account, cursor: page }, 'settings', controller.signal)
      .then(data => {
        if (controller.signal.aborted) return;
        if (page === 'new') {
          setMode(data.selected == null ? 'all' : 'selected');
          setSelection(new Set(data.selected || []));
        }
        setList(old => ({
          cursor: data.cursor,
          more: data.more,
          items: new Map([...(old?.items || []), ...data.items.map(item => [item.id, item])]),
        }));
        setPage(null);
      })
      .catch(e => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => {
      controller.abort();
    };
  }, [account, page, retry, request, groups]);
  useEffect(() => {
    if ((query.trim() || !list?.items.size) && list?.more && !page && mode === 'selected') setPage(list.cursor);
  }, [query, list, page, mode]);
  const saving = useRef(null);
  useEffect(() => () => saving.current?.abort(), []);
  const save = async () => {
    saving.current = new AbortController();
    setBusy(true);
    setError('');
    try {
      const data = await request(
        {
          action: groups ? 'groupFilter' : 'filter',
          account,
          cursor: list.cursor,
          ...(!groups && { policy: mode }),
          peers: mode === 'all' ? '' : [...selection].join(','),
        },
        'settings',
        saving.current.signal,
      );
      done(data.selectedCount);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  const visible = list ? [...list.items.values()].filter(item => matchesChat(item, query)) : [];
  return (
    <div
      className="tg-stack"
      onKeyDown={e => {
        if (e.key === 'Escape' && !busy) close();
      }}
    >
      {list && (
        <>
          {groups ? (
            <>
              <h3>{t('Группы Telegram')}</h3>
              <small>
                {t(
                  'Сообщения выбранных групп увидят сотрудники с доступом к переписке. Ответ увидят все участники группы.',
                )}
              </small>
            </>
          ) : (
            <Modes name={'scope-' + account} value={mode} change={setMode} />
          )}
          {mode === 'selected' && (
            <>
              <input
                type="search"
                className="field"
                placeholder={t('Имя или @username')}
                aria-label={t('Поиск чатов')}
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
              {page && !error && <TelegramLoader compact />}
              <TelegramSelectAll
                key={query}
                ids={visible.map(item => item.id)}
                selection={selection}
                setSelection={setSelection}
                query={query}
                more={list.more}
                next={() => setPage(list.cursor)}
                loading={!!page && !error}
                disabled={busy || !!error}
              />
              <div className="tg-people">
                {visible.map(item => (
                  <label className="tg-check" key={item.id}>
                    <input
                      className="check"
                      type="checkbox"
                      checked={selection.has(item.id)}
                      disabled={busy}
                      onChange={event => {
                        const next = new Set(selection);
                        if (event.target.checked) next.add(item.id);
                        else next.delete(item.id);
                        setSelection(next);
                      }}
                    />
                    <span>{chatLabel(item)}</span>
                    <small>
                      {item.username
                        ? '@' + item.username
                        : groups
                          ? item.id.startsWith('s')
                            ? t('Супергруппа')
                            : t('Группа')
                          : 'ID ' + item.id}
                    </small>
                  </label>
                ))}
                {!visible.length && !page && !list.more && <p>{t('Таких диалогов нет')}</p>}
              </div>
              {list.more && !page && (
                <button className="btn btn-sm" onClick={() => setPage(list.cursor)}>
                  {t('Показать ещё')}
                </button>
              )}
              <strong>
                {groups
                  ? t('Выбрано групп · {0}', { 0: selection.size })
                  : selection.size
                    ? t('Выбрано чатов · {0}', { 0: selection.size })
                    : t('С пустым списком обмен сообщениями приостановится.')}
              </strong>
            </>
          )}
          <small>{t('Выбор действует для новых сообщений. После сохранения здесь можно загрузить историю.')}</small>
        </>
      )}
      {page && !error && (!list || mode !== 'selected') && <TelegramLoader />}
      {error && (
        <span role="alert">
          {error}{' '}
          {page && (
            <button className="btn btn-sm" onClick={() => setRetry(retry + 1)}>
              {t('Повторить')}
            </button>
          )}
        </span>
      )}
      <div className="tg-row">
        <button type="button" className="btn btn-primary" onClick={save} disabled={!list || !!page || busy}>
          <span className={busy ? 'tg-loading' : ''}>{t('Сохранить')}</span>
        </button>
        <button type="button" className="btn" onClick={close} disabled={busy}>
          {t('Отмена')}
        </button>
      </div>
    </div>
  );
}

function Action({ action, run, busy, children, label, danger = false }) {
  return (
    <form
      className="tg-stack"
      autoComplete="off"
      onSubmit={async e => {
        e.preventDefault();
        const form = e.currentTarget;
        const fields = Object.fromEntries(new FormData(form));
        if (await run({ action, ...fields })) {
          form.reset();
          const details = form.closest('details');
          if (details) details.open = false;
        }
      }}
    >
      {children}
      <button className={'btn ' + (danger ? 'btn-danger' : 'btn-primary')} disabled={busy}>
        {label}
      </button>
    </form>
  );
}
function Consent({ children }) {
  return (
    <label className="tg-check">
      <input className="check" type="checkbox" name="consent" value="1" required />
      {children}
    </label>
  );
}
function Connect({ personal, run, busy }) {
  const [mode, setMode] = useState('selected');
  if (!personal)
    return (
      <Action action="bot" run={run} busy={busy} label={t('Подключить бота')}>
        <label>
          {t('Токен от @BotFather')}
          <input className="field" type="password" required name="botToken" maxLength={117} />
        </label>
        <small>{t('Используйте отдельного бота без вебхука.')}</small>
        <Consent>{t('Разрешаю CRM получать личные сообщения бота и отправлять ответы от его имени.')}</Consent>
      </Action>
    );
  if (!personal.available) return <p>{t('Подключение рабочих аккаунтов пока недоступно.')}</p>;
  return (
    <Action action="personal" run={run} busy={busy} label={t('Подключить')}>
      <label>
        {t('Номер телефона')}
        <input type="tel" className="field" name="phone" autoComplete="tel" maxLength={24} placeholder="+79001234567" />
      </label>
      <small>{t('Telegram пришлёт код в приложение. Для входа по QR-коду оставьте номер пустым.')}</small>
      <Modes value={mode} change={setMode} />
      {mode === 'selected' && <small>{t('После входа выберите чаты. До этого сообщения поступать не будут.')}</small>}
      <Consent>
        {t(
          'Разрешаю CRM сохранить сессию Telegram и получать сообщения из указанных чатов. Сессия даёт доступ ко всей переписке и отправке сообщений от моего имени.',
        )}
      </Consent>
    </Action>
  );
}
function Login({ personal, run, busy }) {
  const password = personal.password;
  return (
    <section className="settings-card tg-stack">
      <h2>{t('Вход в Telegram')}</h2>
      {password || personal.code ? (
        <Action
          key={password ? 'password' : 'code'}
          action={password ? 'password' : 'code'}
          run={run}
          busy={busy}
          label={t('Продолжить')}
        >
          <label>
            {password ? t('Облачный пароль Telegram') : t('Код из Telegram')}
            {password ? (
              <input type="password" name="password" className="field" required maxLength={1024} />
            ) : (
              <input
                name="code"
                className="field"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                maxLength={12}
              />
            )}
          </label>
        </Action>
      ) : personal.qr ? (
        <>
          <p>
            {t(
              'В Telegram на телефоне откройте «Настройки → Устройства → Подключить устройство» и отсканируйте код. Никому его не пересылайте.',
            )}
          </p>
          <img width="256" src={personal.qr} alt={t('QR-код для входа в Telegram')} />
        </>
      ) : (
        <p>{t('Ждём подтверждения от Telegram…')}</p>
      )}
      <button className="btn" disabled={busy} onClick={() => run({ action: 'cancel' })}>
        {t('Отменить вход')}
      </button>
    </section>
  );
}
function Account({ item, mode, run, busy }) {
  const [edit, setEdit] = useState(false);
  const [saved, setSaved] = useState(false);
  const [count, setCount] = useState(item.selectedCount);
  const [groupCount, setGroupCount] = useState(item.groupCount || 0);
  const name = item.label.replace(/^Telegram · /, '');
  const account = <input type="hidden" name="account" value={item.account} />;
  return (
    <article>
      <div className="tg-row">
        <span className="tg-avatar">
          <Telegram size="lg" />
        </span>
        <div>
          <h3>{name}</h3>
          <small className={item.status === 'online' ? 'tg-ok' : ''}>
            {item.status === 'online'
              ? t('В сети')
              : item.status === 'reauth'
                ? t('Нужен повторный вход')
                : t('Нет связи')}
          </small>
          <small> · ID {item.account}</small>
        </div>
        <a
          className="btn tg-open"
          href={'/chats?channel=' + encodeURIComponent(item.channel)}
          onClick={followTelegramLink}
        >
          <Chat size="sm" />
          {t('Открыть диалоги')}
        </a>
      </div>
      {item.error && <p role="alert">{t(item.error)}</p>}
      {mode === 'personal' && (
        <>
          {edit ? (
            <Picker
              groups={edit === 'groups'}
              request={telegram}
              account={item.account}
              close={() => setEdit(false)}
              done={n => {
                if (edit === 'groups') setGroupCount(n);
                else setCount(n);
                setEdit(false);
                setSaved(true);
              }}
            />
          ) : (
            <div className="tg-row tg-scope">
              <strong>{count == null ? t('Все личные чаты') : t('Выбрано чатов · {0}', { 0: count })}</strong>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setSaved(false);
                  setEdit(true);
                }}
              >
                {t('Выбрать чаты')}
              </button>
            </div>
          )}
          {saved && (
            <p role="status" className="tg-ok">
              {t('Настройки сохранены')}
            </p>
          )}
          {!edit && count !== 0 && <TelegramHistory request={telegram} account={item} all={count == null} />}
          {!edit && (
            <div className="tg-row tg-scope">
              <strong>{groupCount ? t('Выбрано групп · {0}', { 0: groupCount }) : t('Группы не подключены')}</strong>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setSaved(false);
                  setEdit('groups');
                }}
              >
                {t('Выбрать группы')}
              </button>
            </div>
          )}
          {!edit && groupCount > 0 && <TelegramHistory groups request={telegram} account={item} />}
          <details>
            <summary>{t('Загрузить переписку по @username')}</summary>
            <Action action="chat" run={run} busy={busy} label={t('Загрузить переписку')}>
              {account}
              <input
                className="field"
                name="username"
                required
                aria-label="@username"
                placeholder="@username"
                maxLength={33}
              />
              <Consent>
                {t('Разрешаю передать в CRM до 20 последних сообщений этого чата, включая мои ответы.')}
              </Consent>
            </Action>
          </details>
        </>
      )}
      <details>
        <summary>{t('Отключить')}</summary>
        <p>{t('Новые сообщения перестанут поступать в CRM. Загруженная переписка сохранится.')}</p>
        <Action action="disconnect" run={run} busy={busy} danger label={t('Подтвердить отключение')}>
          {account}
          <input type="hidden" name="mode" value={mode} />
        </Action>
      </details>
    </article>
  );
}
function Carousel({ mode, state, run, busy }) {
  const [index, setIndex] = useState(0);
  const slides = useRef(null);
  const accounts = state.accounts || [];
  const move = delta => {
    const el = slides.current;
    const next = Math.max(0, Math.min(accounts.length - 1, index + delta));
    setIndex(next);
    el.scrollLeft = next * el.clientWidth;
  };
  const personal = mode === 'personal';
  return (
    <section className="settings-card">
      <div className="settings-card-title">
        <h2>{personal ? t('Рабочие аккаунты') : t('Боты')}</h2>
        {accounts.length > 1 && (
          <div
            className="tg-row"
            onKeyDown={e => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                move(e.key === 'ArrowRight' ? 1 : -1);
              }
            }}
          >
            <button aria-label={t('Предыдущий аккаунт')} disabled={!index} onClick={() => move(-1)}>
              <ChevronLeft size="md" />
            </button>
            <span aria-live="polite">{t('{0} из {1}', { 0: index + 1, 1: accounts.length })}</span>
            <button aria-label={t('Следующий аккаунт')} disabled={index >= accounts.length - 1} onClick={() => move(1)}>
              <ChevronRight size="md" />
            </button>
          </div>
        )}
      </div>
      {state.error && <p role="alert">{t(state.error)}</p>}
      <div
        className="tg-slides"
        ref={slides}
        onScroll={event => {
          const el = event.currentTarget;
          if (el.clientWidth)
            setIndex(Math.max(0, Math.min(accounts.length - 1, Math.round(el.scrollLeft / el.clientWidth))));
        }}
      >
        {accounts.map((item, i) => (
          <div key={item.account} inert={i !== index} aria-hidden={i !== index}>
            <Account item={item} mode={mode} run={run} busy={busy} />
          </div>
        ))}
      </div>
      {state.full ? (
        <p>{t('Достигнут лимит аккаунтов.')}</p>
      ) : (
        <details className="tg-add" open={personal && !accounts.length}>
          <summary>
            <Add size="sm" />
            {personal ? t('Добавить аккаунт') : t('Добавить бота')}
          </summary>
          <Connect personal={personal ? state : null} run={run} busy={busy} />
        </details>
      )}
    </section>
  );
}
export default function TelegramSettings() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function read() {
      try {
        const state = await telegram(null, 'settings', controller.signal);
        if (controller.signal.aborted) return;
        setData(state);
        if (state.personal.pending && !state.personal.password && !state.personal.code) timer = setTimeout(read, 2500);
      } catch (e) {
        if (!controller.signal.aborted) setError(e.message);
      }
    }
    read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [revision]);
  const run = async fields => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await telegram(fields);
      if (fields.action === 'chat') setMessage(result.count ? t('История загружена') : t('Нет сообщений'));
      setRevision(n => n + 1);
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="settings-body tg-settings">
      <div className="tg-row">
        <a href="/chats" onClick={followTelegramLink} className="btn">
          <Chat size="sm" />
          {t('Диалоги')}
        </a>
        <span>
          {t('Личные чаты и группы выбираются отдельно для каждого рабочего аккаунта. Каналы не передаются.')}
        </span>
      </div>
      <small>
        {t('Когда сотрудник открывает новые сообщения, Telegram отмечает их прочитанными от имени рабочего аккаунта.')}
      </small>
      {error && (
        <p role="alert">
          {error}{' '}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setError('');
              setRevision(n => n + 1);
            }}
          >
            {t('Обновить')}
          </button>
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {!data && !error && <TelegramLoader />}
      {data &&
        (data.personal.pending ? (
          <Login personal={data.personal} run={run} busy={busy} />
        ) : (
          ['personal', 'bot'].map(mode => (
            <Carousel
              key={mode + data[mode].accounts?.map(item => item.account).join(',')}
              state={data[mode]}
              mode={mode}
              run={run}
              busy={busy}
            />
          ))
        ))}
    </div>
  );
}
