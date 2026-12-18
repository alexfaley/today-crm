import { useEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { api } from './api.js';
import { CUSTOM_SKIN_ANCHOR } from './settings-anchor.js';
import { loadCustomSkin, setCustomSkin, setSkin, useCustomSkin, useSkin } from './skins/skin.js';

// свой скин («загрузить скин» в настройках): архив ZIP со skin.json и картинками или сами файлы.
// Браузер сразу проверяет скин и пишет, что не так; сервер проверяет заново и пересохраняет картинки. Скин видит только
// тот, кто его загрузил. Разбор архива грузится отдельным файлом, только когда человек выбрал файлы.
export default function CustomSkinRow({ onError }) {
  const custom = useCustomSkin(),
    skin = useSkin();
  const [errors, setErrors] = useState([]);
  const [busy, setBusy] = useState(false);
  const input = useRef(null);
  useEffect(() => {
    loadCustomSkin().catch(onError);
  }, [onError]);

  const upload = async files => {
    setErrors([]);
    setBusy(true);
    try {
      const { readSkinUpload, sendSkin } = await import('./skins/skin-upload.js');
      const read = await readSkinUpload(files);
      if (read.errors) return setErrors(read.errors);
      setCustomSkin(await sendSkin(read.skin, read.files));
      setSkin('custom');
    } catch (error) {
      setErrors([error.message]);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };
  const remove = async () => {
    if (!window.confirm(t('Удалить свой скин «{0}»? Картинки скина сотрутся.', { 0: custom.name }))) return;
    try {
      await api('/me/custom-skin', { method: 'DELETE' });
      setCustomSkin(null);
    } catch (error) {
      onError(error);
    }
  };

  return (
    <div className="settings-form-row custom-skin-row" id={CUSTOM_SKIN_ANCHOR}>
      <span>{t('Свой скин')}</span>
      <span className="custom-skin-body">
        {custom && (
          <span className="custom-skin-name">
            {custom.name}
            {custom.author && (
              <span className="custom-skin-author">
                {' · '}
                {custom.authorUrl ? (
                  <a href={custom.authorUrl} target="_blank" rel="noopener noreferrer nofollow">
                    {custom.author}
                  </a>
                ) : (
                  custom.author
                )}
              </span>
            )}
          </span>
        )}
        <span className="custom-skin-actions">
          {custom && skin !== 'custom' && (
            <button type="button" className="btn" onClick={() => setSkin('custom')}>
              {t('Включить')}
            </button>
          )}
          <button type="button" className="btn" disabled={busy} onClick={() => input.current?.click()}>
            {busy ? t('Загружаем…') : custom ? t('Заменить') : t('Загрузить скин')}
          </button>
          {custom && (
            <button type="button" className="btn btn-danger" onClick={remove}>
              {t('Удалить')}
            </button>
          )}
        </span>
        <input
          ref={input}
          type="file"
          hidden
          multiple
          accept=".zip,.json,.png,.jpg,application/zip,application/json,image/png,image/jpeg"
          aria-label={t('Файлы скина')}
          onChange={event => event.target.files.length && upload(event.target.files)}
        />
        <span className="custom-skin-hint">
          {t('Архив ZIP со skin.json и картинками или сами файлы. Скин видите только вы, на телефоне обычный вид.')}
        </span>
        {errors.length > 0 && (
          <ul className="custom-skin-errors" role="alert">
            {errors.map(error => (
              <li key={error}>{error}</li>
            ))}
          </ul>
        )}
      </span>
    </div>
  );
}
