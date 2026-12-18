import { t } from './i18n.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Copy, Add, Delete } from './icons.jsx';
import { can } from './access.js';
import { crmBase, mcpUrl, agentLine, autoKeyName } from './mcp-howto.js';
import { journalDay, journalTime } from './journal-date.js';
import './integrations.css';
import './keys.css';

const kindLabels = () => ({ mcp: t('MCP'), personal: t('API') });
// поле по высоте текста (field-sizing есть не во всех браузерах); пересчёт при каждой отрисовке
const fitHeight = element => {
  if (!element) return;
  element.style.height = 'auto';
  element.style.height = `${element.scrollHeight}px`;
};
const when = value => (value ? `${journalDay(value)} ${journalTime(value)}` : '');

// «Ключи API и MCP»: личные ключи сотрудника. Значение ключа видно один раз, после выпуска
export default function KeysSettings({ auth, api, onError }) {
  const [keys, setKeys] = useState([]),
    [apiName, setApiName] = useState(''),
    // какая кнопка только что скопировала: 'line' — строка агента, 'key' — ключ API; у каждой своя подпись
    [copied, setCopied] = useState(''),
    [revealed, setRevealed] = useState(null),
    [account, setAccount] = useState(null),
    [busy, setBusy] = useState(false);
  const lineBox = useRef(null);
  const load = async () => setKeys(await api('/me/keys'));
  const loadFirst = useEffectEvent(() => load().catch(onError));
  const loadAccount = useEffectEvent(() => api('/settings').then(setAccount).catch(onError));
  useEffect(() => {
    loadFirst();
    loadAccount();
  }, []);
  // ширина экрана меняется (поворот телефона): строку пересчитываем
  useEffect(() => {
    const refit = () => fitHeight(lineBox.current);
    window.addEventListener('resize', refit);
    return () => window.removeEventListener('resize', refit);
  }, []);
  const issue = async kind => {
    const name =
      kind === 'mcp'
        ? autoKeyName(
            new Date(),
            keys.map(key => key.name),
          )
        : apiName;
    if (!name.trim()) return onError(new Error(t('Проверьте название ключа')));
    setBusy(true);
    try {
      const key = await api('/me/keys', { method: 'POST', body: { kind, name } });
      setRevealed(key);
      setCopied('');
      if (kind === 'personal') setApiName('');
      await load();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const revoke = async key => {
    if (!window.confirm(t('Отозвать ключ «{0}»? Всё, что подключено по нему, перестанет работать.', { 0: key.name })))
      return;
    setBusy(true);
    try {
      await api(`/me/keys/${key.id}`, { method: 'DELETE' });
      if (revealed?.id === key.id) setRevealed(null);
      await load();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const copy = async (value, which) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(which);
      setTimeout(() => setCopied(now => (now === which ? '' : now)), 2000);
    } catch (error) {
      onError(error);
    }
  };
  const base = crmBase(account, window.location.origin);
  const mcpToken = revealed?.kind === 'mcp' ? revealed.token : null;
  const line = mcpToken ? agentLine(mcpUrl(base), mcpToken) : '';
  const kinds = kindLabels();
  const copyRow = (label, value) => (
    <div className="keys-copy">
      <input className="field" readOnly aria-label={label} value={value} />
      <button type="button" className="btn" onClick={() => copy(value, 'key')}>
        <Copy size="sm" /> {copied === 'key' ? t('Скопировано') : t('Скопировать')}
      </button>
    </div>
  );
  return (
    <div className="settings-body integrations-page keys-page">
      <div className="settings-section-heading">
        <div>
          <h2>{t('Ключи API и MCP')}</h2>
        </div>
      </div>
      {can(auth, 'api.mcp') && (
        <section className="settings-card integrations-card">
          <div className="settings-card-title">
            <div>
              <h2>{t('Подключите своего ИИ-агента')}</h2>
              <p>{t('Это одна строка: скопируйте её и вставьте агенту в чат.')}</p>
            </div>
          </div>
          {mcpToken ? (
            <div className="keys-line">
              <div className="keys-copy">
                <textarea
                  className="field keys-command"
                  readOnly
                  rows={2}
                  ref={element => {
                    lineBox.current = element;
                    fitHeight(element);
                  }}
                  aria-label={t('Строка подключения')}
                  value={line}
                />
                <button type="button" className="btn btn-primary" onClick={() => copy(line, 'line')}>
                  <Copy size="sm" /> {copied === 'line' ? t('Скопировано') : t('Скопировать')}
                </button>
              </div>
              <p>{t('Вставьте строку в чат с агентом. Больше ничего делать не нужно.')}</p>
              <small className="keys-note">
                {t('Строку видно только сейчас: в ней ваш личный ключ. Не пересылайте её другим людям.')}
              </small>
            </div>
          ) : (
            <div className="keys-line">
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => issue('mcp')}>
                {t('Получить строку')}
              </button>
            </div>
          )}
          <div className="keys-can">
            <h3>{t('Что умеет агент')}</h3>
            <p>
              {t(
                'Пишете агенту обычными словами, а он находит сделки, собирает сводку, двигает этапы, ставит задачи и пишет примечания.',
              )}
            </p>
            <p>
              {t('Агент видит и делает только то, что разрешено вам, а в журнале его действия помечены «через MCP».')}
            </p>
          </div>
        </section>
      )}
      {can(auth, 'api.personal') && (
        <section className="settings-card integrations-card">
          <div className="settings-card-title">
            <div>
              <h2>{t('Ключ для своих скриптов')}</h2>
              <p>
                {t(
                  'Для выгрузок, сверок и других задач по расписанию. Скрипт видит и делает только то, что разрешено вам, а в журнале его действия помечены «через API».',
                )}
              </p>
            </div>
          </div>
          <form className="integrations-form" onSubmit={event => event.preventDefault()}>
            <label>
              {t('Название ключа')}
              <input
                className="field"
                value={apiName}
                onChange={event => setApiName(event.target.value)}
                maxLength={120}
                placeholder={t('Например, ноутбук')}
              />
            </label>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => issue('personal')}>
              <Add size="sm" /> {t('Выпустить ключ API')}
            </button>
          </form>
          {revealed?.kind === 'personal' && (
            <div className="keys-revealed">
              <strong>{t('Ключ «{0}»', { 0: revealed.name })}</strong>
              <p>{t('Ключ показываем один раз. Сохраните его сейчас.')}</p>
              {copyRow(t('Ключ'), revealed.token)}
            </div>
          )}
        </section>
      )}
      <section className="settings-card integrations-card">
        <div className="settings-card-title">
          <div>
            <h2>{t('Ваши ключи')}</h2>
          </div>
        </div>
        <div className="integrations-list">
          {keys.map(key => (
            <div className="integrations-row" key={key.id}>
              <div>
                <strong>
                  {key.name} · {kinds[key.kind] || key.kind}
                </strong>
                <small>
                  {key.prefix}… · {t('создан {0}', { 0: when(key.created_at) })}
                </small>
                <small>
                  {key.last_used_at ? t('использован {0}', { 0: when(key.last_used_at) }) : t('не использовался')}
                  {key.revoked_at ? ` · ${t('Отозван')}` : ''}
                </small>
              </div>
              {!key.revoked_at && (
                <button type="button" disabled={busy} onClick={() => revoke(key)} title={t('Отозвать ключ')}>
                  <Delete size="sm" /> {t('Отозвать')}
                </button>
              )}
            </div>
          ))}
          {!keys.length && <p className="integrations-empty">{t('Ключей пока нет.')}</p>}
        </div>
      </section>
    </div>
  );
}
