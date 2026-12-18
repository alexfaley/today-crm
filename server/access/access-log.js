// Журнал прав (access_activity): тексты строк о ролях и сотрудниках
// и чтение истории одной записи. Права в строках — полными названиями каталога (rightTitle), не кодами: строку читает
// человек в «Журнале действий» и в «Истории» роли или сотрудника. Пишет строки accessEvent (server/core.js).
import { rightTitle } from './catalog.js';

export const DEAL_LABEL = Object.freeze({ own: 'свои', group: 'отдела', all: 'все' });
export const PIPELINE_LABEL = Object.freeze({ all: 'все', assigned: 'назначенные' });
const KIND_LABEL = { staff: 'обычная', guest: 'гостевая', owner: 'администратор' };

// что поменялось в роли: «+ Удалять сделки, видимость: свои → отдела»; '' — ничего.
// before и after — { name, kind, rights, dealScope, pipelineScope }
export function roleDiffText(before, after) {
  const parts = [];
  if (before.name !== after.name) parts.push(`название → «${after.name}»`);
  if (before.kind !== after.kind) parts.push(`вид: ${KIND_LABEL[before.kind]} → ${KIND_LABEL[after.kind]}`);
  for (const code of after.rights) if (!before.rights.includes(code)) parts.push('+ ' + rightTitle(code));
  for (const code of before.rights) if (!after.rights.includes(code)) parts.push('− ' + rightTitle(code));
  if (before.dealScope !== after.dealScope)
    parts.push(`видимость: ${DEAL_LABEL[before.dealScope]} → ${DEAL_LABEL[after.dealScope]}`);
  if (before.pipelineScope !== after.pipelineScope)
    parts.push(`воронки: ${PIPELINE_LABEL[before.pipelineScope]} → ${PIPELINE_LABEL[after.pipelineScope]}`);
  return parts.join(', ');
}

// содержимое роли при создании и копировании: «права: Создавать сделки, …; видимость: свои; воронки: все»
export const roleSummaryText = role =>
  `права: ${role.rights.map(rightTitle).join(', ') || 'нет'}; видимость: ${DEAL_LABEL[role.dealScope]}; ` +
  `воронки: ${PIPELINE_LABEL[role.pipelineScope]}`;

// строка сотрудника, переведённого с удаляемой роли
export const roleMovedText = (from, to) => `роль «${from}» → «${to}» (роль «${from}» удалена)`;

// история записи: последние HISTORY_LIMIT строк, новые сверху. По индексу idx_access_activity_target
// (target_type, target_id, created_at): строк одной записи немного, но весь журнал растёт с работой команды
export const HISTORY_LIMIT = 20;
export const HISTORY_SQL = `SELECT x.id,x.created_at,x.user_id author_id,u.name author_name,x.target_name,x.event
  FROM access_activity x LEFT JOIN users u ON u.id=x.user_id
  WHERE x.target_type=@type AND x.target_id=@id
  ORDER BY x.created_at DESC,x.id DESC LIMIT ${HISTORY_LIMIT}`;

// строка о воронках сотрудника (server/routes/users.js, replacePipelines): «воронки: + Продажи, − Выставки»
const PIPES = 'воронки: ';
export const HIDDEN_PIPELINE = 'скрытая воронка';
// названия вне names закрываются словом HIDDEN_PIPELINE; names = null — показать все. Части разделены «, » перед
// «+ » или «− »: название с таким сочетанием внутри разобьётся на куски, ни один не совпадёт с видимым названием и
// закроется — лишнее скрытие, без утечки. Сравнение по названию: показывается только то, что читатель и так видит.
// Зовёт и «Журнал действий» (server/journal.js) для строк сотрудников
export function maskPipelines(text, names) {
  if (!names) return text;
  // строка без имени впереди (история) или с ним («Маша: воронки: …», если имя не срезалось)
  let at = 0;
  if (!text.startsWith(PIPES)) {
    const i = text.indexOf(': ' + PIPES);
    if (i < 0) return text;
    at = i + 2;
  }
  const head = text.slice(0, at + PIPES.length);
  const parts = text
    .slice(at + PIPES.length)
    .split(/, (?=[+−] )/)
    .map(part => {
      const m = /^([+−]) ([\s\S]*)$/.exec(part);
      if (!m) return HIDDEN_PIPELINE;
      return names.has(m[2]) ? part : `${m[1]} ${HIDDEN_PIPELINE}`;
    });
  return head + parts.join(', ');
}

// → [{ id, created_at, author_id, author_name, text }]. Строки сотрудника в журнале начинаются с его имени
// («Маша: вход отключён»); в его собственной истории имя лишнее и убирается. pipelineNames — названия воронок,
// которые читатель видит (historyPipelineNames в server/access/policy.js; null — все): чужие закрываются
export function accessHistory(db, type, id, { pipelineNames = null } = {}) {
  return db
    .prepare(HISTORY_SQL)
    .all({ type, id })
    .map(row => {
      const prefix = `${row.target_name}: `;
      const text = type === 'user' && row.event.startsWith(prefix) ? row.event.slice(prefix.length) : row.event;
      return {
        id: row.id,
        created_at: row.created_at,
        author_id: row.author_id,
        author_name: row.author_name,
        text: maskPipelines(text, pipelineNames),
      };
    });
}
