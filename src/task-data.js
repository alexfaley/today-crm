// today CRM: задачи с сервера по вкладке, фильтру и поиску (server/task-query.js), страницами.
// Браузер держит только то, что на экране; общее число приходит с сервера (X-Total-Count).
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { apiPage } from './api.js';

// query — строка параметров (taskParams(...).toString()); revision — меняется после любой правки задач
export function useTaskQuery(query, { pageSize = 100, revision = 0, enabled = true } = {}) {
  const [result, setResult] = useState({ items: [], total: 0, next: null }),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(''),
    seq = useRef(0);
  const load = async (offset = 0, keep = false) => {
    const mine = ++seq.current;
    setLoading(true);
    setError('');
    try {
      // после правки перечитываем столько, сколько уже было на экране, чтобы список не прыгал вверх
      const limit = keep ? Math.max(pageSize, result.items.length) : pageSize;
      const page = await apiPage(`/tasks?${query}&limit=${limit}&offset=${offset}`);
      if (mine !== seq.current) return;
      setResult(prev => (offset ? { ...page, items: [...prev.items, ...page.items] } : page));
    } catch (e) {
      if (mine === seq.current) setError(e.message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };
  const fresh = useEffectEvent(() => load(0, false));
  const reread = useEffectEvent(() => load(0, true));
  useEffect(() => {
    if (enabled) fresh();
  }, [query, enabled]);
  useEffect(() => {
    if (enabled && revision) reread();
  }, [revision, enabled]);
  return {
    ...result,
    loading,
    error,
    more: () => {
      if (result.next != null && !loading) load(result.next);
    },
  };
}
