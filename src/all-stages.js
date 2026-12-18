// Этапы всех рабочих воронок для фильтра «Все сделки». Грузятся по требованию — когда открыли
// «Все сделки» — одним запросом (этапов немного, это не растущая таблица) и запоминаются до перезагрузки страницы.
// Запись в воронки или этапы стирает запомненное (src/api.js зовёт forgetStagesOnWrite), а смена списка воронок
// (pipelines после refresh) перечитывает его.
import { useEffect, useState } from 'react';

let cache = null;
export const forgetAllStages = () => {
  cache = null;
};

// правка воронок, их порядка, этапов или возврат удалённого — этапы для «Все сделки» устарели
export const STAGE_WRITES = /^\/(pipelines|pipeline-order|stages|undo)(\/|\?|$)/;
export const forgetStagesOnWrite = path => {
  if (STAGE_WRITES.test(path)) forgetAllStages();
};

export function useAllStages(api, enabled, revision) {
  const [stages, setStages] = useState(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    cache ||= api('/stages?pipeline_id=all').catch(error => {
      cache = null;
      throw error;
    });
    cache.then(list => live && setStages(list)).catch(() => live && setStages([]));
    return () => {
      live = false;
    };
  }, [api, enabled, revision]);
  return enabled ? stages : null;
}
