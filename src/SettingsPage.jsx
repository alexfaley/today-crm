import { LANGS, setLang, t } from './i18n.js';
import { CURRENCIES, setCurrency } from './money.js';
import Select from './Select.jsx';
import { lazy, Suspense, useEffect, useEffectEvent, useState } from 'react';
import { MaintenanceSettings, NotificationsSettings } from './SettingsNotifications.jsx';
import LossReasonsEditor from './LossReasonsEditor.jsx';
import { Menu, Add, Logout, ChevronRight, Telegram } from './icons.jsx';
import TrashDeals from './TrashDeals.jsx';
import UserSettings from './UserSettings.jsx';
import RolesSettings from './RolesSettings.jsx';
import IntegrationSettings from './IntegrationSettings.jsx';
import KeysSettings from './KeysSettings.jsx';
import { ReminderSettings } from './Reminders.jsx';
import { THEMES, setTheme, useTheme } from './theme.js';
import CustomSkinRow from './CustomSkinSettings.jsx';
import { CUSTOM_SKIN_ANCHOR, scrollToSettingsAnchor } from './settings-anchor.js';
import { setPingDays, usePingDays } from './ping-days.js';
import { PING_DAYS } from './quick-tasks.js';
import { HIDDEN_SECTIONS, settingsMenu, settingsSections } from './settings-sections.js';
import { can, canAny, canConfigureTelegram, guestAccessText, isGuestAuth, isOwnerAuth } from './access.js';
import DonateSettings from './Donate.jsx';
import { DONATE } from './donate.js';
import UpdatesSettings from './UpdatesSettings.jsx';
import MigrationSettings from './MigrationSettings.jsx';
import { ICONS, ICON_SIZES } from './icons.jsx';
import './settings.css';

const MessageTemplateSettings = lazy(() => import('./MessageTemplateSettings.jsx'));
const TelegramSettings = lazy(() => import('./TelegramSettings.jsx'));
const AutoReplySettings = lazy(() => import('./AutoReplySettings.jsx'));

const ENTITY_TITLES = new Map([
  ['deal', 'Сделки'],
  ['contact', 'Контакты'],
  ['company', 'Компании'],
]);
const fieldNames = { text: t('Текст'), number: t('Число'), date: t('Дата'), url: t('Ссылка'), select: t('Список') };

