import { useState } from 'react';
import { t } from './i18n.js';
import { TemplateList } from './MessageTemplates.jsx';

const PATH = '/settings/message-templates';

export default function MessageTemplateSettings({ api, onError }) {
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const close = () => {
    setDraft(null);
    setDeleting(false);
  };
  const save = async method => {
    if (saving) return;
    setSaving(true);
    try {
      await api(PATH + (draft.id ? '/' + draft.id : ''), {
        method,
        body:
          method === 'DELETE'
            ? undefined
            : { name: draft.name, text: draft.text, sort_order: Number(draft.sort_order) },
      });
      close();
    } catch (error) {
      onError?.(error);
    } finally {
      setSaving(false);
    }
  };
  const field = key => ({
    value: draft[key],
    onChange: event => setDraft({ ...draft, [key]: event.target.value }),
  });
  return (
    <div className="settings-body">
      <div className="settings-section-heading">
        <h2>{t('Шаблоны сообщений')}</h2>
        {!draft && (
          <button
            className="btn btn-primary"
            type="button"
            onClick={() => setDraft({ name: '', text: '', sort_order: 0 })}
          >
            {t('Добавить шаблон')}
          </button>
        )}
      </div>
      <section className="settings-card">
        {!draft ? (
          <div className="template-list">
            <TemplateList path={PATH} onPick={setDraft} onError={onError} />
          </div>
        ) : (
          <form
            className="template-editor"
            onSubmit={event => {
              event.preventDefault();
              if (!deleting) save(draft.id ? 'PATCH' : 'POST');
            }}
          >
            <label>
              {t('Название')}
              <input className="field" autoFocus required maxLength={120} {...field('name')} />
            </label>
            <label>
              {t('Текст сообщения')}
              <textarea className="field" rows={6} required maxLength={4096} {...field('text')} />
            </label>
            <small>
              {t(
                'В черновике {имя} заменится именем контакта, {менеджер} — вашим именем, {сделка} — названием сделки.',
              )}
            </small>
            <label>
              {t('Порядок в списке')}
              <input className="field" type="number" min="0" step="1" required {...field('sort_order')} />
            </label>
            {deleting ? (
              <div className="template-actions">
                <span>{t('Удалить шаблон?')}</span>
                <button className="btn btn-danger" type="button" disabled={saving} onClick={() => save('DELETE')}>
                  {t('Удалить')}
                </button>
                <button className="btn" type="button" disabled={saving} onClick={() => setDeleting(false)}>
                  {t('Отмена')}
                </button>
              </div>
            ) : (
              <div className="template-actions">
                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={saving || !draft.name.trim() || !draft.text.trim()}
                >
                  {t('Сохранить')}
                </button>
                <button className="btn" type="button" disabled={saving} onClick={close}>
                  {t('Отмена')}
                </button>
                {draft.id && (
                  <button className="btn" type="button" disabled={saving} onClick={() => setDeleting(true)}>
                    {t('Удалить шаблон')}
                  </button>
                )}
              </div>
            )}
          </form>
        )}
      </section>
    </div>
  );
}
