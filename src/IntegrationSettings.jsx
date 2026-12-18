import { t } from './i18n.js';
import { useEffect, useEffectEvent, useState } from 'react';
import AllCheckbox from './AllCheckbox.jsx';
import { GENERAL_EVENTS } from './webhook-events.js';
import CommsLinks from './CommsLinks.jsx';
import { Copy, Add, Refresh, Send, Delete, Telegram } from './icons.jsx';
import './integrations.css';

const scopeLabels = {
  'leads:write': t('Создавать заявки'),
  'deals:read': t('Читать сделки и воронки'),
  'deals:write': t('Менять этап сделки'),
  'crm:read': t('Читать всё в формате API v4 (отчёты, MCP)'),
  'fields:write': t('Записывать свои поля сделок, контактов и компаний'),
  'comms:write': t('Мостик звонков и переписки'),
};
// ключ мостика выпускает само подключение («Звонки и переписка»): в форме общего ключа этого права нет
const formScopes = Object.keys(scopeLabels).filter(scope => scope !== 'comms:write');
const eventLabels = {
  'lead.created': t('Новая заявка'),
  'deal.created': t('Новая сделка'),
  'deal.stage_changed': t('Смена этапа сделки'),
  'call.requested': t('Звонок из CRM'),
  'message.send': t('Сообщение из CRM'),
};
// в форме общего вебхука — только общие события (src/webhook-events.js); события мостика видны в списке у вебхука
// подключения

