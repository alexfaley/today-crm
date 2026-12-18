// Планы загрузки таблиц через агента: строки лежат в базе, а не в памяти сервера. План
// принадлежит сотруднику: чужой план и несуществующий для него одно и то же (null). Строки — персональные данные,
// поэтому уходят после применения сразу, а неприменённый план — через 24 часа (purgeExpired). Все запросы идут по
// первичному ключу (plan_id, seq) или по idx_import_plans_user.
//
// Статусы: collecting (принимает куски) → computing (поток считает) → ready | blocked (в плане есть ошибки) →
// applying → applied; failed — поток упал или вышел за память.
// как clean() в server/import/sheet.js: пробелы схлопнуты, неразрывный пробел — обычный
const clean = value =>
  String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export const LIMITS = Object.freeze({
  planRows: 10_000, // строк в плане
  chunkRows: 500, // строк за один вызов
  rowColumns: 40, // колонок в строке
  allColumns: 200, // разных названий колонок в плане
  cellChars: 2000, // знаков в ячейке: остальное обрезается
  columnChars: 200, // знаков в названии колонки
  planBytes: 30 * 1024 * 1024, // всего в строках плана: 25 МБ строк дали кучу потока 92 МБ при пределе 128
  livePlans: 3, // живых планов у сотрудника
  ttlMs: 24 * 3600e3, // срок неприменённого плана
  summaryTtlMs: 7 * 24 * 3600e3, // сводка применённого плана
});

// живые планы, держащие слот из трёх: упавший (failed) строки не держит и слот не занимает
const LIVE = ['collecting', 'computing', 'ready', 'blocked', 'applying'];
const KINDS = new Set(['new_deals', 'update_deals']);

export class PlanError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// строки, пришедшие от агента → объекты «колонка → значение»; columns — если строки присланы списками значений
export function normalizeRows(rows, columns) {
  if (!Array.isArray(rows)) throw new PlanError('rows: нужен список строк');
  if (rows.length > LIMITS.chunkRows)
    throw new PlanError(
      `За один вызов можно прислать не больше ${LIMITS.chunkRows} строк, прислано ${rows.length}: пришлите меньше строк (разумно 100–200) следующим куском`,
    );
  let names = null;
  if (columns !== undefined && columns !== null) {
    if (!Array.isArray(columns) || !columns.length || columns.some(c => typeof c !== 'string' || !clean(c)))
      throw new PlanError('columns: нужен список названий колонок');
    names = columns.map(c => clean(c).slice(0, LIMITS.columnChars));
    if (new Set(names).size !== names.length) throw new PlanError('columns: названия колонок повторяются');
  }
  return rows.map((raw, i) => {
    const out = {};
    if (Array.isArray(raw)) {
      if (!names) throw new PlanError(`Строка ${i + 1}: строки списком значений требуют columns`);
      if (raw.length > names.length) throw new PlanError(`Строка ${i + 1}: значений больше, чем колонок в columns`);
      raw.forEach((value, j) => put(out, names[j], value));
    } else if (raw && typeof raw === 'object') {
      for (const [key, value] of Object.entries(raw)) put(out, clean(key).slice(0, LIMITS.columnChars), value);
    } else throw new PlanError(`Строка ${i + 1}: нужен объект «колонка: значение»`);
    if (Object.keys(out).length > LIMITS.rowColumns)
      throw new PlanError(`Строка ${i + 1}: колонок больше ${LIMITS.rowColumns}`);
    return out;
  });
}
function put(out, key, value) {
  if (!key) return;
  if (value !== null && typeof value === 'object')
    throw new PlanError(`Колонка «${key}»: значение должно быть строкой или числом`);
  out[key] = value == null ? '' : String(value).slice(0, LIMITS.cellChars);
}

const planRow = (db, id) => db.prepare('SELECT * FROM import_plans WHERE id=?').get(id);

export function createPlan(db, userId, kind, settings, { now = Date.now() } = {}) {
  if (!KINDS.has(kind)) throw new PlanError('kind: new_deals или update_deals');
  purgeExpired(db, now);
  const live = db
    .prepare(
      `SELECT COUNT(*) FROM import_plans WHERE user_id=? AND status IN (${LIVE.map(() => '?').join(',')}) AND expires_at>?`,
    )
    .pluck()
    .get(userId, ...LIVE, now);
  if (live >= LIMITS.livePlans)
    throw new PlanError(
      `У вас уже ${LIMITS.livePlans} незавершённых плана загрузки. Примените или отмените лишний (cancel), или подождите: план живёт 24 часа`,
      409,
    );
  return Number(
    db
      .prepare('INSERT INTO import_plans (user_id,kind,settings_json,created_at,expires_at) VALUES (?,?,?,?,?)')
      .run(userId, kind, JSON.stringify(settings), now, now + LIMITS.ttlMs).lastInsertRowid,
  );
}

