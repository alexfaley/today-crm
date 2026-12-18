import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Close } from './icons.jsx';
import { dealCardFieldOptions, defaultDealCardFields } from './deal-card-layout.js';
import './deal-card-layout.css';

export default function DealCardLayoutEditor({
  pipelineName,
  fields,
  showAvatar = true,
  customFields = [],
  onClose,
  onSave,
}) {
  const [draft, setDraft] = useState(fields),
    [avatar, setAvatar] = useState(showAvatar),
    [saving, setSaving] = useState(false);
  useEffect(() => {
    setDraft(fields);
    setAvatar(showAvatar);
  }, [fields, showAvatar]);
  const options = [
    ...dealCardFieldOptions,
    ...customFields
      .filter(field => field.entity_type === 'deal')
      .map(field => [`field:${field.id}`, t('Поле · {0}', { 0: field.name })]),
  ];
  const label = key => {
    const hit = options.find(([option]) => option === key);
    return hit ? hit[1] || key : key;
  };
  const move = (index, direction) =>
    setDraft(current => {
      const next = [...current],
        other = index + direction;
      if (other < 0 || other >= next.length) return current;
      [next[index], next[other]] = [next[other], next[index]];
      return next;
    });
  const toggle = key =>
    setDraft(current =>
      current.includes(key)
        ? current.length > 1
          ? current.filter(item => item !== key)
          : current
        : current.length < 7
          ? [...current, key]
          : current,
    );
  return (
    <>
      <button className="deal-card-layout-scrim" aria-label={t('Закрыть настройку карточки')} onClick={onClose} />
      <section className="deal-card-layout-panel" aria-label={t('Внешний вид карточки')}>
        <header>
          <div>
            <h2>{t('Внешний вид карточки')}</h2>
            <p>{pipelineName || t('Текущая воронка')}</p>
          </div>
          <button aria-label={t('Закрыть')} onClick={onClose}>
            <Close size="md" />
          </button>
        </header>
        <div className="deal-card-layout-body">
          <p>{t('Выберите до 7 полей и расположите их в нужном порядке. Название сделки показывается всегда.')}</p>
          <label className="deal-card-avatar-option">
            <input
              className="check"
              type="checkbox"
              checked={avatar}
              onChange={event => setAvatar(event.target.checked)}
            />{' '}
            {t('Показывать аватар контакта')}
          </label>
          <h3>{t('ПОЛЯ НА КАРТОЧКЕ')}</h3>
          {draft.map((key, index) => (
            <div className="deal-card-layout-row" key={key}>
              <span>
                {index + 1}. {label(key)}
              </span>
              <button
                aria-label={t('Поднять {0}', { 0: label(key) })}
                disabled={index === 0}
                onClick={() => move(index, -1)}
              >
                <ArrowUp size="sm" />
              </button>
              <button
                aria-label={t('Опустить {0}', { 0: label(key) })}
                disabled={index === draft.length - 1}
                onClick={() => move(index, 1)}
              >
                <ArrowDown size="sm" />
              </button>
              <button
                aria-label={t('Убрать {0}', { 0: label(key) })}
                disabled={draft.length === 1}
                onClick={() => toggle(key)}
              >
                <Close size="sm" />
              </button>
            </div>
          ))}
          <h3>{t('ДОБАВИТЬ ПОЛЕ')}</h3>
          <div className="deal-card-layout-add">
            {options
              .filter(([key]) => !draft.includes(key))
              .map(([key, title]) => (
                <button key={key} disabled={draft.length >= 7} onClick={() => toggle(key)}>
                  + {title}
                </button>
              ))}
          </div>
        </div>
        <footer>
          <button
            onClick={() => {
              setDraft(defaultDealCardFields);
              setAvatar(true);
            }}
          >
            {t('По умолчанию')}
          </button>
          <button
            className="btn btn-primary"
            disabled={saving}
            onClick={async () => {
              setSaving(true);
              try {
                await onSave({ fields: draft, showAvatar: avatar });
              } finally {
                setSaving(false);
              }
            }}
          >
            {t('Сохранить')}
          </button>
        </footer>
      </section>
    </>
  );
}
