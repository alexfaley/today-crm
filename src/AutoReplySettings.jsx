import { useEffect, useState } from 'react';
import { t } from './i18n.js';
import { apiPage } from './api.js';
import './message-templates.css';

const PATH = '/settings/auto-replies';
const PAGE = 20;
const condition = kind => (kind === 'first' ? t('Первое сообщение нового собеседника') : t('Ключевые слова'));
const empty = { integration_id: '', kind: 'first', keywords: '', text: '', enabled: true, sort_order: 0 };

function Rules({ api, onPick, onError }) {
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    Promise.all([apiPage(`${PATH}?limit=${PAGE}&offset=${offset}`), api('/integrations/links')])
      .then(([rules, links]) => {
        if (live) setPage({ ...rules, accounts: links.filter(l => l.kind === 'messaging') });
      })
      .catch(error => {
        if (live) {
          setFailed(true);
          onError?.(error);
        }
      });
    return () => {
      live = false;
    };
  }, [api, offset, onError]);
  if (failed) return <p role="alert">{t('Не удалось загрузить правила')}</p>;
  if (!page) return <p role="status">{t('Загрузка…')}</p>;
  const move = to => {
    setPage(null);
    setOffset(to);
  };
  const edit = row =>
    onPick({ ...row, integration_id: row.integration_id ?? '', keywords: row.keywords.join('\n') }, page.accounts);
  return (
    <>
      <div className="settings-section-heading">
        <div>
          <h2>{t('Автоответы')}</h2>
          <p>
            {t(
              'Сработает первое подходящее правило в списке. Каждый собеседник получит не больше одного автоответа в час с каждого аккаунта.',
            )}
          </p>
        </div>
        <button className="btn btn-primary" type="button" onClick={() => onPick(empty, page.accounts)}>
          {t('Добавить правило')}
        </button>
      </div>
      <section className="settings-card">
        <div className="template-list">
          {!page.items.length && <p>{t('Правил пока нет')}</p>}
          {page.items.map(row => (
            <button type="button" key={row.id} className="template-choice" onClick={() => edit(row)}>
              <b>
                {row.sort_order} · {condition(row.kind)} · {row.enabled ? t('Включено') : t('Выключено')}
              </b>
              <span>
                {row.integration_id == null
                  ? t('Все аккаунты')
                  : page.accounts.find(a => a.id === row.integration_id)?.name}
                {row.keywords.length > 0 && ' · ' + row.keywords.join(', ')}
              </span>
              <span>{row.text}</span>
            </button>
          ))}
          {(offset > 0 || page.next != null) && (
            <div className="template-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={!offset}
                onClick={() => move(Math.max(0, offset - PAGE))}
              >
                {t('Назад')}
              </button>
              <button type="button" className="btn btn-sm" disabled={page.next == null} onClick={() => move(page.next)}>
                {t('Далее')}
              </button>
            </div>
          )}
        </div>
      </section>
    </>
  );
}

export default function AutoReplySettings({ api, onError }) {
  const [draft, setDraft] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const close = () => {
    setDraft(null);
    setDeleting(false);
  };
  if (!draft)
    return (
      <div className="settings-body">
        <Rules
          api={api}
          onPick={(rule, list) => {
            setDraft(rule);
            setAccounts(list);
          }}
          onError={onError}
        />
      </div>
    );
  const field = key => ({ value: draft[key], onChange: event => setDraft({ ...draft, [key]: event.target.value }) });
  const keywords =
    draft.kind === 'keywords'
      ? draft.keywords
          .split('\n')
          .map(s => s.trim())
          .filter(Boolean)
      : [];
  const save = async method => {
    if (saving) return;
    setSaving(true);
    try {
      await api(PATH + (draft.id ? '/' + draft.id : ''), {
        method,
        body:
          method === 'DELETE'
            ? undefined
            : {
                kind: draft.kind,
                text: draft.text,
                keywords,
                enabled: draft.enabled,
                sort_order: Number(draft.sort_order),
                integration_id: Number(draft.integration_id) || null,
              },
      });
      close();
    } catch (error) {
      onError?.(error);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="settings-body">
      <div className="settings-section-heading">
        <h2>{t('Автоответы')}</h2>
      </div>
      <section className="settings-card">
        <form
          className="template-editor"
          onSubmit={event => {
            event.preventDefault();
            if (!deleting) save(draft.id ? 'PATCH' : 'POST');
          }}
        >
          <label>
            {t('Аккаунт')}
            <select className="field" {...field('integration_id')}>
              <option value="">{t('Все аккаунты')}</option>
              {accounts.map(a => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('Когда отвечать')}
            <select className="field" {...field('kind')}>
              <option value="first">{condition('first')}</option>
              <option value="keywords">{condition('keywords')}</option>
            </select>
          </label>
          {draft.kind === 'keywords' && (
            <label>
              {t('Ключевые слова')}
              <textarea className="field" rows={4} required {...field('keywords')} />
              <small>
                {t(
                  'По одному слову или фразе на строку, до 50 строк по 120 знаков. Регистр и разница между «е» и «ё» не важны.',
                )}
              </small>
            </label>
          )}
          <label>
            {t('Текст сообщения')}
            <textarea className="field" rows={6} required maxLength={4096} {...field('text')} />
            <small>
              {t(
                '{имя} — собеседник, {менеджер} — ответственный, {сделка} — название сделки. Если данных нет, подстановка останется пустой.',
              )}
            </small>
          </label>
          <label>
            {t('Порядок в списке')}
            <input type="number" className="field" min="0" step="1" required {...field('sort_order')} />
          </label>
          <label>
            <span>
              <input
                type="checkbox"
                className="check"
                checked={draft.enabled}
                onChange={event => setDraft({ ...draft, enabled: event.target.checked })}
              />{' '}
              {t('Правило включено')}
            </span>
          </label>
          <div className="template-actions">
            {deleting ? (
              <>
                <span>{t('Удалить правило?')}</span>
                <button className="btn btn-danger" type="button" disabled={saving} onClick={() => save('DELETE')}>
                  {t('Удалить')}
                </button>
                <button className="btn" type="button" disabled={saving} onClick={() => setDeleting(false)}>
                  {t('Отмена')}
                </button>
              </>
            ) : (
              <>
                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={saving || !draft.text.trim() || (draft.kind === 'keywords' && !keywords.length)}
                >
                  {t('Сохранить')}
                </button>
                <button className="btn" type="button" disabled={saving} onClick={close}>
                  {t('Отмена')}
                </button>
                {draft.id && (
                  <button className="btn" type="button" disabled={saving} onClick={() => setDeleting(true)}>
                    {t('Удалить правило')}
                  </button>
                )}
              </>
            )}
          </div>
        </form>
      </section>
    </div>
  );
}
