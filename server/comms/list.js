// Переписка списком для агента: запрос
// страницы GET /api/v4/today/communications. Четыре вида отбора, каждый — по своему индексу, в порядке индекса:
//   lead     — сделка:           deal_id=? AND id<?        idx_deal_communications_deal (deal_id, id), новые по номеру;
//   unsorted — заявка «Входящих»: inbox_lead_id=? AND id<? idx_deal_communications_inbox (inbox_lead_id), по номеру;
//   contact  — контакт:          contact_id=?, по времени  idx_deal_communications_contact (contact_id, created_at);
//   period   — за период:        created_at от и до        idx_deal_communications_created (created_at), scanPeriod.
// По контакту и за период страница идёт по паре (время, номер): мостик пишет время события, оно бывает раньше номера.
// Курсор — номер (@before) и время (@at) последней строки страницы; без времени маршрут берёт его COMMS_CURSOR_SQL
// у видимой строки. Видимость строк (scope) решает policy.js (commsSqlFor): у сделки и заявки её проверяет маршрут
// до запроса, у контакта и периода — условие на каждую строку. Время — текст UTC «ГГГГ-ММ-ДД ЧЧ:ММ:СС», как его пишут
// мостик и карточка
//
// Период: у «только свои» и «отдел» видимых строк в периоде бывает единицы на тысячи чужих, и запрос
// читал бы весь период. Поэтому период — не длиннее COMMS_MAX_DAYS (маршрут), а запрос читает не больше COMMS_SCAN строк:
// не набралась страница — ответ с тем, что нашлось, и курсором последней прочитанной строки
export const COMMS_KINDS = ['call', 'message', 'email'];
export const COMMS_MAX_DAYS = 31;
export const COMMS_SCAN = 5000;
// сколько строк прочитал последний запрос за период (сторож предела: tests/mcp-communications.test.js)
export const scanStats = { last: 0 };
// recording_url и external_files_json читаются только для present.js: он оставляет от них has_recording и external_files
// без адресов. Ключ разговора (conv_key) и номер подключения не читаются: агенту они не отдаются
const COLUMNS = `c.id,c.deal_id,c.inbox_lead_id,c.contact_id,c.user_id,c.kind,c.direction,c.channel,c.status,c.created_at,
  c.duration_sec,c.subject,c.body,c.peer,c.error_text,c.important,c.reply_to_id,c.seen_at,c.attachments_json,
  c.recording_url,c.external_files_json,l.name link_name`;
const FROM = 'FROM deal_communications c LEFT JOIN integration_links l ON l.id=c.integration_id';
const BY_TIME = new Set(['contact', 'period']);
const FIRST_AT = '9999-12-31 23:59:59';

// время строки-курсора (по контакту и за период); маршрут дописывает условие отбора и видимости — чужая строка не курсор
export const COMMS_CURSOR_SQL = 'SELECT c.created_at FROM deal_communications c WHERE c.id=@before';

export const commsByTime = mode => BY_TIME.has(mode);

// условие отбора строк вида mode (без видимости): @target — номер сделки, заявки или контакта
export function commsTargetSql(mode) {
  if (mode === 'lead') return 'c.deal_id=@target';
  if (mode === 'unsorted') return 'c.inbox_lead_id=@target';
  if (mode === 'contact') return 'c.contact_id=@target';
  if (mode === 'period') return '1';
  throw new Error('Неизвестный отбор переписки: ' + mode);
}

// SQL страницы сделки, заявки и контакта: filters — какие фильтры заданы ({ from, to, kind }), scope — условие видимости
// строк ({ sql, params }) или null (видимость записи проверена до запроса). Параметры: @target, @before, @at (по времени),
// @from, @to, @kind, @limit — их ставит маршрут
export function commsListSql(mode, { from = false, to = false, kind = false } = {}, scope = null) {
  if (mode === 'period') throw new Error('Переписка за период — scanPeriod');
  const where = [commsTargetSql(mode)];
  if (from) where.push('c.created_at>=@from');
  if (to) where.push('c.created_at<=@to');
  if (kind) where.push('c.kind=@kind');
  let order;
  if (commsByTime(mode)) {
    where.push('c.created_at<=@at', '(c.created_at<@at OR c.id<@before)');
    order = 'c.created_at DESC,c.id DESC';
  } else {
    where.push('c.id<@before');
    order = 'c.id DESC';
  }
  if (scope) where.push(scope.sql);
  return {
    sql: `SELECT ${COLUMNS} ${FROM} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT @limit`,
    params: scope ? { ...scope.params } : {},
  };
}

// --- за период ---

// чтение периода по индексу времени, новые сверху: видимость и вид строки — столбец seen, в WHERE их нет. Так предел @scan
// ограничивает именно прочитанные строки: условие в WHERE пропускало бы чужие строки мимо предела
export function periodScanSql(scope, { kind = false } = {}) {
  const seen = kind ? `(c.kind=@kind AND ${scope.sql})` : scope.sql;
  return {
    sql: `SELECT c.id,c.created_at,${seen} seen FROM deal_communications c
  WHERE c.created_at>=@from AND c.created_at<=@to AND c.created_at<=@at AND (c.created_at<@at OR c.id<@before)
  ORDER BY c.created_at DESC,c.id DESC LIMIT @scan`,
    params: { ...scope.params },
  };
}
// строки страницы по номерам (их до 101), порядок — у вызывающего
export const COMMS_BY_IDS_SQL = `SELECT ${COLUMNS} ${FROM} WHERE c.id IN (SELECT value FROM json_each(@ids))`;

// страница за период: q — { from, to, kind, before, at }, scope — commsSqlFor. Читает строки по порядку, пока не наберёт
// limit + 1 видимых или COMMS_SCAN прочитанных. Ответ: { rows, next } — rows в порядке страницы (полные строки), next —
// курсор { id, at } следующей страницы или null: последняя строка страницы, если видимых больше limit; последняя
// прочитанная, если упёрлись в предел
export function scanPeriod(db, scope, q, limit, scan = COMMS_SCAN) {
  const { sql, params } = periodScanSql(scope, { kind: !!q.kind });
  const values = {
    ...params,
    from: q.from,
    to: q.to,
    at: q.at ?? FIRST_AT,
    before: q.before ?? Number.MAX_SAFE_INTEGER,
    scan,
  };
  if (q.kind) values.kind = q.kind;
  const picked = [];
  let read = 0,
    last = null;
  for (const row of db.prepare(sql).iterate(values)) {
    read++;
    last = row;
    if (row.seen) picked.push(row);
    if (picked.length > limit) break;
  }
  scanStats.last = read;
  let next = null;
  if (picked.length > limit) {
    picked.pop();
    const end = picked.at(-1);
    next = { id: end.id, at: end.created_at };
  } else if (read >= scan) next = { id: last.id, at: last.created_at };
  const full = picked.length
    ? new Map(
        db
          .prepare(COMMS_BY_IDS_SQL)
          .all({ ids: JSON.stringify(picked.map(r => r.id)) })
          .map(r => [r.id, r]),
      )
    : new Map();
  return { rows: picked.map(r => full.get(r.id)), next };
}
