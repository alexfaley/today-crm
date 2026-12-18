// today CRM: общие правила отчётов.
// «Отчёты», «Сравнение менеджеров», «Мой день» и MCP считают касания, пинги, базу и простой одними функциями отсюда,
// поэтому одна величина на разных вкладках даёт одну цифру.
//
// Работа — только действия людей. Действие через MCP или API личным ключом записано от имени владельца ключа и тоже
// считается его работой. Не считаются записи без автора (загрузка, триггеры, перенос) и служебные учётки из настройки
// отчётов «Служебные учётки» (загрузчики, учётка Claude).

const MSK = 3 * 3600000;
const mskDay = ms => new Date(ms + MSK).toISOString().slice(0, 10);

// переписка сделок для отчётов скорости реакции: записи одной сделки подряд,
// по времени и номеру, — в порядке индекса idx_deal_communications (deal_id, created_at), без сортировки всех строк
// во временном B-дереве (прежде ORDER BY created_at,id). «Отчёты» читают записи по сделке, поэтому ответ тот же;
// сторож — tests/query-plans.test.js. На 2 млн сообщений отчёт по воронке быстрее на 7–8%. «Сравнение менеджеров»
// читает по тому же индексу. id нужен для порядка сделок ячейки при одинаковом времени (report-compare.js).
export const reportCommsSql = withId =>
  `SELECT deal_id,direction,user_id,created_at${withId ? ',id' : ''} FROM deal_communications WHERE deal_id IN (@IDS) ORDER BY deal_id,created_at,id`;
export const REPORT_COMMS_SQL = reportCommsSql(false);

// угадать роли этапов по названиям (для воронок без настройки)
export function guessRoles(stages) {
  const out = {};
  for (const s of stages) {
    const n = s.name.toLowerCase();
    if (s.kind !== 'active' || /не интерес|отказ|уточнит|найти/.test(n)) continue;
    if (/пинг|напомн|\bping|follow/.test(n)) out[s.id] = 'ping';
    else if (/написал|взяли в работу|первое касание|связал|холод|т[её]пл/.test(n)) out[s.id] = 'first_touch';
    else if (/интерес|ответил|потребност|квалиф/.test(n)) out[s.id] = 'replied';
    else if (/кп|предложени/.test(n)) out[s.id] = 'proposal';
    else if (/встреч|созвон|демо/.test(n)) out[s.id] = 'meeting';
  }
  return out;
}

// роли этапов воронок: размеченные в «Отчёты → Настройка», у воронки без разметки — угаданные
export function rolesFor(db, pipelineIds, stages) {
  const roles = {};
  const stored = db.prepare(
    'SELECT r.stage_id,r.role FROM report_stage_roles r JOIN stages s ON s.id=r.stage_id WHERE s.pipeline_id=?',
  );
  for (const pid of pipelineIds) {
    const r = Object.fromEntries(stored.all(pid).map(x => [x.stage_id, x.role]));
    Object.assign(roles, Object.keys(r).length ? r : guessRoles(stages.filter(s => s.pipeline_id === pid)));
  }
  return roles;
}

// исходящая воронка (база, пинги): этап-пинг или этап «база»/«холод»
export const outboundPipelines = (pipelineIds, stages, roles) =>
  new Set(
    pipelineIds.filter(pid =>
      stages.some(s => s.pipeline_id === pid && (roles[s.id] === 'ping' || /база|холод/i.test(s.name))),
    ),
  );

// порядок первого этапа-касания в каждой воронке
export function firstTouchOrders(stages, roles) {
  const out = new Map();
  for (const s of stages)
    if (roles[s.id] === 'first_touch' && (!out.has(s.pipeline_id) || s.sort_order < out.get(s.pipeline_id)))
      out.set(s.pipeline_id, s.sort_order);
  return out;
}

// этапы базы: в исходящей воронке открытые этапы до первого касания (база, поиск контакта). Сделки там ещё
// не начаты: в «Брошенные» и «Без задач» они не идут, у них своя цифра «ещё не получили первого сообщения»
export function baseStages(stages, roles, outbound) {
  const orders = firstTouchOrders(stages, roles),
    out = new Set();
  for (const s of stages)
    if (
      outbound.has(s.pipeline_id) &&
      s.kind === 'active' &&
      orders.has(s.pipeline_id) &&
      s.sort_order < orders.get(s.pipeline_id)
    )
      out.add(s.id);
  return out;
}

