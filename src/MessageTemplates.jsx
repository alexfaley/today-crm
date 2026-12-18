import { useEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { apiPage } from './api.js';
import { useDismiss } from './use-dismiss.js';
import { fillMessageTemplate } from './message-template.js';
import './message-templates.css';

const PAGE_SIZE = 20;
export function TemplateList({ path, onPick, onError, values }) {
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    apiPage(`${path}?offset=${offset}&limit=${PAGE_SIZE}`)
      .then(result => {
        if (live) setPage(result);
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
  }, [path, offset, onError]);
  if (failed) return <p role="alert">{t('Не удалось загрузить шаблоны')}</p>;
  if (!page) return <p role="status">{t('Загрузка…')}</p>;
  if (!page.total) return <p>{t('Шаблонов пока нет')}</p>;
  const move = next => {
    setPage(null);
    setOffset(next);
  };
  return (
    <>
      {page.items.map(row => {
        const text = values ? fillMessageTemplate(row.text, values) : row.text;
        return (
          <button type="button" className="template-choice" key={row.id} onClick={() => onPick(row, text)}>
            <b>{row.name}</b>
            <span>{text}</span>
          </button>
        );
      })}
      {(offset > 0 || page.next != null) && (
        <div className="template-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={!offset}
            onClick={() => move(Math.max(0, offset - PAGE_SIZE))}
          >
            {t('Назад')}
          </button>
          <button type="button" className="btn btn-sm" disabled={page.next == null} onClick={() => move(page.next)}>
            {t('Далее')}
          </button>
        </div>
      )}
    </>
  );
}

export default function MessageTemplates({ values, onInsert, onError, disabled }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useDismiss(open, () => setOpen(false), box, { escapeFirst: true });
  return (
    <div className="chat-templates" ref={box}>
      <button
        type="button"
        className="btn btn-sm"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(value => !value)}
      >
        {t('Шаблоны')}
      </button>
      {open && (
        <div className="menu-panel template-list" role="dialog" aria-label={t('Шаблоны сообщений')}>
          <TemplateList
            path="/message-templates"
            values={values}
            onError={onError}
            onPick={(_, text) => {
              setOpen(false);
              onInsert(text);
            }}
          />
        </div>
      )}
    </div>
  );
}
