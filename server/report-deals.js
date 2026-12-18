import { firstTouchAt, pingsOf, reachOf, reportCommsSql } from './report-rules.js';

// В истории чаще всего CURRENT_TIMESTAMP. Время в этом формате разбираем без создания
// ещё двух строк на каждое событие. Остальные форматы, включая смещения, разбирает Date.parse.
const SQL_TIME = /^[12]\d{3}-(?:0[1-9]|1[012])-(?:0[1-9]|[12]\d|3[01]) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const pair = (s, i) => (s.charCodeAt(i) - 48) * 10 + s.charCodeAt(i + 1) - 48;

// Даты из SQLite без часового пояса — UTC. Для дат с T сохраняем пояс из строки.
export function ts(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (!v) return null;
  const s = String(v);
  if (s.length === 19 && SQL_TIME.test(s))
    return Date.UTC(pair(s, 0) * 100 + pair(s, 2), pair(s, 5) - 1, pair(s, 8), pair(s, 11), pair(s, 14), pair(s, 17));
  const t = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return Number.isFinite(t) ? t : null;
}

// Один курсор сделок удерживает снимок SQLite. События читаем по индексам только для текущей порции:
// в памяти одновременно оставались история всех воронок, её копия по сделкам и наборы номеров для каждой ячейки.
const BATCH = 512;
export function* reportDeals(
  db,
  { pipelineIds, stages, ownerIds = [], compare = false, tab, drill, stageById, ftOrders, roles, human },
) {
  const control = tab === 'control';
  const stageIds = stages.filter(s => !control || (s.kind !== 'won' && s.kind !== 'lost')).map(s => s.id);
  if (!stageIds.length) return;
  // У равных дат порядок строк зависит от прежнего пути по индексу. После ANALYZE SQLite
  // выбирает поиск по этапу или владельцу. Без статистики бывает полный обход idx_deals_board:
  // заменяем его поиском в том же порядке по выбранным этапам.
  const fields = ['d.id', 'd.stage_id', 'd.owner_id', 'd.created_at'];
  if (!control) fields.push('d.price', 'd.updated_at');
  if (drill || (!compare && tab !== 'ceo')) fields.push('d.name');
  if (!compare && !control && tab !== 'ceo') fields.push('d.source', 'd.loss_reason');
  const placeholders = list => list.map(() => '?').join(',');
  const ownerSql = ownerIds.length ? ` AND d.owner_id IN (${placeholders(ownerIds)})` : '';
  const select = `SELECT ${fields.join(',')} FROM deals d`;
  const joined = `${select} JOIN stages s ON s.id=d.stage_id
    WHERE d.deleted_at IS NULL AND s.pipeline_id IN (${placeholders(pipelineIds)})${ownerSql}`;
  const args = [...pipelineIds, ...ownerIds];
  const plan = db
    .prepare('EXPLAIN QUERY PLAN ' + joined)
    .all(...args)
    .map(row => row.detail);
  const indexed = plan.some(line => line.startsWith('SEARCH d '));
  const order = plan.includes('SCAN d') ? ' ORDER BY d.id' : '';
  const deals = indexed
    ? db.prepare(joined).iterate(...args)
    : db
        .prepare(
          `${select} INDEXED BY idx_deals_board WHERE d.deleted_at IS NULL
      AND d.stage_id IN (SELECT value FROM json_each(@stages))${ownerSql}${order}`,
        )
        .iterate({ stages: JSON.stringify(stageIds) }, ...ownerIds);
  const query = sql => db.prepare(sql.replace('@IDS', 'SELECT value FROM json_each(@ids)')).raw();
  const moves =
    query(`SELECT deal_id,to_stage_id,user_id,created_at${compare ? ',from_stage_id' : ''}${drill && compare ? ',id' : ''}
    FROM deal_stage_history WHERE deal_id IN (@IDS) ORDER BY deal_id,id`);
  const messages = query(reportCommsSql(drill && compare));
  const tasks = query(
    'SELECT deal_id,owner_id,task_type,due_at,created_at,completed_at,deleted_at FROM tasks WHERE deal_id IN (@IDS)',
  );
  const notes = query('SELECT deal_id,user_id,created_at FROM notes WHERE deal_id IN (@IDS) AND user_id IS NOT NULL');
  const batch = new Map();
  function* readBatch() {
    const args = { ids: JSON.stringify([...batch.keys()]) };
    for (const [id, stage, user, date, from, key] of moves.iterate(args)) {
      const r = batch.get(id),
        at = date === r.d.created_at ? r.created : ts(date);
      // Индекс уже даёт порядок по номеру. Только у сделок с записью задним числом
      // нужно восстановить порядок created_at,id. При равной дате сортировка стабильна.
      if (r.moves.length && r.moves[r.moves.length - 1].date > date) r.reorder = true;
      r.moves.push({ stage, user, at, from, date, key });
      r.lastActivity = Math.max(r.lastActivity, at);
      if (stage === r.d.stage_id) r.closedAt = at;
    }
    for (const [id, dir, user, date, key] of messages.iterate(args)) {
      const r = batch.get(id),
        at = ts(date);
      if (!control && dir === 'incoming') r.incoming.push(at);
      if (dir === 'outgoing') r.outgoing.push({ user, at, date: drill ? date : null, key });
      r.lastActivity = Math.max(r.lastActivity, at);
    }
    for (const [id, user, type, due, created, completed, deleted] of tasks.iterate(args)) {
      // В общем отчёте удалённая задача влияет только на простой, в сравнении не участвует совсем.
      if (deleted && compare) continue;
      const at = ts(completed);
      const r = batch.get(id);
      r.lastActivity = Math.max(r.lastActivity, ts(created) || 0, at || 0);
      // В обычном отчёте некорректная непустая дата считалась заполненной, а начало эпохи (0) — пустой.
      if (deleted && ts(deleted) !== 0) continue;
      if (completed && (compare || at !== 0)) r.done.push({ user, type, at, due });
      else {
        const dueMs = ts(due);
        r.openTasks.push({ user, task_type: type, due_at: due ? (dueMs ?? Infinity) : null });
      }
    }
    for (const [id, user, date] of notes.iterate(args)) {
      const r = batch.get(id),
        at = ts(date);
      r.notes.push({ user, at });
      r.lastActivity = Math.max(r.lastActivity, at);
    }
    for (const r of batch.values()) {
      if (r.reorder) {
        r.moves.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1));
        r.closedAt = r.moves.findLast(move => move.stage === r.d.stage_id)?.at ?? null;
      }
      r.firstTouch = firstTouchAt(r, { stageById, ftOrder: ftOrders.get(r.stage.pipeline_id), human });
      if (!control) {
        r.replied = reachOf('replied', r, { stageById, roles });
        r.proposal = reachOf('proposal', r, { stageById, roles });
        r.meeting = reachOf('meeting', r, { stageById, roles });
        let firstReply = null;
        if (r.firstTouch != null)
          for (const at of r.incoming)
            if (at > r.firstTouch && (firstReply == null || at < firstReply)) firstReply = at;
        r.firstReply = firstReply;
        r.pings = pingsOf(r, { roles, human });
      }
      yield r;
    }
    batch.clear();
  }
  for (const d of deals) {
    const stage = stageById.get(d.stage_id);
    if (control && (stage.kind === 'won' || stage.kind === 'lost')) continue;
    const created = ts(d.created_at);
    batch.set(d.id, {
      d,
      stage,
      created,
      lastActivity: created,
      moves: [],
      incoming: [],
      outgoing: [],
      done: [],
      openTasks: [],
      notes: [],
      closedAt: null,
    });
    if (batch.size === BATCH) yield* readBatch();
  }
  if (batch.size) yield* readBatch();
}