// служебные учётки: сохранённые в настройке отчётов; пока настройку не сохраняли — учётки, похожие на служебные
// по почте или имени (claude@, bot@, robot@, import@, integration@, api@)
const SERVICE_GUESS = /^(claude|bot|robot|import|integration|api)([._+-]|$)/i;
export function serviceUsers(db, settings) {
  if (Array.isArray(settings?.service_users)) return new Set(settings.service_users.map(Number).filter(Boolean));
  return new Set(
    db
      .prepare('SELECT id,name,email FROM users')
      .all()
      .filter(u => SERVICE_GUESS.test(String(u.email || '').split('@')[0]) || /^claude$/i.test(String(u.name || '')))
      .map(u => u.id),
  );
}
// действие человека: есть автор и он не служебная учётка
export const humanOf = service => userId => userId != null && !service.has(userId);

// первое касание сделки: первое действие человека после её появления — переход на этап касания и дальше (или успех),
// исходящее сообщение, выполненная задача, примечание. moves: [{ stage, user, at }], outgoing: [{ user, at }],
// done: [{ user, at }] — выполненные задачи (user — ответственный за задачу), notes: [{ user, at }]
export function firstTouchAt({ created, moves, outgoing, done, notes }, { stageById, ftOrder, human }) {
  let best = null;
  const take = at => {
    if (at != null && Number.isFinite(at) && (created == null || at >= created) && (best == null || at < best))
      best = at;
  };
  for (const r of moves) {
    if (!human(r.user)) continue;
    const s = stageById.get(r.stage);
    if (s && ((s.kind === 'active' && ftOrder != null && s.sort_order >= ftOrder) || s.kind === 'won')) take(r.at);
  }
  for (const r of outgoing) if (human(r.user)) take(r.at);
  for (const r of done) if (human(r.user)) take(r.at);
  for (const r of notes) if (human(r.user)) take(r.at);
  return best;
}

// пинги: менеджер сам напомнил о себе после первого касания, пока клиент молчал (до первого ответа) — переход
// на этап-пинг, выполненная задача «пинг», исходящее сообщение. Не больше одного пинга на сделку в день по Москве.
// Ответ — [{ at, user }] по времени; user — кто напомнил
export function pingsOf({ firstTouch, firstReply, moves, done, outgoing }, { roles, human }) {
  if (firstTouch == null) return [];
  const until = firstReply ?? Infinity,
    list = [];
  const take = (at, user) => at != null && at > firstTouch && at < until && human(user) && list.push({ at, user });
  for (const r of moves) if (roles[r.stage] === 'ping') take(r.at, r.user);
  for (const r of done) if (r.type === 'пинг') take(r.at, r.user);
  for (const r of outgoing) take(r.at, r.user);
  list.sort((a, b) => a.at - b.at);
  const days = new Set();
  return list.filter(p => {
    const day = mskDay(p.at);
    if (days.has(day)) return false;
    days.add(day);
    return true;
  });
}

// когда сделка впервые дошла до шага: этап этой роли (для «ответил» — ещё этапы КП и встречи) или успех; для «ответил»
// ещё входящее сообщение, для КП и встречи — выполненная задача «КП…» и «Встреча». По ролям этапов, без порядка
// в воронке: этап-пинг после «заинтересован» ответом не считается. ever — дошла хоть когда-то (включая текущий
// этап); at — первое известное время. Входящее считается ответом, только если пришло после первого касания
// (firstTouch): заявка или письмо клиента до того, как ему написали, — это обращение
const STEP_ROLES = { replied: ['replied', 'proposal', 'meeting'], proposal: ['proposal'], meeting: ['meeting'] };
export function reachOf(role, { stage, moves, incoming, done, firstTouch = null }, { stageById, roles }) {
  const qualifies = s => s && (s.kind === 'won' || (s.kind === 'active' && STEP_ROLES[role].includes(roles[s.id])));
  let at = null;
  const take = t => t != null && Number.isFinite(t) && (at == null || t < at) && (at = t);
  for (const r of moves) if (qualifies(stageById.get(r.stage))) take(r.at);
  if (role === 'replied') for (const t of incoming) if (firstTouch != null && t > firstTouch) take(t);
  if (role === 'proposal') for (const r of done) if (/^кп/i.test(r.type || '')) take(r.at);
  if (role === 'meeting') for (const r of done) if (r.type === 'Встреча') take(r.at);
  return { at, ever: at != null || qualifies(stage) };
}

// «без задачи после касания» — проблема на контроле: касание было, открытой задачи нет. В исходящей воронке после
// холодного сообщения задачу не ставят (ждут ответа, потом пингуют), там проблема — простой дольше порога брошенных
export const noTaskProblem = ({ firstTouch, openTask, outbound, idleMs, abandonMs }) =>
  firstTouch != null && !openTask && (!outbound || idleMs > abandonMs);
