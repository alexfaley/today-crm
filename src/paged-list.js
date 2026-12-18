// today CRM: любой список с сервера страницами (X-Total-Count, X-Next-Offset — server/paging.js). Первая страница
// приходит сразу, следующие — по more(); revision перечитывает список, сохраняя, сколько уже было на экране.
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { apiPage } from './api.js';

const RELOAD_MAX = 3000;

// path — адрес с параметрами («/inbox?pipeline_id=3&state=pending»); limit и offset добавляются здесь
export function usePagedList(path, { pageSize = 100, revision = 0, enabled = true } = {}) {
  const [result, setResult] = useState({ items: [], total: 0, next: null }),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(''),
    [loadedPath, setLoadedPath] = useState(null),
    seq = useRef(0);
  const join = path.includes('?') ? '&' : '?';
  const load = async (offset, keep) => {
    const mine = ++seq.current;
    setLoading(true);
    setError('');
    try {
      const limit = keep ? Math.min(RELOAD_MAX, Math.max(pageSize, result.items.length)) : pageSize;
      const page = await apiPage(`${path}${join}limit=${limit}&offset=${offset}`);
      if (mine !== seq.current) return;
      setResult(prev => (offset ? { ...page, items: [...prev.items, ...page.items] } : page));
      setLoadedPath(path);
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
  }, [path, enabled]);
  useEffect(() => {
    if (enabled && revision) reread();
  }, [revision, enabled]);
  return {
    ...result,
    loading,
    error,
    ready: loadedPath === path,
    more: () => {
      if (result.next != null && !loading) load(result.next, false);
    },
    reload: () => load(0, true),
  };
}
