// today CRM: история изменений сделки, контакта и компании страницами. Карточка приходит с последними ACTIVITY_PAGE
// изменениями и общим числом (activity_total); более ранние лента просит сама, страницами до самого раннего
// загруженного (before=<id>). Новые события сдвигают первую страницу, но страница по before от этого не меняется.
export const ACTIVITY_PAGE = 100;
const ACTIVITY_MAX = 500;

const sources = {
  deal: { table: 'activity', where: 'a.deal_id=@id' },
  contact: { table: 'entity_activity', where: "a.entity_type='contact' AND a.entity_id=@id" },
  company: { table: 'entity_activity', where: "a.entity_type='company' AND a.entity_id=@id" },
};

export function activityPage(db, kind, id, query = {}) {
  const source = sources[kind],
    before = Math.max(0, Number.parseInt(query.before, 10) || 0),
    limit = Math.min(ACTIVITY_MAX, Math.max(1, Number.parseInt(query.limit, 10) || ACTIVITY_PAGE));
  const items = db
    .prepare(
      `SELECT a.*,u.name author FROM ${source.table} a LEFT JOIN users u ON u.id=a.user_id
       WHERE ${source.where} ${before ? 'AND a.id<@before' : ''} ORDER BY a.id DESC LIMIT @limit`,
    )
    .all({ id, before, limit });
  const total = db.prepare(`SELECT COUNT(*) n FROM ${source.table} a WHERE ${source.where}`).get({ id }).n;
  return { items, total };
}

// GET …/activity: страница в теле, общее число — в X-Total-Count, как у остальных списков
export function sendActivity(res, { items, total }) {
  res.set('X-Total-Count', String(total));
  res.set('Access-Control-Expose-Headers', 'X-Total-Count');
  res.json(items);
}