// чужой, просроченный и несуществующий план — null: номер не выдаёт, что план есть
export function getPlan(db, planId, userId, { now = Date.now() } = {}) {
  if (!Number.isSafeInteger(planId) || planId <= 0) return null;
  const plan = planRow(db, planId);
  return plan && plan.user_id === userId && plan.expires_at > now ? plan : null;
}

// добавить кусок; сквозные номера строк с 1. Всё или ничего: отказ ничего не записывает
export function addRows(db, planId, userId, rows, { columns, now = Date.now() } = {}) {
  const plan = getPlan(db, planId, userId, { now });
  if (!plan) throw new PlanError('План не найден', 404);
  if (plan.status !== 'collecting')
    throw new PlanError(
      'План уже считается или применён: строки в него больше не добавляются. Постройте новый план',
      409,
    );
  const list = normalizeRows(rows, columns);
  if (plan.rows_count + list.length > LIMITS.planRows)
    throw new PlanError(
      `В плане не больше ${LIMITS.planRows} строк: уже ${plan.rows_count}, с этим куском стало бы ${plan.rows_count + list.length}. Разбейте таблицу на несколько загрузок`,
    );
  const known = new Set(JSON.parse(plan.columns_json));
  for (const row of list) for (const key of Object.keys(row)) known.add(key);
  if (known.size > LIMITS.allColumns) throw new PlanError(`В таблице больше ${LIMITS.allColumns} разных колонок`);
  const insert = db.prepare('INSERT INTO import_plan_rows (plan_id,seq,row_json) VALUES (?,?,?)');
  let bytes = 0;
  db.transaction(() => {
    list.forEach((row, i) => {
      const json = JSON.stringify(row);
      bytes += Buffer.byteLength(json);
      insert.run(planId, plan.rows_count + i + 1, json);
    });
    if (plan.rows_bytes + bytes > LIMITS.planBytes)
      throw new PlanError('Строки плана занимают слишком много места: загрузите таблицу частями меньшего размера');
    db.prepare('UPDATE import_plans SET rows_count=rows_count+?,rows_bytes=rows_bytes+?,columns_json=? WHERE id=?').run(
      list.length,
      bytes,
      JSON.stringify([...known]),
      planId,
    );
  })();
  return { received: list.length, total: plan.rows_count + list.length };
}

// строки плана пачкой по порядку: [{ seq, row }] c номерами from+1 … from+count
export function readRows(db, planId, from, count) {
  return db
    .prepare('SELECT seq,row_json FROM import_plan_rows WHERE plan_id=? AND seq>? ORDER BY seq LIMIT ?')
    .all(planId, from, count)
    .map(r => ({ seq: r.seq, row: JSON.parse(r.row_json) }));
}

export function setStatus(db, planId, status, extra = {}) {
  const sets = ['status=@status'],
    params = { id: planId, status };
  for (const key of ['summary_json', 'result_json', 'applied_at', 'expires_at']) {
    if (key in extra) {
      sets.push(`${key}=@${key}`);
      params[key] = extra[key];
    }
  }
  db.prepare(`UPDATE import_plans SET ${sets.join(',')} WHERE id=@id`).run(params);
}

// сменить статус, только если план ещё в одном из статусов from: итог расчёта не затирает «применён»
export function setStatusIf(db, planId, status, from, extra = {}) {
  const marks = from.map(() => '?').join(',');
  const sets = ['status=?'],
    params = [status];
  for (const key of ['summary_json', 'result_json', 'applied_at', 'expires_at']) {
    if (key in extra) {
      sets.push(`${key}=?`);
      params.push(extra[key]);
    }
  }
  return db
    .prepare(`UPDATE import_plans SET ${sets.join(',')} WHERE id=? AND status IN (${marks})`)
    .run(...params, planId, ...from).changes;
}

export const dropRows = (db, planId) => db.prepare('DELETE FROM import_plan_rows WHERE plan_id=?').run(planId).changes;

// после применения: строки уходят сразу, сводка живёт 7 суток
export function markApplied(db, planId, result, { now = Date.now() } = {}) {
  db.transaction(() => {
    dropRows(db, planId);
    setStatus(db, planId, 'applied', {
      result_json: JSON.stringify(result),
      applied_at: now,
      expires_at: now + LIMITS.summaryTtlMs,
    });
  })();
}

export function deletePlan(db, planId, userId) {
  const plan = getPlan(db, planId, userId, { now: 0 });
  if (!plan) return false;
  db.transaction(() => {
    dropRows(db, planId);
    db.prepare('DELETE FROM import_plans WHERE id=?').run(planId);
  })();
  return true;
}

// уборка по сроку: просроченные планы и их строки. Запуск при старте и раз в час
export function purgeExpired(db, now = Date.now()) {
  const ids = db.prepare('SELECT id FROM import_plans WHERE expires_at<=?').pluck().all(now);
  if (!ids.length) return 0;
  db.transaction(() => {
    for (const id of ids) {
      dropRows(db, id);
      db.prepare('DELETE FROM import_plans WHERE id=?').run(id);
    }
  })();
  return ids.length;
}
