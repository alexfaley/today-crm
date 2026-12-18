import { t, intlLocale } from './i18n.js';
import { useCallback, useEffect, useState } from 'react';
import Select from './Select.jsx';
import { Undo, Delete } from './icons.jsx';
import './settings-notifications.css';

// today CRM: уведомления администратору и обслуживание.
// Корзина: через 100 дней после удаления запись уходит навсегда; за 10 дней здесь видно, что и когда удалится, —
// можно восстановить или удалить сразу. Число уведомлений — красная цифра на пункте «Настройки» в меню.

const RESTORE = { deal: '/deals/', task: '/tasks/', contact: '/contacts/', company: '/companies/' };
// время из базы: «ГГГГ-ММ-ДД ЧЧ:ММ:СС» по UTC или ISO
const toDate = s => new Date(String(s).includes('T') ? s : String(s).replace(' ', 'T') + 'Z');
const day = s => toDate(s).toLocaleDateString(intlLocale(), { day: 'numeric', month: 'long' });

export function NotificationsSettings({ api, onError, onChanged }) {
  const [notices, setNotices] = useState(null),
    [items, setItems] = useState([]),
    [busy, setBusy] = useState(false),
    [confirm, setConfirm] = useState(null);
  const load = useCallback(async () => {
    try {
      const [list, expiring] = await Promise.all([api('/notifications'), api('/trash/expiring')]);
      setNotices(list);
      setItems(expiring);
    } catch (error) {
      onError(error);
    }
  }, [api, onError]);
  useEffect(() => {
    load();
  }, [load]);
  const act = async work => {
    setBusy(true);
    try {
      await work();
      setConfirm(null);
      await load();
      onChanged?.();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const restore = item => act(() => api(`${RESTORE[item.kind]}${item.id}/restore`, { method: 'POST' }));
  const purge = list =>
    act(() =>
      api('/trash/purge', {
        method: 'POST',
        body: { confirm: true, items: list.map(({ kind, id }) => ({ kind, id })) },
      }),
    );
  if (!notices) return <div className="settings-body">{t('Загружаем…')}</div>;
  return (
    <div className="settings-body">
      {notices.length === 0 && (
        <section className="settings-card notices-empty">
          <p>{t('Уведомлений нет.')}</p>
        </section>
      )}
      {notices.map(notice => (
        <section className="settings-card notice-card" key={notice.id}>
          <div className="settings-card-title">
            <div>
              <h2>{notice.title}</h2>
              <p>{notice.text}</p>
            </div>
          </div>
          {notice.id === 'trash' && (
            <>
              <table className="notice-table">
                <thead>
                  <tr>
                    <th>{t('Запись')}</th>
                    <th>{t('В корзине с')}</th>
                    <th>{t('Удалится')}</th>
                    <th aria-label={t('Действия')} />
                  </tr>
                </thead>
                <tbody>
                  {items.map(item => {
                    const key = `${item.kind}:${item.id}`;
                    return (
                      <tr key={key}>
                        <td>
                          <small>{item.kind_label}</small> {item.name}
                        </td>
                        <td>{day(item.deleted_at)}</td>
                        <td>
                          {item.days_left > 0
                            ? t('{0}, через {1} дн.', { 0: day(item.purge_at), 1: item.days_left })
                            : t('этой ночью')}
                        </td>
                        <td>
                          <div className="notice-actions">
                            <button className="btn btn-sm" disabled={busy} onClick={() => restore(item)}>
                              <Undo size="sm" /> {t('Восстановить')}
                            </button>
                            {confirm === key ? (
                              <>
                                <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => purge([item])}>
                                  {t('Удалить навсегда')}
                                </button>
                                <button className="btn btn-sm btn-ghost" onClick={() => setConfirm(null)}>
                                  {t('Отмена')}
                                </button>
                              </>
                            ) : (
                              <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setConfirm(key)}>
                                <Delete size="sm" /> {t('Удалить сейчас')}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {items.length > 1 && (
                <div className="notice-footer">
                  {confirm === 'all' ? (
                    <>
                      <span>
                        {t('Удалить навсегда все')} {items.length}
                        {t('? Вернуть их будет нельзя.')}
                      </span>
                      <button className="btn btn-danger" disabled={busy} onClick={() => purge(items)}>
                        {t('Да, удалить навсегда')}
                      </button>
                      <button className="btn btn-ghost" onClick={() => setConfirm(null)}>
                        {t('Отмена')}
                      </button>
                    </>
                  ) : (
                    <button className="btn" disabled={busy} onClick={() => setConfirm('all')}>
                      <Delete size="sm" /> {t('Удалить все сейчас')}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      ))}
    </div>
  );
}

const size = bytes =>
  bytes >= 1048576
    ? t('{0} МБ', { 0: (bytes / 1048576).toFixed(1).replace('.', ',') })
    : t('{0} КБ', { 0: Math.round(bytes / 1024) });

const GB = 1024 ** 3;
const gb = bytes => (bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1).replace('.', ',');
// пороги как на сервере (server/maintenance.js diskLevel): 70 и 80 — жёлтая плашка, с 90 — красная и цифра у «Настроек»
const DISK_LEVELS = [100, 95, 90, 80, 70];
const diskText = level =>
  ({
    70: t('Занято больше 70% диска. Места пока хватает, но стоит присмотреться к файлам и корзине.'),
    80: t('Занято больше 80% диска. Пора освободить место: лишние файлы, корзина, сжатие картинок.'),
    90: t('Занято больше 90% диска. Освободите место или увеличьте диск, пока CRM работает без сбоев.'),
    95: t('Занято больше 95% диска. Скоро CRM не сможет сохранять файлы и записи. Освободите место сейчас.'),
    100: t('Диск заполнен. CRM не сможет сохранять новые записи и файлы. Освободите место или увеличьте диск.'),
  })[level];
const WEEKDAYS = () => [
  t('воскресенье'),
  t('понедельник'),
  t('вторник'),
  t('среда'),
  t('четверг'),
  t('пятница'),
  t('суббота'),
];

// шкала диска: «Диск сервера: занято N из M ГБ», только администраторам
function DiskCard({ now }) {
  if (!now.disk_total) return null;
  const company = now.company_disk;
  const title = company ? t('Хранилище компании') : t('Диск сервера');
  const used = now.disk_total - now.disk_free,
    ratio = Math.min(100, (used / now.disk_total) * 100),
    percent = company ? Math.floor(ratio) : Math.round(ratio),
    level = DISK_LEVELS.find(x => percent >= x) || 0;
  const tone = level >= 90 ? 'danger' : level >= 70 ? 'warning' : 'ok';
  return (
    <section className="settings-card general-card disk-card">
      <div className="settings-card-title">
        <div>
          <h2>{title}</h2>
          <p>
            {company
              ? t('В лимит входят база, файлы и временные данные. Резервные копии хранятся отдельно.')
              : t('Место на диске, где лежат база, файлы и копии базы.')}
          </p>
        </div>
      </div>
      <div className="disk-meter">
        <div className="disk-meter-text">
          {company
            ? t('Занято {0} из 1 ГБ', { 0: size(used) })
            : t('Занято {0} из {1} ГБ', { 0: gb(used), 1: gb(now.disk_total) })}
          <span>{company && used > 0 && percent === 0 ? '<1' : percent}%</span>
        </div>
        <div
          className={'disk-meter-bar is-' + tone}
          role="meter"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={company && percent === 0 ? ratio : percent}
        >
          <span style={{ width: ratio + '%' }} />
        </div>
        <div className="disk-meter-legend">
          {company
            ? t('База {0} · файлы {1} · свободно {2}', {
                0: size(now.db_bytes),
                1: size(now.uploads_bytes),
                2: size(now.disk_free),
              })
            : t('База {0} · файлы {1} · свободно {2} ГБ', {
                0: size(now.db_bytes),
                1: size(now.uploads_bytes),
                2: gb(now.disk_free),
              })}
        </div>
        {level > 0 && (
          <p className={'disk-warning is-' + tone}>
            {company
              ? level === 100
                ? t('Хранилище заполнено. Чтобы сохранить новые данные, освободите место.')
                : t('Место заканчивается. Удалите ненужные файлы или сожмите картинки.')
              : diskText(level)}
          </p>
        )}
      </div>
    </section>
  );
}

// сжатие PNG в JPEG раз в неделю (server/png-compress.js)
function CompressCard({ compress, api, onError, reload }) {
  const [busy, setBusy] = useState(false);
  const { settings, last, running, next } = compress;
  const save = async patch => {
    setBusy(true);
    try {
      await api('/maintenance/compress', { method: 'PUT', body: { ...settings, ...patch } });
      await reload();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const run = async () => {
    try {
      await api('/maintenance/compress/run', { method: 'POST' });
      await reload();
    } catch (error) {
      onError(error);
    }
  };
  return (
    <section className="settings-card general-card">
      <div className="settings-card-title">
        <div>
          <h2>{t('Сжатие картинок')}</h2>
          <p>
            {t(
              'Раз в неделю ночью CRM переводит вложения PNG (обычно скриншоты) в JPEG того же размера: файлы становятся в 2–3 раза легче. Картинки с прозрачностью не трогаем, превью пересобираются.',
            )}
          </p>
        </div>
      </div>
      <div className="settings-form-row">
        <span>{t('Сжатие')}</span>
        <span className="compress-switch">
          <span className="settings-readonly">{settings.enabled ? t('включено') : t('выключено')}</span>
          <button
            type="button"
            className={'btn' + (settings.enabled ? '' : ' btn-primary')}
            disabled={busy}
            onClick={() => save({ enabled: !settings.enabled })}
          >
            {settings.enabled ? t('Выключить') : t('Включить')}
          </button>
        </span>
      </div>
      {settings.enabled && (
        <div className="settings-form-row">
          <span>{t('Когда')}</span>
          <span className="compress-when">
            <Select
              value={String(settings.day)}
              onChange={e => save({ day: Number(e.target.value) })}
              aria-label={t('День недели сжатия')}
              disabled={busy}
            >
              {WEEKDAYS().map((name, i) => (
                <option key={i} value={String(i)}>
                  {name}
                </option>
              ))}
            </Select>
            <Select
              value={String(settings.hour)}
              onChange={e => save({ hour: Number(e.target.value) })}
              aria-label={t('Час сжатия')}
              disabled={busy}
            >
              {[0, 1, 2, 3].map(h => (
                <option key={h} value={String(h)}>
                  {t('в {0}:00 по Москве', { 0: String(h).padStart(2, '0') })}
                </option>
              ))}
            </Select>
          </span>
        </div>
      )}
      <div className="settings-form-row">
        <span>{t('Последний прогон')}</span>
        <span className="settings-readonly">
          {running
            ? t('идёт сейчас…')
            : last
              ? t('{0}: сжато {1}, освобождено {2}', {
                  0: new Date(last.at).toLocaleString(intlLocale()),
                  1: last.files,
                  2: size(last.saved_bytes),
                })
              : t('ещё не было')}
        </span>
      </div>
      {settings.enabled && next && (
        <div className="settings-form-row">
          <span>{t('Следующий')}</span>
          <span className="settings-readonly">{new Date(next).toLocaleString(intlLocale())}</span>
        </div>
      )}
      <div className="settings-save">
        <button className="btn" disabled={running} onClick={run}>
          {running ? t('Идёт…') : t('Сжать сейчас')}
        </button>
      </div>
    </section>
  );
}

// «Публичный адрес CRM»: по нему строится строка подключения агента на экране ключей
function PublicUrlCard({ api, onError }) {
  const [saved, setSaved] = useState(null),
    [draft, setDraft] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    api('/settings')
      .then(data => {
        setSaved(data.public_url || '');
        setDraft(data.public_url || '');
      })
      .catch(onError);
  }, [api, onError]);
  if (saved === null) return null;
  const save = async event => {
    event.preventDefault();
    setBusy(true);
    try {
      const next = await api('/settings', { method: 'PATCH', body: { public_url: draft.trim() } });
      setSaved(next.public_url);
      setDraft(next.public_url);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="settings-card general-card">
      <form onSubmit={save}>
        <div className="settings-card-title">
          <div>
            <h2>{t('Публичный адрес CRM')}</h2>
            <p>{t('Адрес, по которому сотрудники открывают CRM. Пусто — адрес из адресной строки браузера.')}</p>
          </div>
        </div>
        <div className="settings-form-row">
          <span>{t('Публичный адрес CRM')}</span>
          <input
            className="field"
            value={draft}
            onChange={event => setDraft(event.target.value)}
            maxLength={200}
            placeholder="https://crm.example.ru"
            aria-label={t('Публичный адрес CRM')}
          />
        </div>
        <div className="settings-save">
          <button type="submit" className="btn" disabled={busy || draft.trim() === saved}>
            {t('Сохранить')}
          </button>
        </div>
      </form>
    </section>
  );
}

export function MaintenanceSettings({ api, onError }) {
  const [data, setData] = useState(null),
    [busy, setBusy] = useState(false);
  const load = useCallback(() => api('/maintenance').then(setData).catch(onError), [api, onError]);
  useEffect(() => {
    load();
  }, [load]);
  // пока идёт сжатие, итог перечитываем раз в 3 секунды
  const compressing = Boolean(data?.compress?.running);
  useEffect(() => {
    if (!compressing) return undefined;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [compressing, load]);
  const run = async () => {
    setBusy(true);
    try {
      await api('/maintenance/run', { method: 'POST' });
      await load();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  if (!data) return <div className="settings-body">{t('Загружаем…')}</div>;
  const last = data.last;
  const purged = last ? Object.values(last.purged).reduce((sum, n) => sum + n, 0) : 0;
  return (
    <div className="settings-body">
      <DiskCard now={data.now} />
      <PublicUrlCard api={api} onError={onError} />
      <section className="settings-card general-card">
        <div className="settings-card-title">
          <div>
            <h2>{t('Обслуживание')}</h2>
            <p>
              {t(
                'CRM каждую ночь в 03:00 по Москве удаляет из корзины записи старше 100 дней, убирает файлы без записей и приводит в порядок базу.',
              )}
            </p>
          </div>
        </div>
        <div className="settings-form-row">
          <span>{t('База')}</span>
          <span className="settings-readonly">{size(data.now.db_bytes)}</span>
        </div>
        <div className="settings-form-row">
          <span>{t('Файлы')}</span>
          <span className="settings-readonly">{size(data.now.uploads_bytes)}</span>
        </div>
        <div className="settings-form-row">
          <span>{t('Последний прогон')}</span>
          <span className="settings-readonly">
            {last
              ? t('{0}: из корзины удалено {1}, файлов в карантин {2}, удалено из карантина {3}', {
                  0: new Date(last.at).toLocaleString(intlLocale()),
                  1: purged,
                  2: last.files.quarantined,
                  3: last.files.removed,
                })
              : t('ещё не было')}
          </span>
        </div>
        <div className="settings-save">
          <button className="btn" disabled={busy} onClick={run}>
            {busy ? t('Идёт…') : t('Запустить сейчас')}
          </button>
        </div>
      </section>
      {data.compress && <CompressCard compress={data.compress} api={api} onError={onError} reload={load} />}
    </div>
  );
}
