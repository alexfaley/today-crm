import TelegramSelectAll from './TelegramSelectAll.jsx';
import TelegramLoader from './TelegramLoader.jsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { chatLabel, matchesChat, telegramBusy } from './telegram.js';
import { Telegram } from './icons.jsx';
import './telegram.css';

// Один запрос на чат. Каждый проходит проверку сессии, прав и выбора. Переход со страницы останавливает очередь.
function HistoryBatch({ request, chats, query, loading, more, next, failed }) {
  const [picked, setPicked] = useState(new Set());
  const [results, setResults] = useState(new Map());
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const job = useRef(null);
  useEffect(
    () => () => {
      job.current?.controller.abort();
      job.current = null;
    },
    [],
  );
  const selected = chats.filter(chat => picked.has(chat.key));
  const visible = chats.filter(chat => matchesChat(chat, query));

  const start = async () => {
    if (job.current || !selected.length) return;
    const run = { stop: false, controller: new AbortController() };
    job.current = run;
    setError('');
    for (const [index, chat] of selected.entries()) {
      if (job.current !== run || run.stop) break;
      setProgress(t('Загрузка чатов · {0} из {1}', { 0: index + 1, 1: selected.length }));
      try {
        const { count } = await request(
          {
            action: 'history',
            account: chat.account,
            peer: chat.id,
            ...(chat.cursor ? { cursor: chat.cursor } : {}),
            consent: '1',
          },
          'settings',
          run.controller.signal,
        );
        if (job.current !== run) break;
        setResults(old => new Map(old).set(chat.key, count ? t('Готово') : t('Нет сообщений')));
        setPicked(old => {
          const next = new Set(old);
          next.delete(chat.key);
          return next;
        });
      } catch (e) {
        if (job.current !== run || run.stop) break;
        setResults(old => new Map(old).set(chat.key, t('Ошибка')));
        setError(e.message);
        if (e.status === 401 || e.status === 403 || telegramBusy(e)) break;
      }
    }
    if (job.current === run) {
      job.current = null;
      setProgress('');
    }
  };
  return (
    <div className="tg-batch">
      <TelegramSelectAll
        key={query}
        ids={visible.map(chat => chat.key)}
        selection={picked}
        setSelection={setPicked}
        query={query}
        more={more}
        next={next}
        loading={loading}
        disabled={!!progress || failed}
      />
      {progress && (
        <span className="tg-loading" role="status">
          {progress}
        </span>
      )}
      <div className="tg-people">
        {!loading && !visible.length && <span>{t('Таких диалогов нет')}</span>}
        {visible.map(chat => (
          <label key={chat.key} className="tg-check">
            <input
              className="check"
              type="checkbox"
              checked={picked.has(chat.key)}
              disabled={!!progress}
              onChange={event => {
                const next = new Set(picked);
                if (event.target.checked) next.add(chat.key);
                else next.delete(chat.key);
                setPicked(next);
              }}
            />
            <span>
              <b>{chatLabel(chat)}</b>
              <small>
                {chat.label}
                {chat.username && ' · @' + chat.username}
              </small>
            </span>
            {results.has(chat.key) && <small>{results.get(chat.key)}</small>}
          </label>
        ))}
      </div>
      <small>
        {t(
          'До 15 последних сообщений каждого чата, включая ваши ответы. Историю увидят сотрудники с доступом к переписке.',
        )}
      </small>
      <button
        type="button"
        className="btn btn-primary"
        disabled={failed || loading || !!progress || !selected.length}
        onClick={start}
      >
        {t('Загрузить историю · {0}', { 0: selected.length })}
      </button>
      {progress && (
        <button
          className="btn btn-sm"
          type="button"
          onClick={() => {
            if (job.current) {
              job.current.stop = true;
              job.current.controller.abort();
            }
          }}
        >
          {t('Остановить')}
        </button>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

// Для режима «Все» открываем отдельный список по запросу. Сохранённые настройки при этом не меняются.
export default function TelegramHistory({ account, all, request, groups = false }) {
  const [opened, setOpened] = useState(false);
  const [list, setList] = useState(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const pending = useRef(null);
  useEffect(() => () => pending.current?.abort(), []);
  const load = useCallback(
    async cursor => {
      if (pending.current) return;
      const controller = new AbortController();
      pending.current = controller;
      setLoading(true);
      setError('');
      try {
        const result = all
          ? await request({ action: 'historyList', account: account.account, cursor }, 'settings', controller.signal)
          : {
              items:
                (await request(null, 'selected', controller.signal)).find(a => a.account === account.account)?.[
                  groups ? 'groups' : 'chats'
                ] || [],
              more: false,
            };
        if (controller.signal.aborted) return;
        setList(old => ({
          cursor: result.cursor,
          more: result.more,
          items: new Map([...(cursor === 'new' ? [] : old.items), ...result.items.map(item => [item.id, item])]),
        }));
      } catch (e) {
        if (!controller.signal.aborted) setError(e.message);
      } finally {
        if (pending.current === controller) {
          pending.current = null;
          setLoading(false);
        }
      }
    },
    [account.account, all, request, groups],
  );
  useEffect(() => {
    if (!opened || loading || error) return;
    if (!list) load('new');
    else if (list.more && (query.trim() || !list.items.size)) load(list.cursor);
  }, [opened, loading, error, list, query, load]);
  const label = account.label.replace(/^Telegram · /, '');
  const chats = list
    ? [...list.items.values()].map(item => ({
        ...item,
        key: account.account + '.' + item.id,
        label,
        account: account.account,
        cursor: list.cursor,
      }))
    : [];
  return (
    <section className="tg-history">
      <button
        className="tg-toggle"
        type="button"
        aria-expanded={opened}
        onClick={() => {
          if (opened) {
            pending.current?.abort();
            pending.current = null;
            setLoading(false);
            setList(null);
            setQuery('');
            setError('');
          }
          setOpened(!opened);
        }}
      >
        <Telegram size="sm" />
        {groups
          ? t('Загрузить историю групп')
          : all
            ? t('Выбрать чаты для загрузки')
            : t('Загрузить историю выбранных чатов')}
        <span aria-hidden="true">{opened ? '−' : '+'}</span>
      </button>
      {opened && (
        <>
          {list && (
            <div className="tg-source">
              <input
                type="search"
                className="field"
                placeholder={t('Имя или @username')}
                aria-label={t('Поиск чатов')}
                value={query}
                onChange={event => setQuery(event.target.value)}
              />
            </div>
          )}
          {loading && <TelegramLoader compact={!!list} />}
          {chats.length > 0 && (
            <HistoryBatch
              failed={!!error}
              more={list.more}
              next={() => load(list.cursor)}
              request={request}
              chats={chats}
              query={query}
              loading={loading}
            />
          )}
          {error && (
            <div className="tg-source" role="alert">
              {error}{' '}
              <button className="btn btn-sm" onClick={() => load(list?.cursor || 'new')}>
                {t('Повторить')}
              </button>
            </div>
          )}
          {!loading && !error && list && (
            <div className="tg-source">
              {list.more ? (
                <button className="btn btn-sm" onClick={() => load(list.cursor)}>
                  {t('Показать ещё')}
                </button>
              ) : (
                !chats.length && t('Таких диалогов нет')
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
