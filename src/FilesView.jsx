import { t, intlLocale } from './i18n.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Download, Attach, Upload, Close } from './icons.jsx';
import FileTypeIcon from './file-type.jsx';
import './files.css';
import { appPath } from './app-base.js';
import Select from './Select.jsx';

const labels = { deal: 'Сделка', contact: t('Контакт'), company: t('Компания') };
function size(bytes) {
  if (bytes < 1024) return t('{0} Б', { 0: bytes });
  if (bytes < 1024 * 1024) return t('{0} КБ', { 0: Math.round(bytes / 1024) });
  return t('{0} МБ', { 0: (bytes / 1048576).toFixed(1) });
}
const DATE_TIME = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' };
function date(value) {
  if (!value) return '—';
  return new Date(value.replace(' ', 'T')).toLocaleString(intlLocale(), DATE_TIME);
}

export default function FilesView({ api, search, onOpen, onError, onCount, uploadOpen, onCloseUpload }) {
  const [page, setPage] = useState(1),
    [kind, setKind] = useState('all'),
    [result, setResult] = useState({ items: [], total: 0, pages: 1 }),
    [reload, setReload] = useState(0);
  const [targetKind, setTargetKind] = useState('deal'),
    [targetQuery, setTargetQuery] = useState(''),
    [targets, setTargets] = useState([]),
    [targetId, setTargetId] = useState(''),
    [file, setFile] = useState(null),
    [busy, setBusy] = useState(false);
  const input = useRef(null);
  useEffect(() => {
    setPage(1);
  }, [search, kind]);
  const reportError = useEffectEvent(error => onError(error)),
    reportCount = useEffectEvent(total => onCount(total));
  useEffect(() => {
    let active = true;
    api(`/files?page=${page}&kind=${kind}&q=${encodeURIComponent(search)}`)
      .then(data => {
        if (active) {
          setResult(data);
          reportCount(data.total);
        }
      })
      .catch(error => {
        if (active) reportError(error);
      });
    return () => {
      active = false;
    };
  }, [api, page, kind, search, reload]);
  useEffect(() => {
    if (!uploadOpen) return;
    let active = true;
    const timer = setTimeout(
      () =>
        api(`/file-targets?kind=${targetKind}&q=${encodeURIComponent(targetQuery)}`)
          .then(rows => {
            if (active) setTargets(rows);
          })
          .catch(error => {
            if (active) reportError(error);
          }),
      150,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, uploadOpen, targetKind, targetQuery]);
  const upload = async event => {
    event.preventDefault();
    if (!targetId || !file) return;
    if (!file.size || file.size > 15 * 1024 * 1024) {
      onError(new Error(t('Файл должен быть непустым и не больше 15 МБ')));
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(appPath(`/api/attachments/${targetKind}/${targetId}`), {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-file-name': encodeURIComponent(file.name),
          'x-file-type': file.type || 'application/octet-stream',
        },
        body: file,
      });
      if (!response.ok)
        throw new Error((await response.json().catch(() => ({}))).error || t('Ошибка {0}', { 0: response.status }));
      setFile(null);
      setTargetId('');
      setTargetQuery('');
      if (input.current) input.current.value = '';
      onCloseUpload();
      setReload(value => value + 1);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="files-page">
      <div className="files-filters">
        <span>
          {result.total}{' '}
          {result.total === 1
            ? t('файл')
            : result.total % 10 >= 2 && result.total % 10 <= 4 && (result.total % 100 < 12 || result.total % 100 > 14)
              ? t('файла')
              : t('файлов')}
        </span>
        <label>
          {t('Связано с')}{' '}
          <Select className="field" value={kind} onChange={event => setKind(event.target.value)}>
            <option value="all">{t('Все записи')}</option>
            <option value="deal">{t('Сделки')}</option>
            <option value="contact">{t('Контакты')}</option>
            <option value="company">{t('Компании')}</option>
          </Select>
        </label>
      </div>
      <div className="files-table">
        <div className="files-row files-head">
          <span>{t('НАЗВАНИЕ')}</span>
          <span>{t('ВЛАДЕЛЕЦ')}</span>
          <span>{t('ИСТОЧНИК')}</span>
          <span>{t('СВЯЗАННАЯ ЗАПИСЬ')}</span>
          <span>{t('ТИП')}</span>
          <span>{t('РАЗМЕР')}</span>
          <span>{t('ДАТА СОЗДАНИЯ')}</span>
        </div>
        {result.items.map(item => (
          <div className="files-row" key={item.id}>
            <div className="files-name">
              <FileTypeIcon file={item} size="md" />
              <a href={appPath(`/api/attachments/${item.id}/download`)} download={item.filename} title={item.filename}>
                {item.filename}
              </a>
              <a
                className="files-download"
                href={appPath(`/api/attachments/${item.id}/download`)}
                download={item.filename}
                aria-label={t('Скачать {0}', { 0: item.filename })}
              >
                <Download size="sm" />
              </a>
            </div>
            <span>{item.author || '—'}</span>
            <span>today CRM</span>
            <button className="files-related" onClick={() => onOpen(item.entity_type, item.entity_id)}>
              {labels[item.entity_type]}: {item.entity_name}
            </button>
            <span>{item.filename.split('.').at(-1).toLowerCase()}</span>
            <span>{size(item.byte_size)}</span>
            <time>{date(item.created_at)}</time>
          </div>
        ))}
        {!result.items.length && (
          <div className="files-empty">
            <Attach size="xl" />
            <strong>{search ? t('Файлы не найдены') : t('Файлов пока нет')}</strong>
            <span>{search ? t('Попробуйте другой запрос') : t('Прикрепите файл к сделке, контакту или компании')}</span>
          </div>
        )}
      </div>
      <div className="files-footer">
        <span>
          {result.total ? `${(page - 1) * 50 + 1}–${Math.min(page * 50, result.total)}` : '0'} {t('из')} {result.total}
        </span>
        <button disabled={page === 1} onClick={() => setPage(page - 1)}>
          ←
        </button>
        <span>
          {page} / {result.pages}
        </span>
        <button disabled={page >= result.pages} onClick={() => setPage(page + 1)}>
          →
        </button>
      </div>
      {uploadOpen && (
        <div
          className="files-upload-backdrop"
          onMouseDown={event => {
            if (event.target === event.currentTarget) onCloseUpload();
          }}
        >
          <section className="files-upload-dialog" role="dialog" aria-modal="true" aria-label={t('Добавить файл')}>
            <header>
              <h2>{t('Добавить файл')}</h2>
              <button onClick={onCloseUpload} aria-label={t('Закрыть')}>
                <Close size="md" />
              </button>
            </header>
            <form onSubmit={upload}>
              <label>
                {t('К какой записи прикрепить')}
                <Select
                  className="field"
                  value={targetKind}
                  onChange={event => {
                    setTargetKind(event.target.value);
                    setTargetId('');
                    setTargetQuery('');
                  }}
                >
                  <option value="deal">{t('Сделка')}</option>
                  <option value="contact">{t('Контакт')}</option>
                  <option value="company">{t('Компания')}</option>
                </Select>
              </label>
              <label>
                {t('Найти запись')}
                <input
                  className="field"
                  value={targetQuery}
                  onChange={event => {
                    setTargetQuery(event.target.value);
                    setTargetId('');
                  }}
                  placeholder={t('Название записи')}
                />
              </label>
              <label>
                {t('Запись')}
                <Select className="field" required value={targetId} onChange={event => setTargetId(event.target.value)}>
                  <option value="">{t('Выберите запись')}</option>
                  {targets.map(target => (
                    <option key={target.id} value={target.id}>
                      {target.name}
                    </option>
                  ))}
                </Select>
              </label>
              <label>
                {t('Файл')}
                <input ref={input} type="file" required onChange={event => setFile(event.target.files?.[0] || null)} />
              </label>
              <footer>
                <button type="button" onClick={onCloseUpload}>
                  {t('Отмена')}
                </button>
                <button className="btn btn-primary" disabled={busy || !targetId || !file}>
                  <Upload size="sm" />
                  {busy ? t('Загружаем…') : t('Добавить файл')}
                </button>
              </footer>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
