// today CRM: доска воронки — по каждому этапу число, сумма и первые карточки. Проверка — tests/board-plan.test.js.
// Скорость (200 000 сделок): этапы воронки — снаружи (CROSS JOIN держит порядок), сделки каждого этапа
// ищутся по индексу idx_deals_stage_live; первые карточки — отдельный запрос на этап с LIMIT, в порядке доски его
// отдаёт индекс idx_deals_board без сортировки. Прежний ROW_NUMBER() по всей воронке стоил 0,7 с ядра на открытие.
import { db, dealSelect, dealSelectParams } from './core.js';
import { DEAL_LIGHT_FROM } from './deal-query.js';
import { presentAll } from './access/present.js';
import { withUnseen } from './comms/chat.js';

const DEAL_BOARD_FROM = 'FROM pipelines p JOIN stages s ON s.pipeline_id=p.id CROSS JOIN deals d ON d.stage_id=s.id';

// SQL колонок и карточек одного этапа (@boardStage, @per) для запроса dealQuery
export function boardSql(query) {
  return {
    groups: `SELECT d.stage_id id,s.pipeline_id,COUNT(*) count,COALESCE(SUM(d.price),0) amount ${DEAL_BOARD_FROM} WHERE ${query.where} GROUP BY d.stage_id`,
    items: `SELECT d.id ${DEAL_LIGHT_FROM} WHERE ${query.where} AND d.stage_id=@boardStage ${query.order} LIMIT @per`,
  };
}

// ответ /api/deals/board; per=0 — только числа
export function dealBoard(req, query, per) {
  const sql = boardSql(query);
  const groups = db.prepare(sql.groups).all(query.params);
  const byStage = new Map(groups.map(g => [g.id, []]));
  if (per && groups.length) {
    const first = db.prepare(sql.items);
    const ids = groups.flatMap(g => first.all({ ...query.params, boardStage: g.id, per }).map(r => r.id));
    const order = new Map(ids.map((id, i) => [id, i]));
    const cards = db
      .prepare(`${dealSelect(req)} WHERE d.id IN (SELECT value FROM json_each(@ids))`)
      .all({ ...dealSelectParams(req), ids: JSON.stringify(ids) })
      .sort((a, b) => order.get(a.id) - order.get(b.id));
    // новые входящие на карточках (окно чата): один запрос на все карточки доски
    for (const card of presentAll(req, 'deal', withUnseen(cards))) byStage.get(card.stage_id)?.push(card);
  }
  return {
    count: groups.reduce((n, g) => n + g.count, 0),
    amount: groups.reduce((n, g) => n + g.amount, 0),
    pipelines: [...new Set(groups.map(g => g.pipeline_id))],
    stages: groups.map(g => ({ ...g, items: byStage.get(g.id) })),
  };
}
