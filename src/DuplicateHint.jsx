import { quiet } from './quiet.js';
import { t } from './i18n.js';
import { useEffect, useState } from 'react';
import './duplicates.css';

// Предупреждение в форме новой записи: похожие уже есть — ссылка на них. Запрос — после паузы в наборе.
export function DuplicateHint({ api, kind, form, onOpen }) {
  const [found, setFound] = useState([]);
  const params = new URLSearchParams({ kind });
  for (const key of ['name', 'phone', 'email', 'website', 'company_id'])
    if (form[key]) params.set(key, String(form[key]).trim());
  const digits = String(form.phone || '').replace(/\D/g, '');
  const worth = digits.length >= 7 || /@.+\./.test(form.email || '') || String(form.name || '').trim().length >= 3;
  const query = worth ? params.toString() : '';
  useEffect(() => {
    if (!query) {
      setFound([]);
      return;
    }
    let live = true;
    const timer = setTimeout(
      () =>
        api('/duplicates/similar?' + query)
          .then(list => live && setFound(list))
          .catch(quiet('похожие записи')),
      400,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, query]);
  if (!found.length) return null;
  return (
    <div className="dupe-hint" role="status">
      <b>
        {t('Похоже, такая')} {kind === 'contact' ? t('запись') : t('компания')} {t('уже есть:')}
      </b>
      {found.map(item => (
        <button type="button" key={item.id} onClick={() => onOpen(item.id)}>
          {item.name}
          <small>{item.reasons.join(', ')}</small>
        </button>
      ))}
    </div>
  );
}
