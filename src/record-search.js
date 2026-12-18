// today CRM: поиск контактов и компаний по всей базе на сервере, постранично.
// В браузер больше не грузится «весь список»: на десятках тысяч записей он не помещался, и сервер отдавал 500 последних.
import { intlLocale } from './i18n.js';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { apiPage } from './api.js';

export const RECORD_PAGE = 30;
export const recordPaths = { contact: '/contacts', company: '/companies' };
export const formatCount = n => new Intl.NumberFormat(intlLocale()).format(n);

// active — искать ли сейчас (меню открыто); пустой запрос — последние записи
export function useRecordSearch(kind, query, active = true) {
  const [result, setResult] = useState({ items: [], total: 0, next: null }),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(''),
    seq = useRef(0);
  const load = async (q, offset = 0) => {
    const mine = ++seq.current;
    setLoading(true);
    setError('');
    try {
      const text = q.trim();
      const page = await apiPage(
        `${recordPaths[kind]}?limit=${RECORD_PAGE}&offset=${offset}${text ? '&q=' + encodeURIComponent(text) : ''}`,
      );
      if (mine !== seq.current) return;
      setResult(prev => (offset ? { ...page, items: [...prev.items, ...page.items] } : page));
    } catch (e) {
      if (mine === seq.current) setError(e.message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };
  const search = useEffectEvent(q => load(q));
  useEffect(() => {
    if (!active) {
      seq.current++;
      return;
    }
    const timer = setTimeout(() => search(query), query ? 200 : 0);
    return () => clearTimeout(timer);
  }, [active, query]);
  return { ...result, loading, error, more: () => result.next != null && load(query, result.next) };
}
