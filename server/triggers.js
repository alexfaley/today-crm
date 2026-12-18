// today CRM: триггеры этапов воронки.
// На этап — сколько угодно триггеров. Когда: при переходе или создании сделки в этапе, или «сделка без движения N дней».
// Что: поставить задачу (тип, срок в днях или рабочих днях, время, кому, «важная», подстановки в тексте),
// добавить теги, сменить ответственного, перенести в другой этап. Старое правило stage_automations переносится как есть.
import { parseJsonObject } from '../src/json.js';
import { setActor, currentVia, currentActorId } from './db.js';
import { NOT_GUEST_SQL } from './access/policy.js';

const MSK = 3 * 60; // Москва, UTC+3 без перехода на летнее время
const EVENTS = ['enter', 'idle'];
const ACTIONS = ['task', 'tag', 'owner', 'stage'];
const ASSIGNEES = ['deal_owner', 'actor', 'user'];
// сотрудник, которого триггер может назначить исполнителем или ответственным: есть и не гость (гость ответственным
// не бывает нигде)
const assignableUser = (db, id) =>
  !!db.prepare(`SELECT 1 FROM users u WHERE u.id=? AND ${NOT_GUEST_SQL}`).get(Number(id));

export function createTriggerTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stage_triggers (
      id INTEGER PRIMARY KEY,
      stage_id INTEGER NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
      event TEXT NOT NULL DEFAULT 'enter' CHECK(event IN ('enter','idle')),
      idle_days INTEGER NOT NULL DEFAULT 0 CHECK(idle_days BETWEEN 0 AND 365),
      action TEXT NOT NULL DEFAULT 'task' CHECK(action IN ('task','tag','owner','stage')),
      config_json TEXT NOT NULL DEFAULT '{}',
      position INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_stage_triggers_stage ON stage_triggers(stage_id, position, id);
    CREATE TABLE IF NOT EXISTS stage_trigger_runs (
      trigger_id INTEGER NOT NULL REFERENCES stage_triggers(id) ON DELETE CASCADE,
      deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
      fired_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_trigger_runs ON stage_trigger_runs(trigger_id, deal_id, fired_at);
  `);
  const old = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='stage_automations'").get();
  if (old && !db.prepare('SELECT 1 FROM stage_triggers LIMIT 1').get()) {
    for (const rule of db.prepare('SELECT stage_id,task_title,due_days FROM stage_automations').all()) {
      db.prepare("INSERT INTO stage_triggers (stage_id,event,action,config_json) VALUES (?,'enter','task',?)").run(
        rule.stage_id,
        JSON.stringify({
          title: rule.task_title,
          task_type: 'Связаться',
          due_days: rule.due_days,
          due_mode: 'days',
          due_time: '',
          assignee: 'deal_owner',
          important: false,
        }),
      );
    }
  }
}

const parse = row => ({
  ...row,
  config: parseJsonObject(row.config_json),
});
export const listTriggers = (db, pipelineId) =>
  db
    .prepare(
      'SELECT t.* FROM stage_triggers t JOIN stages s ON s.id=t.stage_id WHERE s.pipeline_id=? ORDER BY t.stage_id, t.position, t.id',
    )
    .all(pipelineId)
    .map(parse)
    .map(({ config_json, ...rest }) => rest);

// проверка и нормализация входа; возвращает {error} или {event, idle_days, action, config}
export function normalizeTrigger(db, stageId, body) {
  const event = EVENTS.includes(body.event) ? body.event : 'enter';
  const idleDays = Number(body.idle_days ?? 0);
  if (event === 'idle' && (!Number.isInteger(idleDays) || idleDays < 1 || idleDays > 365))
    return { error: 'Укажите, через сколько дней без движения (1–365)' };
  const action = body.action;
  if (!ACTIONS.includes(action)) return { error: 'Неизвестное действие триггера' };
  const c = body.config || {};
  let config;
  if (action === 'task') {
    const title = typeof c.title === 'string' ? c.title.trim().slice(0, 500) : '';
    const dueDays = Number(c.due_days ?? 0),
      time = typeof c.due_time === 'string' ? c.due_time : '';
    const assignee = ASSIGNEES.includes(c.assignee) ? c.assignee : 'deal_owner';
    if (!title) return { error: 'Напишите, что нужно сделать' };
    if (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 365) return { error: 'Срок — от 0 до 365 дней' };
    if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { error: 'Время в формате ЧЧ:ММ' };
    if (assignee === 'user' && !assignableUser(db, c.user_id)) return { error: 'Выберите сотрудника' };
    config = {
      title,
      task_type: typeof c.task_type === 'string' && c.task_type.trim() ? c.task_type.trim().slice(0, 50) : 'Связаться',
      due_days: dueDays,
      due_mode: c.due_mode === 'workdays' ? 'workdays' : 'days',
      due_time: time,
      assignee,
      user_id: assignee === 'user' ? Number(c.user_id) : null,
      important: c.important === true,
    };
  } else if (action === 'tag') {
    const tags = typeof c.tags === 'string' ? c.tags.trim().slice(0, 300) : '';
    if (!tags) return { error: 'Укажите тег' };
    config = { tags };
  } else if (action === 'owner') {
    if (!assignableUser(db, c.user_id)) return { error: 'Выберите ответственного' };
    config = { user_id: Number(c.user_id) };
  } else {
    const target = db.prepare('SELECT id,pipeline_id,kind FROM stages WHERE id=?').get(Number(c.stage_id));
    const own = db.prepare('SELECT pipeline_id FROM stages WHERE id=?').get(stageId);
    if (!target || !own || target.pipeline_id !== own.pipeline_id || target.id === stageId)
      return { error: 'Выберите другой этап этой воронки' };
    // today CRM: в «Закрыто и не реализовано» сделку переводит только человек — с причиной отказа
    if (target.kind === 'lost')
      return { error: 'В «Закрыто и не реализовано» сделку переводят вручную: нужна причина отказа' };
    config = { stage_id: target.id };
  }
  return { event, idle_days: event === 'idle' ? idleDays : 0, action, config };
}

// срок задачи: N дней или рабочих дней от now, время по Москве или «весь день» (23:59 МСК)
export function dueFrom(config, now = new Date()) {
  const msk = new Date(now.getTime() + MSK * 60000);
  let y = msk.getUTCFullYear(),
    m = msk.getUTCMonth(),
    d = msk.getUTCDate();
  const day = new Date(Date.UTC(y, m, d));
  if (config.due_mode === 'workdays') {
    let left = config.due_days;
    while (left > 0) {
      day.setUTCDate(day.getUTCDate() + 1);
      const wd = day.getUTCDay();
      if (wd !== 0 && wd !== 6) left--;
    }
    while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
  } else day.setUTCDate(day.getUTCDate() + config.due_days);
  const [h, min] = config.due_time ? config.due_time.split(':').map(Number) : [23, 59];
  const due = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, min) - MSK * 60000);
  return { due_at: due.toISOString(), all_day: config.due_time ? 0 : 1 };
}

const fill = (db, text, dealId) => {
  const d =
    db
      .prepare(
        `SELECT d.name deal, c.name contact, co.name company, u.name owner FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id
    LEFT JOIN companies co ON co.id=COALESCE(d.company_id,c.company_id) LEFT JOIN users u ON u.id=d.owner_id WHERE d.id=?`,
      )
      .get(dealId) || {};
  return text
    .replace(
      /\{(контакт|компания|сделка|ответственный)\}/gi,
      (_, key) =>
        ({ контакт: d.contact, компания: d.company, сделка: d.deal, ответственный: d.owner })[key.toLowerCase()] || '',
    )
    .replace(/\s{2,}/g, ' ')
    .trim();
};
const parseTags = input => {
  const seen = new Map();
  for (const raw of String(input).split(',')) {
    const tag = raw.trim(),
      key = tag.toLocaleLowerCase('ru');
    if (tag && !seen.has(key)) seen.set(key, tag);
  }
  return [...seen.values()];
};

// выполнить один триггер для одной сделки; actorId — кто вызвал (переход), null — сервер (без движения)
export function fireTrigger(db, trigger, dealId, actorId, { event, depth = 0, now = new Date() }) {
  const t = trigger.config ? trigger : parse(trigger),
    c = t.config;
  const deal = db.prepare('SELECT id,owner_id,stage_id,tags FROM deals WHERE id=? AND deleted_at IS NULL').get(dealId);
  if (!deal) return false;
  const who = actorId || null;
  // автор тот же, что у запроса (переход по ключу владельца) — источник «через MCP»/«через API» остаётся на строках
  // автоматизации; сервер (who = null) и чужой автор — без источника
  setActor(who, who != null && who === currentActorId() ? currentVia() : null);
  if (t.action === 'task') {
    const owner =
      c.assignee === 'user' ? c.user_id : c.assignee === 'actor' && actorId ? actorId : deal.owner_id || actorId;
    if (!owner || !assignableUser(db, owner)) return false;
    const { due_at, all_day } = dueFrom(c, now),
      title = fill(db, c.title, dealId) || c.title;
    db.prepare(
      'INSERT INTO tasks (title,task_type,due_at,duration_minutes,all_day,deal_id,owner_id,created_by,important) VALUES (?,?,?,?,?,?,?,?,?)',
    ).run(title, c.task_type || 'Связаться', due_at, 0, all_day, dealId, owner, who, c.important ? 1 : 0);
    event(dealId, who, `Триггер: задача «${title}»`);
  } else if (t.action === 'tag') {
    const tags = parseTags([deal.tags || '', c.tags].join(','));
    db.prepare('UPDATE deals SET tags=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(
      tags.join(', ').slice(0, 1000),
      dealId,
    );
    event(dealId, who, `Триггер: тег «${c.tags}»`);
  } else if (t.action === 'owner') {
    if (deal.owner_id === c.user_id || !assignableUser(db, c.user_id)) return false;
    db.prepare('UPDATE deals SET owner_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(c.user_id, dealId);
    event(dealId, who, 'Триггер: ответственный изменён');
  } else if (t.action === 'stage') {
    if (deal.stage_id === c.stage_id || depth >= 3) return false;
    const stage = db.prepare('SELECT name,kind FROM stages WHERE id=?').get(c.stage_id);
    if (!stage || stage.kind === 'lost') return false;
    db.prepare("UPDATE deals SET stage_id=?,loss_reason='',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(
      c.stage_id,
      dealId,
    );
    event(dealId, who, `Триггер: этап изменён: ${stage.name}`);
    runEnterTriggers(db, dealId, c.stage_id, actorId, { event, depth: depth + 1, now });
  }
  db.prepare('INSERT INTO stage_trigger_runs (trigger_id,deal_id) VALUES (?,?)').run(t.id, dealId);
  return true;
}

export function runEnterTriggers(db, dealId, stageId, actorId, { event, depth = 0, now = new Date() }) {
  const triggers = db
    .prepare("SELECT * FROM stage_triggers WHERE stage_id=? AND event='enter' ORDER BY position,id")
    .all(stageId);
  for (const t of triggers) fireTrigger(db, t, dealId, actorId, { event, depth, now });
}

// «без движения»: на этапе дольше N дней, нет открытых задач и записей за N дней; срабатывает раз за «простой»
export function runIdleTriggers(db, { event, now = new Date() }) {
  let fired = 0;
  const triggers = db.prepare("SELECT * FROM stage_triggers WHERE event='idle' AND idle_days>0").all();
  for (const t of triggers) {
    const cutoff = new Date(now.getTime() - t.idle_days * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    const deals = db
      .prepare(
        `SELECT d.id,
        MAX(COALESCE((SELECT MAX(h.created_at) FROM deal_stage_history h WHERE h.deal_id=d.id AND h.to_stage_id=d.stage_id),d.created_at),
            d.updated_at,
            COALESCE((SELECT MAX(n.created_at) FROM notes n WHERE n.deal_id=d.id),''),
            COALESCE((SELECT MAX(m.created_at) FROM deal_communications m WHERE m.deal_id=d.id),''),
            COALESCE((SELECT MAX(tk.created_at) FROM tasks tk WHERE tk.deal_id=d.id),''),
            COALESCE((SELECT MAX(replace(substr(tk.completed_at,1,19),'T',' ')) FROM tasks tk WHERE tk.deal_id=d.id),'')) last_move
      FROM deals d WHERE d.stage_id=? AND d.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM tasks tk WHERE tk.deal_id=d.id AND tk.deleted_at IS NULL AND tk.completed_at IS NULL)`,
      )
      .all(t.stage_id);
    for (const deal of deals) {
      if (!(deal.last_move < cutoff)) continue;
      const ran = db
        .prepare('SELECT 1 FROM stage_trigger_runs WHERE trigger_id=? AND deal_id=? AND fired_at>=?')
        .get(t.id, deal.id, deal.last_move);
      if (ran) continue;
      if (db.transaction(() => fireTrigger(db, t, deal.id, null, { event, now }))()) fired++;
    }
  }
  setActor(null);
  return fired;
}

// «применить к текущим»: разово выполнить триггер для всех сделок, которые сейчас на этапе
export function applyToCurrent(db, triggerId, actorId, { event, now = new Date() }) {
  const t = db.prepare('SELECT * FROM stage_triggers WHERE id=?').get(triggerId);
  if (!t) return null;
  const ids = db
    .prepare('SELECT id FROM deals WHERE stage_id=? AND deleted_at IS NULL ORDER BY id')
    .all(t.stage_id)
    .map(r => r.id);
  let done = 0;
  db.transaction(() => {
    for (const id of ids) if (fireTrigger(db, t, id, actorId, { event, now })) done++;
  })();
  return { total: ids.length, done };
}
