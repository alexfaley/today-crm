// today CRM: последняя воронка и вид сделок (доска или список) — у каждого сотрудника в памяти браузера.
// До переименования ключи назывались opencrm.* — их ещё читаем, чтобы у команды не сбросился выбор.
import { readLocal, writeLocal } from './storage.js';

const read = (name, userId) => readLocal(`today.${name}.${userId}`) ?? readLocal(`opencrm.${name}.${userId}`);

export const storedDealMode = userId => (read('dealMode', userId) === 'list' ? 'list' : 'board');
export const storedPipeline = userId => {
  const id = Number(read('pipeline', userId));
  return Number.isInteger(id) && id > 0 ? id : null;
};
export function saveDealView(userId, pipeline, dealMode) {
  if (pipeline) writeLocal(`today.pipeline.${userId}`, pipeline);
  if (dealMode === 'board' || dealMode === 'list') writeLocal(`today.dealMode.${userId}`, dealMode);
}
