// today CRM: сделки с сервера по воронке, фильтру и поиску (server/deal-query.js). Браузер держит только карточки
// на экране: в каждой колонке доски — первые 50 и следующие при прокрутке; числа и суммы колонок считает сервер.
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { api, apiPage } from './api.js';
import { usePagedList } from './paged-list.js';
import { rememberDeals } from './deal-hints.js';

const empty = { count: 0, amount: 0, pipelines: [], stages: {} };
export const BOARD_PAGE = 50;

// доска: query — строка параметров (dealParams(...).toString()); per=0 — только числа и суммы (список, настройки)
export function useDealBoard(query, { per = BOARD_PAGE, revision = 0, enabled = true } = {}) {
  const [board, setBoard] = useState(empty),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(''),
    [loadedQuery, setLoadedQuery] = useState(null),
    seq = useRef(0),
    current = useRef(board);
  current.current = board;
  const load = async keep => {
    const mine = ++seq.current;
    setLoading(true);
    setError('');
    try {
      const data = await api(`/deals/board?${query}&per=${per}`);
      const stages = Object.fromEntries(
        data.stages.map(s => [s.id, { count: s.count, amount: s.amount, items: s.items, pipeline_id: s.pipeline_id }]),
      );
      // после правки перечитываем в каждой колонке столько карточек, сколько уже было на экране
      if (keep && per)
        await Promise.all(
          Object.entries(current.current.stages)
            .filter(([id, col]) => col.items.length > per && stages[id])
            .map(async ([id, col]) => {
              const page = await apiPage(
                `/deals?${query}&stage_id=${id}&order=board&limit=${Math.min(col.items.length, 3000)}`,
              );
              stages[id] = { ...stages[id], items: page.items };
            }),
        );
      if (mine !== seq.current) return;
      Object.values(stages).forEach(col => rememberDeals(col.items)); // скелет сделки (src/deal-hints.js)
      setBoard({ count: data.count, amount: data.amount, pipelines: data.pipelines, stages });
      setLoadedQuery(query);
    } catch (e) {
      if (mine === seq.current) setError(e.message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };
  // вернулись на ту же доску (из сделки): колонки перечитываются в том объёме, что был на экране, —
  // иначе возврат на место глубже первых карточек колонки невозможен
  const fresh = useEffectEvent(() => load(loadedQuery === query && Object.keys(current.current.stages).length > 0));
  const reread = useEffectEvent(() => load(true));
  useEffect(() => {
    if (enabled) fresh();
  }, [query, per, enabled]);
  useEffect(() => {
    if (enabled && revision) reread();
  }, [revision, enabled]);
  const busy = useRef(new Set());
  // следующие карточки колонки — при прокрутке до её конца
  const more = async stageId => {
    const col = current.current.stages[stageId];
    if (!col || col.items.length >= col.count || busy.current.has(stageId)) return;
    busy.current.add(stageId);
    const mine = seq.current;
    try {
      const page = await apiPage(
        `/deals?${query}&stage_id=${stageId}&order=board&limit=${BOARD_PAGE}&offset=${col.items.length}`,
      );
      if (mine !== seq.current) return;
      rememberDeals(page.items);
      setBoard(prev => {
        const old = prev.stages[stageId];
        if (!old) return prev;
        const seen = new Set(old.items.map(d => d.id));
        return {
          ...prev,
          stages: {
            ...prev.stages,
            [stageId]: { ...old, count: page.total, items: [...old.items, ...page.items.filter(d => !seen.has(d.id))] },
          },
        };
      });
    } catch (e) {
      setError(e.message);
    } finally {
      busy.current.delete(stageId);
    }
  };
  // карточку перенесли: сразу ставим её на новое место и правим числа колонок, сервер подтвердит при перечитывании
  const move = (id, stageId, index, position) =>
    setBoard(prev => {
      const from = Object.entries(prev.stages).find(([, col]) => col.items.some(d => d.id === id));
      if (!from) return prev;
      const [fromId, fromCol] = from;
      const deal = fromCol.items.find(d => d.id === id);
      const moved = { ...deal, stage_id: stageId, board_position: position };
      const stages = { ...prev.stages };
      stages[fromId] = { ...fromCol, items: fromCol.items.filter(d => d.id !== id) };
      if (String(fromId) !== String(stageId)) {
        stages[fromId].count -= 1;
        stages[fromId].amount -= Number(deal.price) || 0;
      }
      const to = stages[stageId] || { count: 0, amount: 0, items: [], pipeline_id: fromCol.pipeline_id };
      const items = [...to.items];
      items.splice(Math.min(index, items.length), 0, moved);
      stages[stageId] = {
        ...to,
        items,
        ...(String(fromId) !== String(stageId)
          ? { count: to.count + 1, amount: to.amount + (Number(deal.price) || 0) }
          : {}),
      };
      return { ...prev, stages };
    });
  return { ...board, loading, error, ready: loadedQuery === query, more, move };
}

// список сделок: страницы по 100 при прокрутке, сортировка на сервере
export function useDealList(query, { pageSize = 100, revision = 0, enabled = true } = {}) {
  const list = usePagedList(`/deals?${query}`, { pageSize, revision, enabled });
  useEffect(() => rememberDeals(list.items), [list.items]); // скелет сделки (src/deal-hints.js)
  return list;
}
