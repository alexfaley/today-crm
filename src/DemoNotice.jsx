import { t } from './i18n.js';
import { useState } from 'react';
import { readLocal, writeLocal } from './storage.js';

// today CRM: публичное демо — уведомление «вымышленные данные, только просмотр» окошком внизу, как согласие на cookie.
// Показывается один раз: после «Понятно» запоминается в браузере.
const KEY = 'today.demoNotice.seen';
const seen = () => readLocal(KEY) === '1';

export default function DemoNotice() {
  const [open, setOpen] = useState(() => !seen());
  if (!open) return null;
  const close = () => {
    writeLocal(KEY, '1');
    setOpen(false);
  };
  return (
    <aside className="demo-notice" role="dialog" aria-label={t('Демо today CRM')}>
      <p>
        <b>{t('Демо today CRM')}</b> {t('— вымышленные данные, только просмотр. Изменения не сохраняются.')}
      </p>
      <button type="button" className="btn btn-primary" onClick={close}>
        {t('Понятно')}
      </button>
    </aside>
  );
}
