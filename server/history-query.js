// today CRM: журнал изменений (строки ленты) сделок, контактов и компаний для API отчётов
// (/api/v4/today/history в server/api-v4.js, прежний адрес /api/v4/opencrm/history тоже работает).
// Удалённые записи (в корзине) в журнал не попадают.
//
// Параметры:
//   entity        deal | contact | company | all (по умолчанию all)
//   entity_ids    номера записей через запятую (вместе с entity)
//   pipeline_id   воронки через запятую: только сделки этих воронок
//   from, to      дни ГГГГ-ММ-ДД по Москве; created_range — «от~до» в UTC
//   user_ids      кто менял, через запятую; 0 — система
//   q             часть текста строки
// scope видимость читателя — условия политики { deal, contact, company }: { sql, params };
//                 сделка — под псевдонимом d, контакт и компания — x (dealSqlFor, entitySqlFor). Нет — видно всё
import { value } from './core.js';
import { mskDayFrom, mskDayUntil } from './msk-day.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ints = raw =>
  [
    ...new Set(
      String(raw ?? '')
        .split(',')
        .map(v => v.trim())
        .filter(v => /^\d+$/.test(v))
        .map(Number),
    ),
  ].slice(0, 1000);

// → { from: 'FROM (…) h', where, params } или { error }; колонки h: entity_type, id, entity_id, user_id, event,
// created_at, entity_name, pipeline_id
export function historyQuery(query) {
  const q = query;
  const entity = String(q.entity || 'all');
  if (!['deal', 'contact', 'company', 'all'].includes(entity)) return { error: 'Неверный тип записи' };
  const p = {};
  const ids = ints(q.entity_ids),
    pipes = ints(q.pipeline_id);
  if (ids.length && entity === 'all') return { error: 'Укажите тип записи' };
  if (ids.length) p.ids = JSON.stringify(ids);
  if (pipes.length) p.pipes = JSON.stringify(pipes);
  const parts = [];
  // условие видимости вида записи: параметры политики (@me, @team, @scopePipes) не пересекаются с параметрами отбора
  const seen = kind => {
    const rule = q.scope?.[kind];
    if (!rule) return '';
    Object.assign(p, rule.params);
    return `AND ${rule.sql}`;
  };
  if (entity === 'deal' || entity === 'all')
    parts.push(`SELECT 'deal' entity_type,a.id,a.deal_id entity_id,a.user_id,a.event,a.created_at,d.name entity_name,s.pipeline_id
      FROM activity a JOIN deals d ON d.id=a.deal_id JOIN stages s ON s.id=d.stage_id WHERE d.deleted_at IS NULL ${seen('deal')}
      ${ids.length ? 'AND a.deal_id IN (SELECT value FROM json_each(@ids))' : ''}
      ${pipes.length ? 'AND s.pipeline_id IN (SELECT value FROM json_each(@pipes))' : ''}`);
  if (!pipes.length)
    for (const [kind, table] of [
      ['contact', 'contacts'],
      ['company', 'companies'],
    ])
      if (entity === kind || entity === 'all')
        parts.push(`SELECT '${kind}' entity_type,ea.id,ea.entity_id,ea.user_id,ea.event,ea.created_at,x.name entity_name,NULL pipeline_id
          FROM entity_activity ea JOIN ${table} x ON x.id=ea.entity_id AND x.deleted_at IS NULL WHERE ea.entity_type='${kind}' ${seen(kind)}
          ${ids.length ? 'AND ea.entity_id IN (SELECT value FROM json_each(@ids))' : ''}`);
  if (!parts.length)
    parts.push(
      "SELECT 'deal' entity_type,0 id,0 entity_id,0 user_id,'' event,'' created_at,'' entity_name,0 pipeline_id WHERE 0",
    );
  const where = ['1'];
  const from = String(q.from || ''),
    to = String(q.to || '');
  if ((from && !DAY.test(from)) || (to && !DAY.test(to))) return { error: 'Проверьте даты' };
  // московские дни (server/msk-day.js): граница в UTC, как время в базе
  if (from) {
    p.from = mskDayFrom(from);
    where.push('julianday(h.created_at) >= julianday(@from)');
  }
  if (to) {
    p.to = mskDayUntil(to);
    where.push('julianday(h.created_at) < julianday(@to)');
  }
  const [rf, rt] = String(q.created_range || '').split('~');
  if (ISO.test(rf || '')) {
    p.rangeFrom = rf;
    where.push('julianday(h.created_at) >= julianday(@rangeFrom)');
  }
  if (ISO.test(rt || '')) {
    p.rangeTo = rt;
    where.push('julianday(h.created_at) <= julianday(@rangeTo)');
  }
  const users = ints(q.user_ids);
  if (users.length) {
    p.users = JSON.stringify(users);
    where.push('COALESCE(h.user_id,0) IN (SELECT value FROM json_each(@users))');
  }
  const text = value(q.q, 200).trim();
  if (text) {
    p.q = text;
    where.push('contains_search(h.event,@q)');
  }
  return { from: `FROM (${parts.join(' UNION ALL ')}) h`, where: where.join(' AND '), params: p };
}