export default function IntegrationSettings({ onError, api, onTelegram }) {
  const [keys, setKeys] = useState([]),
    [hooks, setHooks] = useState([]),
    [deliveries, setDeliveries] = useState([]);
  const [keyName, setKeyName] = useState(''),
    [selectedScopes, setSelectedScopes] = useState(['leads:write']);
  const [hookName, setHookName] = useState(''),
    [hookUrl, setHookUrl] = useState(''),
    [selectedEvents, setSelectedEvents] = useState(GENERAL_EVENTS);
  const [selectedHook, setSelectedHook] = useState(null),
    [revealed, setRevealed] = useState(null),
    [busy, setBusy] = useState(false);
  const load = async () => {
    const [newKeys, newHooks] = await Promise.all([api('/integrations/keys'), api('/integrations/webhooks')]);
    setKeys(newKeys);
    setHooks(newHooks);
  };
  const loadDeliveries = async id => {
    if (id) setDeliveries(await api(`/integrations/webhooks/${id}/deliveries`));
    else setDeliveries([]);
  };
  const loadFirst = useEffectEvent(() => load().catch(onError));
  const loadHookDeliveries = useEffectEvent(id => loadDeliveries(id).catch(onError));
  useEffect(() => {
    loadFirst();
  }, []);
  useEffect(() => {
    loadHookDeliveries(selectedHook);
  }, [selectedHook]);
  const action = async work => {
    setBusy(true);
    try {
      await work();
      await load();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const toggle = (value, list, setList) =>
    setList(list.includes(value) ? list.filter(item => item !== value) : [...list, value]);
  const copy = async value => {
    try {
      await navigator.clipboard.writeText(value);
    } catch (error) {
      onError(error);
    }
  };
  const createKey = event => {
    event.preventDefault();
    void action(async () => {
      const key = await api('/integrations/keys', { method: 'POST', body: { name: keyName, scopes: selectedScopes } });
      setRevealed([{ label: t('Новый ключ API'), value: key.token }]);
      setKeyName('');
    });
  };
  const createHook = event => {
    event.preventDefault();
    void action(async () => {
      const hook = await api('/integrations/webhooks', {
        method: 'POST',
        body: { name: hookName, url: hookUrl, events: selectedEvents },
      });
      setRevealed([{ label: t('Секрет подписи webhook'), value: hook.secret }]);
      setHookName('');
      setHookUrl('');
      setSelectedHook(hook.id);
    });
  };
  const revokeKey = id => {
    if (window.confirm(t('Отозвать ключ API? Подключённые системы перестанут работать.')))
      void action(() => api(`/integrations/keys/${id}`, { method: 'DELETE' }));
  };
  const removeHook = id => {
    if (window.confirm(t('Удалить webhook и историю его доставок?')))
      void action(async () => {
        await api(`/integrations/webhooks/${id}`, { method: 'DELETE' });
        if (selectedHook === id) setSelectedHook(null);
      });
  };
  const toggleHook = hook =>
    void action(() => api(`/integrations/webhooks/${hook.id}`, { method: 'PATCH', body: { active: !hook.active } }));
  const rotate = hook => {
    if (window.confirm(t('Поменять секрет? Старые подписи больше не пройдут проверку.')))
      void action(async () => {
        const result = await api(`/integrations/webhooks/${hook.id}/rotate-secret`, { method: 'POST' });
        setRevealed([{ label: t('Новый секрет: {0}', { 0: hook.name }), value: result.secret }]);
      });
  };
  const test = hook =>
    void action(async () => {
      await api(`/integrations/webhooks/${hook.id}/test`, { method: 'POST' });
      setSelectedHook(hook.id);
      setTimeout(() => loadDeliveries(hook.id).catch(onError), 1000);
    });
  return (
    <div className="settings-body integrations-page">
      <div className="settings-section-heading">
        <div>
          <h2>{t('Интеграции')}</h2>
          <p>{t('Подключайте сайт, автоматизации и внешние сервисы через API и webhooks.')}</p>
        </div>
        {onTelegram && (
          <button type="button" className="btn btn-primary" onClick={onTelegram}>
            <Telegram size="sm" /> {t('Настроить Telegram')}
          </button>
        )}
      </div>
      <div className="integrations-note">
        {t(
          'Доступ к настройкам есть только у администратора. Ключи и секреты показываются один раз — сохраните их в менеджере секретов. Используйте HTTPS для внешних webhook-адресов.',
        )}
      </div>
      {revealed && (
        <section className="integrations-revealed">
          {revealed.map(item => (
            <div key={item.label}>
              <strong>{item.label}</strong>
              <code>{item.value}</code>
              <button type="button" onClick={() => copy(item.value)}>
                <Copy size="sm" /> {t('Скопировать')}
              </button>
            </div>
          ))}
          <p>{t('Скопируйте сейчас: после закрытия значение больше не появится в интерфейсе.')}</p>
          <div>
            <button type="button" onClick={() => setRevealed(null)}>
              {t('Закрыть')}
            </button>
          </div>
        </section>
      )}
      {/* подключение заводит и меняет ключ и вебхук: общие списки ниже перечитываются */}
      <CommsLinks api={api} onError={onError} onReveal={setRevealed} onChanged={() => load().catch(onError)} />
      <section className="settings-card integrations-card">
        <div className="settings-card-title">
          <div>
            <h2>{t('Ключи API')}</h2>
            <p>{t('Для серверных систем. Права ключа ограничивают доступ к данным.')}</p>
            <p>{t('Общий ключ видит всю базу.')}</p>
          </div>
        </div>
        <form onSubmit={createKey} className="integrations-form">
          <label>
            {t('Название ключа')}
            <input
              className="field required-hint"
              value={keyName}
              onChange={event => setKeyName(event.target.value)}
              maxLength={120}
              placeholder={t('Например, сайт')}
              required
            />
          </label>
          <fieldset>
            <legend>{t('Права')}</legend>
            {formScopes.map(scope => (
              <label key={scope}>
                <input
                  type="checkbox"
                  className="check"
                  checked={selectedScopes.includes(scope)}
                  onChange={() => toggle(scope, selectedScopes, setSelectedScopes)}
                />
                {scopeLabels[scope]}
              </label>
            ))}
          </fieldset>
          <button className="btn btn-primary" disabled={busy || !selectedScopes.length}>
            <Add size="sm" /> {t('СОЗДАТЬ КЛЮЧ')}
          </button>
        </form>
        <div className="integrations-list">
          {keys.map(key => (
            <div className="integrations-row" key={key.id}>
              <div>
                <strong>{key.name}</strong>
                <small>
                  {key.prefix}… · {key.scopes.map(scope => scopeLabels[scope]).join(', ')}
                  {key.revoked_at ? t(' · отозван') : ''}
                </small>
                {key.link_name && <small>{t('подключение «{0}»', { 0: key.link_name })}</small>}
              </div>
              {/* ключ подключения меняется только в «Звонках и переписке» */}
              {!key.revoked_at && !key.link_name && (
                <button type="button" disabled={busy} onClick={() => revokeKey(key.id)} title={t('Отозвать ключ')}>
                  <Delete size="sm" /> {t('Отозвать')}
                </button>
              )}
            </div>
          ))}
          {!keys.length && <p className="integrations-empty">{t('Ключей пока нет.')}</p>}
        </div>
        <p className="integrations-help">
          {t('В запросах передавайте')}{' '}
          <code>
            {t('Authorization: Bearer <ключ>')}
            {t('юч>')}gt;
          </code>
          {t('. Доступны')} <code>POST /api/v1/leads</code>, <code>GET /api/v1/pipelines</code>,{' '}
          <code>GET /api/v1/deals</code> {t('и')} <code>PATCH /api/v1/deals/:id/stage</code>.
        </p>
      </section>
      <section className="settings-card integrations-card">
        <div className="settings-card-title">
          <div>
            <h2>{t('Исходящие webhooks')}</h2>
            <p>
              {t('today CRM отправляет подписанные JSON-события на ваш HTTPS-адрес и повторяет неудачные доставки.')}
            </p>
          </div>
        </div>
        <form onSubmit={createHook} className="integrations-form">
          <label>
            {t('Название')}
            <input
              className="field required-hint"
              value={hookName}
              onChange={event => setHookName(event.target.value)}
              maxLength={120}
              placeholder={t('Например, n8n')}
              required
            />
          </label>
          <label>
            {t('Адрес HTTPS')}
            <input
              className="field required-hint"
              type="url"
              value={hookUrl}
              onChange={event => setHookUrl(event.target.value)}
              placeholder="https://example.com/webhook"
              required
            />
          </label>
          <fieldset>
            <legend>{t('События')}</legend>
            <AllCheckbox
              className="integrations-all"
              total={GENERAL_EVENTS.length}
              count={selectedEvents.length}
              onAll={() => setSelectedEvents(GENERAL_EVENTS)}
              onNone={() => setSelectedEvents([])}
            />
            {GENERAL_EVENTS.map(type => (
              <label key={type}>
                <input
                  type="checkbox"
                  className="check"
                  checked={selectedEvents.includes(type)}
                  onChange={() => toggle(type, selectedEvents, setSelectedEvents)}
                />
                {eventLabels[type]}
              </label>
            ))}
          </fieldset>
          <button className="btn btn-primary" disabled={busy || !selectedEvents.length}>
            <Add size="sm" /> {t('ДОБАВИТЬ WEBHOOK')}
          </button>
        </form>
        <div className="integrations-list">
          {hooks.map(hook => (
            <div className="integrations-row integrations-hook" key={hook.id}>
              <div>
                <strong>{hook.name}</strong>
                <small>{hook.url}</small>
                <small>{hook.events.map(type => eventLabels[type]).join(', ')}</small>
                {hook.link_name && <small>{t('подключение «{0}»', { 0: hook.link_name })}</small>}
              </div>
              <div className="integrations-actions">
                {!hook.link_name && (
                  <label>
                    <input
                      className="check"
                      type="checkbox"
                      checked={!!hook.active}
                      disabled={busy}
                      onChange={() => toggleHook(hook)}
                    />{' '}
                    {t('Включён')}
                  </label>
                )}
                <button type="button" disabled={busy || !hook.active} onClick={() => test(hook)}>
                  <Send size="sm" /> {t('Тест')}
                </button>
                <button type="button" disabled={busy} onClick={() => setSelectedHook(hook.id)}>
                  <Refresh size="sm" /> {t('Доставки')}
                </button>
                {/* вебхук подключения включается, меняет секрет и удаляется в «Звонках и переписке» */}
                {!hook.link_name && (
                  <>
                    <button type="button" disabled={busy} onClick={() => rotate(hook)}>
                      {t('Сменить секрет')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => removeHook(hook.id)}
                      title={t('Удалить webhook')}
                    >
                      <Delete size="sm" />
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
          {!hooks.length && <p className="integrations-empty">{t('Webhook-адресов пока нет.')}</p>}
        </div>
      </section>
      {selectedHook && (
        <section className="settings-card integrations-card">
          <div className="settings-card-title">
            <div>
              <h2>{t('Последние доставки')}</h2>
              <p>{hooks.find(hook => hook.id === selectedHook)?.name || 'Webhook'}</p>
            </div>
            <button type="button" onClick={() => loadDeliveries(selectedHook).catch(onError)}>
              <Refresh size="sm" /> {t('Обновить')}
            </button>
          </div>
          <div className="integrations-list">
            {deliveries.map(item => (
              <div className="integrations-row" key={item.id}>
                <div>
                  <strong>{item.event_type}</strong>
                  <small>
                    #{item.id} {t('· попыток:')} {item.attempts} · {item.created_at}
                  </small>
                  {item.last_error && <small className="integrations-error">{item.last_error}</small>}
                </div>
                <span className={`integrations-status ${item.status}`}>
                  {item.status === 'delivered'
                    ? t('Доставлено')
                    : item.status === 'failed'
                      ? t('Ошибка')
                      : t('В очереди')}
                  {item.response_status ? ` · HTTP ${item.response_status}` : ''}
                </span>
                {item.status === 'failed' && (
                  <button
                    type="button"
                    onClick={() =>
                      void action(async () => {
                        await api(`/integrations/webhooks/${selectedHook}/deliveries/${item.id}/retry`, {
                          method: 'POST',
                        });
                        await loadDeliveries(selectedHook);
                      })
                    }
                  >
                    {t('Повторить')}
                  </button>
                )}
              </div>
            ))}
            {!deliveries.length && <p className="integrations-empty">{t('Доставок пока нет.')}</p>}
          </div>
        </section>
      )}
    </div>
  );
}