export default function SettingsPage({
  auth,
  users,
  groups,
  pipelines,
  pipeline,
  stages,
  customFields,
  api,
  onError,
  onRefresh,
  onMenu,
  onAddCustomField,
  onEditCustomField,
  onAddUser,
  onEditUser,
  onAddPipeline,
  onEditPipeline,
  onAddStage,
  onEditStage,
  onLogout,
  notificationCount = 0,
  donateDue = false,
  updateDue = false,
  onNotificationsChanged,
  sectionRequest,
}) {
  // есть уведомления — настройки открываются на них
  // куда открыть настройки тому, кто обслуживает CRM (settings.maintenance): уведомления, потом новая версия,
  // потом напоминание о поддержке
  const maintains = can(auth, 'settings.maintenance');
  const alertSection = () =>
    !maintains ? null : notificationCount > 0 ? 'notifications' : updateDue ? 'updates' : donateDue ? 'donate' : null;
  // раздел вне меню (каталог значков) открывается по адресу /settings#icons
  const hashSection = () => {
    const hash = typeof location === 'undefined' ? '' : location.hash.slice(1);
    // якорь блока внутри раздела: /settings#custom-skin — «Общие настройки», блок «Свой скин» (гостю его нет)
    if (hash === CUSTOM_SKIN_ANCHOR && !isGuestAuth(auth)) return 'general';
    if (hash === 'telegram' && canConfigureTelegram(auth)) return hash;
    // раздел из подменю «Настройки», открытый в новой вкладке (/settings#trash)
    if (settingsSections(auth).some(([key]) => key === hash)) return hash;
    return HIDDEN_SECTIONS(auth).includes(hash) ? hash : null;
  };
  const [section, setSection] = useState(sectionRequest?.section || hashSection() || alertSection() || 'general');
  // уведомления пришли позже, чем открылись настройки, а раздел ещё никто не выбирал — показать их
  const [picked, setPicked] = useState(!!sectionRequest?.section || !!hashSection());
  // открыли по адресу с якорем блока (/settings#custom-skin) — прокрутить к нему один раз при открытии экрана
  const scrollToHash = useEffectEvent(() => {
    if (location.hash === `#${CUSTOM_SKIN_ANCHOR}` && !isGuestAuth(auth)) scrollToSettingsAnchor(CUSTOM_SKIN_ANCHOR);
  });
  useEffect(() => scrollToHash(), []);
  // раздел выбрали в подменю «Настройки» бокового меню
  useEffect(() => {
    if (!sectionRequest?.section) return;
    setSection(sectionRequest.section);
    setPicked(true);
  }, [sectionRequest]);
  useEffect(() => {
    const next = alertSection();
    if (!picked && next) setSection(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- alertSection собирается из этих же значений
  }, [picked, notificationCount, updateDue, donateDue, maintains]);
  // открыл «Поддержать проект» или «Обновления» — красная цифра гаснет до следующего срока или следующей версии
  useEffect(() => {
    // «Поддержать проект» гасит и напоминание о донатах, и «Расскажите о today CRM»
    const seen =
      section === 'donate' && donateDue
        ? ['/me/donate-reminder/seen', '/me/share-reminder/seen']
        : section === 'updates' && updateDue
          ? ['/updates/seen']
          : null;
    if (!seen) return;
    Promise.all(seen.map(path => api(path, { method: 'POST' })))
      .then(() => onNotificationsChanged?.())
      .catch(() => {});
  }, [section, donateDue, updateDue, api, onNotificationsChanged]);
  const [account, setAccount] = useState('today CRM');
  const [draft, setDraft] = useState('today CRM');
  // приглашения гостей включены на сервере (TODAY_CRM_GUESTS)
  const [guests, setGuests] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState(pipeline);
  const [localStages, setLocalStages] = useState(stages);
  // правка внутри разделов — по праву маршрута: название, язык и валюта — PATCH /api/settings
  // (settings.maintenance); воронки, этапы и поля — settings.pipelines; сотрудники и отделы — settings.users
  const editsPipelines = can(auth, 'settings.pipelines');
  const reportError = useEffectEvent(error => onError(error));
  useEffect(() => {
    api('/settings')
      .then(data => {
        setAccount(data.name);
        setDraft(data.name);
        setGuests(data.guests === true);
      })
      .catch(error => reportError(error));
  }, [api]);
  useEffect(() => {
    if (pipeline) setSelected(current => current || pipeline);
  }, [pipeline]);
  useEffect(() => {
    if (selected === pipeline) setLocalStages(stages);
  }, [stages, pipeline, selected]);
  useEffect(() => {
    if (!selected || selected === pipeline) return;
    api('/stages?pipeline_id=' + selected)
      .then(setLocalStages)
      .catch(error => reportError(error));
  }, [api, selected, pipeline, pipelines, stages]);
  const saveAccount = async e => {
    e.preventDefault();
    setSaving(true);
    try {
      const result = await api('/settings', { method: 'PATCH', body: { name: draft } });
      setAccount(result.name);
      setDraft(result.name);
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };
  // красная цифра раздела: уведомления, новая версия, напоминание о поддержке
  const countOf = key =>
    key === 'notifications'
      ? notificationCount
      : (key === 'donate' && donateDue) || (key === 'updates' && updateDue)
        ? 1
        : 0;
  const sections = settingsSections(auth).map(([key, label, folder]) =>
    countOf(key) > 0 ? [key, `${label} · ${countOf(key)}`, folder] : [key, label, folder],
  );
  // раздел, которого нет в списке по правам (у гостя — всё, кроме личного блока), не открывается: общие настройки
  const shown =
    sections.some(([key]) => key === section) || HIDDEN_SECTIONS(auth).includes(section) ? section : 'general';
  // раздел из адреса (/settings#trash) сменили — убираем его из адреса, иначе обновление страницы вернуло бы прежний;
  // якорь блока (#custom-skin) остаётся
  useEffect(() => {
    const hash = location.hash.slice(1);
    if (shown === 'telegram' || (hash && hash !== shown && hash !== CUSTOM_SKIN_ANCHOR)) {
      window.history.replaceState(
        window.history.state,
        '',
        location.pathname + location.search + (shown === 'telegram' ? '#telegram' : ''),
      );
    }
  }, [shown]);
  const menu = settingsMenu(sections);
  // открытые папки: папка текущего раздела раскрывается сама, любую можно свернуть и раскрыть щелчком
  const currentFolder = sections.find(([key]) => key === shown)?.[2] || null;
  const [openFolders, setOpenFolders] = useState(() => new Set([currentFolder]));
  useEffect(() => {
    if (currentFolder) setOpenFolders(prev => (prev.has(currentFolder) ? prev : new Set(prev).add(currentFolder)));
  }, [currentFolder]);
  const isOpen = folder => openFolders.has(folder);
  const toggleFolder = folder =>
    setOpenFolders(prev => {
      const next = new Set(prev);
      if (next.has(folder)) next.delete(folder);
      else next.add(folder);
      return next;
    });
  const guest = isGuestAuth(auth);
  const title =
    shown === 'notifications'
      ? t('Уведомления')
      : shown === 'icons'
        ? t('Значки')
        : sections.find(([key]) => key === shown)?.[1];
  return (
    <div className={'settings-layout' + (shown === 'telegram' ? ' telegram-layout' : '')}>
      <aside className="settings-nav">
        <h1>{t('НАСТРОЙКИ')}</h1>
        {menu.map(({ folder, label, items }) => {
          const pick = ([key, itemLabel]) => (
            <button
              key={key}
              className={(folder ? 'settings-sub' : '') + (shown === key ? ' active' : '')}
              onClick={() => {
                setPicked(true);
                setSection(key);
              }}
            >
              {itemLabel}
              {shown === key && <ChevronRight size="sm" />}
            </button>
          );
          // одна строка без папки (гость, «Поддержать проект») — как раньше; папка — строка с раскрытием
          if (!folder || menu.length === 1) return items.map(pick);
          const open = isOpen(folder);
          const count = items.reduce((sum, [key]) => sum + countOf(key), 0);
          return [
            <button
              key={'folder-' + folder}
              type="button"
              className={'settings-folder' + (open ? ' open' : '') + (folder === currentFolder ? ' current' : '')}
              aria-expanded={open}
              onClick={() => toggleFolder(folder)}
            >
              {count > 0 && !open ? `${label} · ${count}` : label}
              <ChevronRight size="sm" />
            </button>,
            ...(open ? items.map(pick) : []),
          ];
        })}
        <div className="settings-nav-bottom">
          <button onClick={onLogout}>
            <Logout size="sm" /> {t('Выйти из аккаунта')}
          </button>
        </div>
      </aside>
      <div className="settings-main">
        <header className="settings-toolbar">
          <button className="settings-menu" onClick={onMenu} aria-label={t('Открыть меню')}>
            <Menu size="lg" />
          </button>
          <strong>{title.toUpperCase()}</strong>
          {/* название — ссылка на промо-сайт today CRM */}
          <a className="settings-account" href={DONATE.site} target="_blank" rel="noopener noreferrer">
            {account}
          </a>
          {/* «Помощь с настройкой» на всех страницах настроек — Telegram автора */}
          <a className="btn btn-sm settings-help" href={DONATE.feedback} target="_blank" rel="noopener noreferrer">
            <Telegram size="sm" />
            {t('Помощь с настройкой')}
          </a>
        </header>
        {/* гостю — только личный блок: кто он и до какого дня доступ, язык, тема, пароль */}
        {shown === 'general' && guest && (
          <div className="settings-body">
            <section className="settings-card general-card">
              <div className="settings-card-title">
                <h2>{t('Ваш профиль')}</h2>
              </div>
              <div className="settings-form-row">
                <span>{t('Имя')}</span>
                <span className="settings-readonly">
                  {auth.name} · {auth.email}
                </span>
              </div>
              <div className="settings-form-row">
                <span>{t('Доступ')}</span>
                <span className="settings-readonly">{guestAccessText(auth)}</span>
              </div>
            </section>
            <LanguageSettings api={api} auth={auth} canEditAccount={false} onError={onError} />
            <ThemeSettings onError={onError} ping={false} />
            <PasswordSettings api={api} />
          </div>
        )}
        {shown === 'general' && !guest && (
          <div className="settings-body">
            <section className="settings-card general-card">
              <div className="settings-card-title">
                <h2>{t('Основные настройки')}</h2>
                <p>{t('Название рабочего пространства видно команде на рабочем столе.')}</p>
              </div>
              <form onSubmit={saveAccount}>
                <div className="settings-form-row">
                  <label htmlFor="account-name">{t('Название аккаунта')}</label>
                  <input
                    className="field required-hint"
                    id="account-name"
                    value={draft}
                    onChange={e => setDraft(e.target.value)}
                    maxLength={120}
                    required
                    disabled={!maintains}
                  />
                </div>
                <div className="settings-form-row">
                  <span>{t('Адрес аккаунта')}</span>
                  <span className="settings-readonly">{window.location.origin}</span>
                </div>
                <div className="settings-form-row">
                  <span>{t('Ваш профиль')}</span>
                  <span className="settings-readonly">
                    {auth.name} · {auth.email}
                  </span>
                </div>
                <div className="settings-form-row">
                  <span>{t('Права')}</span>
                  {/* администратору — как раньше; остальным — название роли (у роли без названия — «Сотрудник») */}
                  <span className="settings-readonly">
                    {isOwnerAuth(auth) ? t('Администратор') : auth.role_name || t('Сотрудник')}
                  </span>
                </div>
                {maintains && (
                  <div className="settings-save">
                    <button className="btn btn-primary" disabled={saving || draft.trim() === account}>
                      {saving ? t('СОХРАНЯЕМ…') : t('СОХРАНИТЬ')}
                    </button>
                  </div>
                )}
              </form>
            </section>
            <LanguageSettings api={api} auth={auth} canEditAccount={maintains} onError={onError} />
            <ThemeSettings onError={onError} />
            <PasswordSettings api={api} />
            <ReminderSettings userId={auth.id} />
          </div>
        )}
        {shown === 'keys' && canAny(auth, 'api.mcp', 'api.personal') && (
          <KeysSettings auth={auth} api={api} onError={onError} />
        )}
        {shown === 'users' && (
          <UserSettings
            auth={auth}
            pipelines={pipelines}
            guests={guests}
            users={users}
            groups={groups}
            canManageUsers={can(auth, 'settings.users')}
            api={api}
            onError={onError}
            onRefresh={onRefresh}
            onAddUser={onAddUser}
            onEditUser={onEditUser}
          />
        )}
        {shown === 'roles' && can(auth, 'settings.roles') && (
          <RolesSettings auth={auth} users={users} api={api} onError={onError} onRefresh={onRefresh} />
        )}
        {shown === 'pipelines' && (
          <div className="settings-body">
            <div className="settings-section-heading">
              <div>
                <h2>{t('Воронки и этапы')}</h2>
                <p>{t('Структура продаж для каждого направления.')}</p>
              </div>
              {editsPipelines && (
                <button className="btn btn-primary" onClick={onAddPipeline}>
                  <Add size="sm" /> {t('ДОБАВИТЬ ВОРОНКУ')}
                </button>
              )}
            </div>
            <div className="settings-pipeline-layout">
              <section className="settings-card settings-pipeline-list">
                <div className="settings-card-title">
                  <h3>{t('Воронки')}</h3>
                </div>
                {pipelines.map(p => (
                  <div className={'settings-pipeline-item ' + (selected === p.id ? 'selected' : '')} key={p.id}>
                    <button onClick={() => setSelected(p.id)}>{p.name}</button>
                    {editsPipelines && (
                      <button className="settings-edit btn btn-sm" onClick={() => onEditPipeline(p)}>
                        {t('Изменить')}
                      </button>
                    )}
                  </div>
                ))}
              </section>
              <section className="settings-card settings-stage-list">
                <div className="settings-card-title">
                  <h3>
                    {t('Этапы')} {pipelines.find(p => p.id === selected)?.name || ''}
                  </h3>
                  {editsPipelines && (
                    <button onClick={() => onAddStage(selected)}>
                      <Add size="sm" /> {t('Добавить этап')}
                    </button>
                  )}
                </div>
                {localStages.map(s => (
                  <button
                    className="settings-stage-row"
                    key={s.id}
                    onClick={() => editsPipelines && onEditStage(s)}
                    disabled={!editsPipelines}
                  >
                    <i style={{ background: s.color }} />
                    <span>{s.name}</span>
                    <small>{s.kind === 'won' ? t('Успех') : s.kind === 'lost' ? t('Отказ') : t('В работе')}</small>
                  </button>
                ))}
              </section>
            </div>
          </div>
        )}
        {shown === 'fields' && (
          <div className="settings-body">
            <div className="settings-section-heading">
              <div>
                <h2>{t('Дополнительные поля')}</h2>
                <p>{t('Настраиваемые поля для сделок, контактов и компаний.')}</p>
              </div>
              {editsPipelines && (
                <button className="btn btn-primary" onClick={onAddCustomField}>
                  <Add size="sm" /> {t('ДОБАВИТЬ ПОЛЕ')}
                </button>
              )}
            </div>
            <section className="settings-card settings-fields">
              <div className="settings-fields-head">
                <span>{t('НАЗВАНИЕ')}</span>
                <span>{t('РАЗДЕЛ')}</span>
                <span>{t('ТИП')}</span>
              </div>
              {customFields.map(f => (
                <div className="settings-fields-row" key={f.id}>
                  <button disabled={!editsPipelines} onClick={() => onEditCustomField(f)}>
                    {f.name}
                  </button>
                  <span>{ENTITY_TITLES.get(f.entity_type)}</span>
                  <span>{fieldNames[f.field_type]}</span>
                </div>
              ))}
              {!customFields.length && <p className="settings-no-results">{t('Дополнительных полей пока нет')}</p>}
            </section>
          </div>
        )}
        {shown === 'message-templates' && can(auth, 'settings.integrations') && (
          <Suspense fallback={<p>{t('Загрузка…')}</p>}>
            <MessageTemplateSettings api={api} onError={onError} />
          </Suspense>
        )}
        {shown === 'auto-replies' && can(auth, 'settings.integrations') && (
          <Suspense fallback={<p>{t('Загрузка…')}</p>}>
            <AutoReplySettings api={api} onError={onError} />
          </Suspense>
        )}
        {shown === 'telegram' && canConfigureTelegram(auth) && (
          <Suspense fallback={<p>{t('Загрузка…')}</p>}>
            <TelegramSettings />
          </Suspense>
        )}
        {shown === 'integrations' && can(auth, 'settings.integrations') && (
          <IntegrationSettings
            api={api}
            onError={onError}
            onTelegram={
              canConfigureTelegram(auth)
                ? () => {
                    setPicked(true);
                    setSection('telegram');
                  }
                : undefined
            }
          />
        )}
        {shown === 'migration' && isOwnerAuth(auth) && (
          <MigrationSettings api={api} users={users} onError={onError} onRefresh={onRefresh} />
        )}
        {shown === 'loss-reasons' && editsPipelines && (
          <div className="settings-body">
            <div className="settings-section-heading">
              <div>
                <h2>{t('Причины отказа')}</h2>
                <p>
                  {t(
                    'Из этого списка выбирают причину, когда сделку переводят в «Закрыто и не реализовано». Без причины закрыть сделку нельзя. Причину, которая уже стоит в сделках, можно скрыть: из выбора она пропадёт, в сделках останется.',
                  )}
                </p>
              </div>
            </div>
            <div className="settings-loss-reasons">
              <LossReasonsEditor api={api} onError={onError} />
            </div>
          </div>
        )}
        {shown === 'trash' && <TrashDeals api={api} onError={onError} onRefresh={onRefresh} />}
        {shown === 'notifications' && maintains && (
          <NotificationsSettings
            api={api}
            onError={onError}
            onChanged={() => {
              onNotificationsChanged?.();
              onRefresh?.();
            }}
          />
        )}
        {shown === 'maintenance' && maintains && <MaintenanceSettings api={api} onError={onError} />}
        {shown === 'icons' && editsPipelines && <IconCatalog />}
        {shown === 'updates' && maintains && <UpdatesSettings api={api} onError={onError} />}
        {shown === 'donate' && <DonateSettings />}
      </div>
    </div>
  );
}

// язык и валюта: у установки — язык по умолчанию и валюта (меняет администратор), у сотрудника —
// свой язык или «как у CRM». Смена языка перезагружает страницу
function LanguageSettings({ api, auth, canEditAccount, onError }) {
  const [account, setAccount] = useState(null),
    [mine, setMine] = useState(auth.lang || '');
  useEffect(() => {
    api('/settings').then(setAccount).catch(onError);
  }, [api, onError]);
  if (!account) return null;
  const apply = (personal, base) => setLang(personal || base);
  const saveMine = async value => {
    try {
      await api('/me/lang', { method: 'PUT', body: { lang: value } });
      setMine(value);
      apply(value, account.lang);
    } catch (error) {
      onError(error);
    }
  };
  const saveAccount = async patch => {
    try {
      const next = await api('/settings', { method: 'PATCH', body: patch });
      setAccount(next);
      setCurrency(next.currency);
      if (patch.currency) window.location.reload();
      else apply(mine, next.lang);
    } catch (error) {
      onError(error);
    }
  };
  const langName = code => LANGS.find(([k]) => k === code)?.[1] || code;
  return (
    <section className="settings-card language-card">
      <div className="settings-card-title">
        <h2>{t('Язык и валюта')}</h2>
        <p>{t('Свой язык видите только вы. Язык CRM и валюту бюджета меняет администратор.')}</p>
      </div>
      <div className="settings-form-row">
        <span>{t('Мой язык')}</span>
        <Select value={mine} onChange={e => saveMine(e.target.value)} aria-label={t('Мой язык')}>
          <option value="">{t('Как у CRM ({lang})', { lang: langName(account.lang) })}</option>
          {LANGS.map(([k, name]) => (
            <option key={k} value={k}>
              {name}
            </option>
          ))}
        </Select>
      </div>
      {canEditAccount && (
        <>
          <div className="settings-form-row">
            <span>{t('Язык CRM')}</span>
            <Select
              value={account.lang}
              onChange={e => saveAccount({ lang: e.target.value })}
              aria-label={t('Язык CRM')}
            >
              {LANGS.map(([k, name]) => (
                <option key={k} value={k}>
                  {name}
                </option>
              ))}
            </Select>
          </div>
          <div className="settings-form-row">
            <span>{t('Валюта бюджета')}</span>
            <Select
              value={account.currency}
              onChange={e => saveAccount({ currency: e.target.value })}
              aria-label={t('Валюта бюджета')}
            >
              {CURRENCIES.map(([k, sign]) => (
                <option key={k} value={k}>
                  {k === sign ? k : `${k} · ${sign}`}
                </option>
              ))}
            </Select>
          </div>
        </>
      )}
    </section>
  );
}

// свой пароль: старый и новый; остальные входы завершаются, это окно остаётся
function PasswordSettings({ api }) {
  const [form, setForm] = useState({ current: '', next: '', repeat: '' }),
    [state, setState] = useState({ text: '', ok: false }),
    [busy, setBusy] = useState(false);
  const set = (key, v) => {
    setForm(f => ({ ...f, [key]: v }));
    setState({ text: '', ok: false });
  };
  const fail = text => setState({ text, ok: false });
  async function submit(event) {
    event.preventDefault();
    if (form.next.length < 10) return fail(t('Новый пароль — от 10 знаков'));
    if (form.next !== form.repeat) return fail(t('Новый пароль и повтор не совпадают'));
    setBusy(true);
    try {
      await api('/me/password', { method: 'POST', body: { current: form.current, next: form.next } });
      setForm({ current: '', next: '', repeat: '' });
      setState({ text: t('Пароль изменён. На других устройствах войдите заново'), ok: true });
    } catch (error) {
      fail(error.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="settings-card password-card">
      <div className="settings-card-title">
        <h2>{t('Пароль')}</h2>
        <p>{t('После смены пароля вход на других устройствах завершится.')}</p>
      </div>
      <form className="password-form" onSubmit={submit}>
        <label>
          {t('Старый пароль')}
          <input
            className="field"
            type="password"
            autoComplete="current-password"
            value={form.current}
            onChange={e => set('current', e.target.value)}
            required
          />
        </label>
        <label>
          {t('Новый пароль')}
          <input
            className="field"
            type="password"
            autoComplete="new-password"
            minLength={10}
            value={form.next}
            onChange={e => set('next', e.target.value)}
            placeholder={t('Не менее 10 символов')}
            required
          />
        </label>
        <label>
          {t('Новый пароль ещё раз')}
          <input
            className="field"
            type="password"
            autoComplete="new-password"
            minLength={10}
            value={form.repeat}
            onChange={e => set('repeat', e.target.value)}
            required
          />
        </label>
        <div className="password-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? t('Сохраняем…') : t('Сменить пароль')}
          </button>
          {state.text && (
            <span className={'password-state' + (state.ok ? ' ok' : ' bad')} role="status">
              {state.text}
            </span>
          )}
        </div>
      </form>
    </section>
  );
}

// тема оформления: та же, что у кнопки внизу бокового меню; хранится в этом браузере
// ping — шаг «Пинганул» и свой скин: у гостя задач нет и свой скин не загружается, строк нет
function ThemeSettings({ onError, ping = true }) {
  const theme = useTheme();
  return (
    <section className="settings-card theme-card">
      <div className="settings-card-title">
        <h2>{t('Оформление')}</h2>
        <p>{t('Выбор действует в этом браузере. Переключить тему можно и кнопкой внизу меню.')}</p>
      </div>
      <div className="settings-form-row">
        <span>{t('Тема оформления')}</span>
        <span className="btn-group" role="group" aria-label={t('Тема оформления')}>
          {THEMES.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={'btn' + (theme === key ? ' active' : '')}
              aria-pressed={theme === key}
              onClick={() => setTheme(key)}
            >
              {label}
            </button>
          ))}
        </span>
      </div>
      {/* свой скин — сотрудникам; гостю только наши скины (файлы на сервере гостю не пишутся) */}
      {ping && <CustomSkinRow onError={onError} />}
      {ping && <PingDaysRow onError={onError} />}
    </section>
  );
}

// шаг пинга: «Пинганул» в панели сделки и в списке задач ставит следующий пинг через N рабочих дней
function PingDaysRow({ onError }) {
  const days = usePingDays();
  return (
    <div className="settings-form-row">
      <span>{t('Следующий пинг через, рабочих дней')}</span>
      <span className="btn-group" role="group" aria-label={t('Следующий пинг через, рабочих дней')}>
        {PING_DAYS.map(n => (
          <button
            key={n}
            type="button"
            className={'btn' + (days === n ? ' active' : '')}
            aria-pressed={days === n}
            onClick={() => setPingDays(n).catch(onError)}
          >
            {n}
          </button>
        ))}
      </span>
    </div>
  );
}

// каталог значков: все пиктограммы today с именем для кода, подписью и пятью размерами —
// собирается из src/icons.jsx сам, новый значок появляется здесь без правок
function IconCatalog() {
  return (
    <div className="settings-body">
      <section className="settings-card icon-catalog">
        <div className="settings-card-title">
          <h2>{t('Значки today')}</h2>
          <p>
            {ICONS.length} {t('значков. В коде:')} {'<Task size="sm" />'}
            {t(', размеры —')} {ICON_SIZES.join(', ')}.
          </p>
        </div>
        <div className="icon-catalog-grid">
          {ICONS.map(({ key, name, label, Icon }) => (
            <div key={key} className="icon-catalog-item">
              <span className="icon-catalog-sizes">
                {ICON_SIZES.map(size => (
                  <Icon key={size} size={size} />
                ))}
              </span>
              <b>{name}</b>
              <small>{label}</small>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
