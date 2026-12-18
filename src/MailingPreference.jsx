import { useEffect, useState } from 'react';
import { t } from './i18n.js';

export default function MailingPreference({ api, dealId, thread, onError }) {
  const [item, setItem] = useState(null);
  const [saving, setSaving] = useState(false);
  const path = '/deals/' + dealId + '/mailing-contact?thread=' + encodeURIComponent(thread);
  useEffect(() => {
    let live = true;
    api(path)
      .then(row => live && setItem(row))
      .catch(error => live && onError?.(error));
    return () => {
      live = false;
    };
  }, [api, path, onError]);
  if (!item?.available) return null;
  const change = async event => {
    setSaving(true);
    try {
      setItem(await api(path, { method: 'PUT', body: { contact_id: item.contact_id, blocked: event.target.checked } }));
    } catch (error) {
      onError?.(error);
    } finally {
      setSaving(false);
    }
  };
  return (
    <label title={item.contact_name}>
      <input className="check" type="checkbox" checked={item.blocked} disabled={saving} onChange={change} />{' '}
      {t('Не писать рассылки')}
    </label>
  );
}
