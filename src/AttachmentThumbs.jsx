import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import { Close } from './icons.jsx';
import FileTypeIcon from './file-type.jsx';
import { appPath } from './app-base.js';
import { tiltMove, tiltLeave } from './thumb-tilt.js';
import './attachments.css';

// today CRM: картинки (PNG, JPEG, GIF, WebP) сразу миниатюрой; клик — поверх страницы по размеру окна
// (клик по картинке — исходный размер с прокруткой и обратно), закрывается кликом вне картинки или Esc. Остальные файлы — ссылкой на скачивание.
const isImage = file =>
  /^image\/(png|jpeg|gif|webp)$/.test(file.mime_type || '') ||
  (!file.mime_type && /\.(png|jpe?g|gif|webp)$/i.test(file.filename || ''));

export default function AttachmentThumbs({ files = [] }) {
  const [open, setOpen] = useState(null);
  const [fit, setFit] = useState(true);
  const show = file => {
    setFit(true);
    setOpen(file);
  };
  useEffect(() => {
    if (!open) return;
    const key = e => {
      if (e.key === 'Escape') setOpen(null);
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [open]);
  if (!files.length) return null;
  const images = files.filter(isImage),
    others = files.filter(f => !isImage(f));
  return (
    <div className="attachment-thumbs">
      {images.length > 0 && (
        <div className="attachment-thumbs-images">
          {images.map(file => (
            <button
              type="button"
              key={file.id}
              className="attachment-thumb"
              title={file.filename}
              onPointerMove={tiltMove}
              onPointerLeave={tiltLeave}
              onClick={e => {
                e.stopPropagation();
                show(file);
              }}
            >
              {/* уменьшенная копия ~20 КБ вместо фото в мегабайты; целиком — в окне по щелчку */}
              <img
                src={appPath(`/api/attachments/${file.id}/preview`)}
                alt={file.filename}
                loading="lazy"
                decoding="async"
              />
            </button>
          ))}
        </div>
      )}
      {others.length > 0 && (
        <span className="timeline-task-files">
          {others.map(file => (
            <a key={file.id} href={appPath(`/api/attachments/${file.id}/download`)} onClick={e => e.stopPropagation()}>
              <FileTypeIcon file={file} size="sm" />
              {file.filename}
            </a>
          ))}
        </span>
      )}
      {open && (
        <div
          className="image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={open.filename}
          onClick={() => setOpen(null)}
        >
          <figure onClick={e => e.stopPropagation()}>
            <img
              className={fit ? 'fit' : ''}
              src={appPath(`/api/attachments/${open.id}/view`)}
              alt={open.filename}
              title={fit ? t('Исходный размер') : t('Уместить в окно')}
              onClick={() => setFit(v => !v)}
            />
          </figure>
          <div className="image-lightbox-bar" onClick={e => e.stopPropagation()}>
            <span>{open.filename}</span>
            <button type="button" onClick={() => setFit(v => !v)}>
              {fit ? t('Исходный размер') : t('Уместить в окно')}
            </button>
            <a href={appPath(`/api/attachments/${open.id}/download`)}>{t('Скачать')}</a>
          </div>
          <button
            type="button"
            className="image-lightbox-close"
            aria-label={t('Закрыть')}
            onClick={() => setOpen(null)}
          >
            <Close size="lg" />
          </button>
        </div>
      )}
    </div>
  );
}
