// Копирование сделок и воронок: «Копировать» в меню воронки и массовое «Копировать в».
// Правила копии одни для обоих случаев:
//  - копия — новая сделка на выбранном этапе: название, бюджет, источник, теги, описание, свои поля сделки;
//  - контакты и компания те же записи, что у исходной (связи, без новых контактов и дублей); связи с контактами
//    и компаниями из корзины не копируются (как у копии одной сделки);
//  - вебхуков копии не шлют: поток записи глушит их на своём подключении (muteWebhooks);
//  - задачи, примечания, переписка, файлы и история не копируются: лента копии начинается со строки
//    «Сделка создана как копия #N»;
//  - сделки из корзины не копируются; закрытые (успешные и нет) копируются как все;
//  - «Копировать в» запускает триггеры этапа назначения «при переходе или создании», как у новой сделки; копия воронки — нет: в новой воронке триггеров ещё нет.
// Права здесь не решаются: допуск (ответственные, поля, видимость исходных) собирает server/access/policy.js
// (copyGrant), модуль его только применяет. Модуль работает на любом подключении с функциями crm_actor и crm_quiet
// (поток записи server/copy-worker.js, тесты); транзакцию открывает вызывающий.
// Скорость: исходные сделки читаются пачками по COPY_BATCH номеров (json_each, первичный ключ), каждая строка
// пишется подготовленными запросами; связи и поля копируются INSERT … SELECT по первичным ключам deal_contacts
// и custom_field_values. Планы держит tests/deal-copy.test.js.
import { renumber } from './pipeline-order.js';
import { fireTrigger } from './triggers.js';

export const COPY_BATCH = 500;
// предел одной копии — как у массовых действий (POST /api/deals/bulk): 10 000 сделок, около 20 с записи на боевом ядре.
// Больше — ворота записи держали бы всю CRM минутами
export const COPY_MAX = 10000;
const fmtCount = n => new Intl.NumberFormat('ru-RU').format(n);
// тот же текст показывает окно копии до нажатия (src/PipelineCopyDialog.jsx)
export const copyLimitText = count =>
  `Сделок в воронке: ${fmtCount(count)}. Копия воронки берёт не больше ${fmtCount(COPY_MAX)}: ` +
  'создайте воронку и скопируйте сделки частями через «Копировать в»';
// ошибка данных, о которой можно сказать человеку как есть (поток отдаёт её текст маршруту)
export class CopyDataError extends Error {}
// текст первой строки ленты копии; тот же, что у копии одной сделки (POST /api/deals/:id/duplicate)
export const copiedText = sourceId => `Сделка создана как копия #${sourceId}`;

// запросы модуля — именами: сторож планов (tests/deal-copy.test.js) строит план каждого
export const COPY_SQL = Object.freeze({
  // исходные сделки воронки: этапы воронки, сделки этапа по idx_deals_stage_live; видимость — условие политики
  pipelineDeals: scope =>
    `SELECT d.id FROM stages s CROSS JOIN deals d ON d.stage_id=s.id WHERE s.pipeline_id=@pipeline AND d.deleted_at IS NULL AND ${scope} ORDER BY d.id`,
  // ответственные исходных сделок воронки — по покрывающему idx_deals_stage_live (этап, удаление, ответственный)
  // сколько живых сделок воронки скопируется — для предела COPY_MAX до постановки в очередь
  pipelineCount: scope =>
    `SELECT COUNT(*) FROM stages s CROSS JOIN deals d ON d.stage_id=s.id WHERE s.pipeline_id=@pipeline AND d.deleted_at IS NULL AND ${scope}`,
  pipelineOwners: scope =>
    `SELECT DISTINCT d.owner_id FROM stages s CROSS JOIN deals d ON d.stage_id=s.id WHERE s.pipeline_id=@pipeline AND d.deleted_at IS NULL AND ${scope}`,
  // контакт и компания из корзины — пусто (поиск по первичному ключу)
  source:
    'SELECT d.id,d.name,(SELECT co.id FROM companies co WHERE co.id=d.company_id AND co.deleted_at IS NULL) company_id,(SELECT c.id FROM contacts c WHERE c.id=d.contact_id AND c.deleted_at IS NULL) contact_id,d.owner_id,d.price,d.source,d.tags,d.description FROM deals d WHERE d.id IN (SELECT value FROM json_each(@ids)) AND d.deleted_at IS NULL ORDER BY d.id',
  insert:
    'INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,price,source,tags,description,loss_reason) VALUES (@name,@stage,@company,@contact,@owner,@price,@source,@tags,@description,@reason)',
  contacts:
    'INSERT INTO deal_contacts (deal_id,contact_id,created_at) SELECT @copy,dc.contact_id,dc.created_at FROM deal_contacts dc CROSS JOIN contacts c ON c.id=dc.contact_id WHERE dc.deal_id=@source AND c.deleted_at IS NULL',
  // поля — от списка полей к значению по первичному ключу (field_id, entity_id): у custom_field_values нет индекса
  // по одной записи
  fields:
    "INSERT INTO custom_field_values (field_id,entity_id,value) SELECT v.field_id,@copy,v.value FROM json_each(@fields) f CROSS JOIN custom_field_values v ON v.field_id=f.value AND v.entity_id=@source WHERE v.value<>''",
  event: 'INSERT INTO activity (deal_id,user_id,event,via) VALUES (?,?,?,?)',
  pipeline: 'SELECT id,name,sort_order,archived_at,group_id FROM pipelines WHERE id=?',
  stages: 'SELECT id,name,color,sort_order,kind FROM stages WHERE pipeline_id=? ORDER BY sort_order,id',
  // роль этапа в отчётах «Директору» и «РОП» (server/reports.js) — по первичному ключу этапа
  stageRole: 'INSERT INTO report_stage_roles (stage_id,role) SELECT ?,role FROM report_stage_roles WHERE stage_id=?',
  // назначения исходной воронки сотрудникам с «только назначенными воронками» (первичный ключ user_pipelines —
  // (user_id, pipeline_id): перебор короткой таблицы назначений)
  assigned:
    'SELECT up.user_id,u.name FROM user_pipelines up JOIN users u ON u.id=up.user_id WHERE up.pipeline_id=? ORDER BY up.user_id',
  assign: 'INSERT OR IGNORE INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)',
  accessEvent:
    "INSERT INTO access_activity (target_type,target_id,target_name,user_id,event,via) VALUES ('user',?,?,?,?,?)",
  // триггеры этапа «при переходе или создании» — один раз на всё копирование (индекс idx_stage_triggers_stage)
  enterTriggers: "SELECT * FROM stage_triggers WHERE stage_id=? AND event='enter' ORDER BY position,id",
});

// вебхуки копии молчат: временный триггер этого подключения отменяет вставку любого события (RAISE(IGNORE) в BEFORE
// INSERT пропускает строку и её раскладку по адресам; триггер, вставлявший событие, идёт дальше). Схему базы не меняет,
// другие подключения не видят. Звать до транзакции, на подключении, которое пишет только копию
export function muteWebhooks(db) {
  db.exec(
    'CREATE TEMP TRIGGER IF NOT EXISTS copy_mute_webhooks BEFORE INSERT ON main.webhook_events BEGIN SELECT RAISE(IGNORE); END',
  );
}

// ответственный копии: owners — { "номер исходного": номер копии } (null — без ответственного), ownerId — один для
// всех. Номер, которого нет в карте, получает fallback (сам копирующий): карту собирает политика по всем исходным
const ownerOf = (grant, owner) => {
  if (grant.ownerId != null) return grant.ownerId;
  const key = String(owner ?? 'null');
  return Object.hasOwn(grant.owners, key) ? grant.owners[key] : grant.fallbackOwner;
};

/**
 * Копирует живые сделки ids (по возрастанию номера) на этап stageId.
 * grant: { actor, via, ownerId | owners+fallbackOwner, fieldIds, lossReason } — из copyGrant (policy.js)
 * triggers: true — каждая копия запускает триггеры этапа stageId «при переходе или создании» («Копировать в»)
 * Возвращает { copied, first, last } — сколько копий и номера первой и последней.
 */
export function copyDeals(db, ids, stageId, grant, { batch = COPY_BATCH, onBatch, triggers = false } = {}) {
  const read = db.prepare(COPY_SQL.source),
    insert = db.prepare(COPY_SQL.insert),
    contacts = db.prepare(COPY_SQL.contacts),
    fields = db.prepare(COPY_SQL.fields),
    event = db.prepare(COPY_SQL.event);
  const fieldList = JSON.stringify(grant.fieldIds || []),
    hasFields = (grant.fieldIds || []).length > 0,
    reason = grant.lossReason || '',
    via = grant.actor == null ? null : (grant.via ?? null);
  // таблицу триггеров заводит server/core.js при старте; в базе, где сервер не запускался, её нет
  const stageTriggers =
    triggers && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stage_triggers'").get()
      ? db.prepare(COPY_SQL.enterTriggers).all(stageId)
      : [];
  // строка ленты от триггера: источник («через API», «через MCP») — только у строк самого копирующего
  const note = (dealId, who, text) => event.run(dealId, who, text, who != null && who === grant.actor ? via : null);
  let copied = 0,
    first = null,
    last = null;
  for (let at = 0; at < ids.length; at += batch) {
    const rows = read.all({ ids: JSON.stringify(ids.slice(at, at + batch)) });
    for (const row of rows) {
      const copy = Number(
        insert.run({
          name: row.name,
          stage: stageId,
          company: row.company_id,
          contact: row.contact_id,
          owner: ownerOf(grant, row.owner_id),
          price: row.price,
          source: row.source,
          tags: row.tags,
          description: row.description,
          reason,
        }).lastInsertRowid,
      );
      contacts.run({ copy, source: row.id });
      if (hasFields) fields.run({ copy, source: row.id, fields: fieldList });
      event.run(copy, grant.actor ?? null, copiedText(row.id), via);
      for (const t of stageTriggers) fireTrigger(db, t, copy, grant.actor ?? null, { event: note });
      copied++;
      first ??= copy;
      last = copy;
    }
    onBatch?.(copied);
  }
  return { copied, first, last };
}

// номера живых сделок воронки в пределах видимости (scope — { sql, params } политики), по возрастанию
export function pipelineDealIds(db, pipelineId, scope) {
  return db
    .prepare(COPY_SQL.pipelineDeals(scope.sql))
    .pluck()
    .all({ ...scope.params, pipeline: pipelineId });
}

// ответственные живых сделок воронки в пределах видимости — для карты «как в исходной» (copyGrant)
// сколько живых сделок воронки в пределах видимости
export function pipelineDealCount(db, pipelineId, scope) {
  return db
    .prepare(COPY_SQL.pipelineCount(scope.sql))
    .pluck()
    .get({ ...scope.params, pipeline: pipelineId });
}

export function pipelineOwners(db, pipelineId, scope) {
  return db
    .prepare(COPY_SQL.pipelineOwners(scope.sql))
    .pluck()
    .all({ ...scope.params, pipeline: pipelineId });
}

/**
 * Копия воронки: новая воронка с теми же этапами (названия, цвета, порядок, виды «успешно» и «не реализовано»)
 * и внешним видом карточки, рядом с исходной в меню (та же группа; копия архивной — рабочая, в конце группы),
 * и копии всех живых сделок исходной на первом рабочем этапе копии.
 * Роли этапов в отчётах копируются вместе с этапами. Триггеры этапов и формы заявок не копируются: копия не запускает
 * автоматизацию на тысячах сделок. assign — копия открывается тем же сотрудникам с «только назначенными воронками»,
 * что исходная (галочка в окне, по умолчанию включена): иначе их сделки в копии им не видны.
 * Каждое назначение — строка «Журнала действий», как у правки сотрудника.
 * job: { pipelineId, name, scope, grant, assign } → { pipelineId, stageId, copied, stages, assigned }
 */
export function copyPipeline(db, { pipelineId, name, scope, grant, assign = false }, options) {
  const source = db.prepare(COPY_SQL.pipeline).get(pipelineId);
  if (!source) throw new CopyDataError('Воронка не найдена');
  const stages = db.prepare(COPY_SQL.stages).all(pipelineId);
  const created = Number(
    db
      .prepare('INSERT INTO pipelines (name,sort_order,group_id) VALUES (?,?,?)')
      .run(name, source.archived_at ? 1e9 : source.sort_order, source.group_id).lastInsertRowid,
  );
  const addStage = db.prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)'),
    // таблицу ролей заводит server/core.js при старте; в базе, где сервер не запускался, её нет — роли пропускаются
    stageRole = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='report_stage_roles'").get()
      ? db.prepare(COPY_SQL.stageRole)
      : null;
  let firstStage = null;
  for (const stage of stages) {
    const id = Number(addStage.run(created, stage.name, stage.color, stage.sort_order, stage.kind).lastInsertRowid);
    stageRole?.run(id, stage.id);
    if (firstStage == null && stage.kind === 'active') firstStage = id;
  }
  if (firstStage == null) throw new CopyDataError('В воронке нет рабочего этапа');
  db.prepare(
    'INSERT INTO deal_card_layouts (pipeline_id,fields_json,show_avatar) SELECT ?,fields_json,show_avatar FROM deal_card_layouts WHERE pipeline_id=?',
  ).run(created, pipelineId);
  renumber(db);
  let assigned = 0;
  if (assign) {
    const add = db.prepare(COPY_SQL.assign),
      log = db.prepare(COPY_SQL.accessEvent),
      via = grant.actor == null ? null : (grant.via ?? null);
    for (const user of db.prepare(COPY_SQL.assigned).all(pipelineId)) {
      if (!add.run(user.user_id, created).changes) continue;
      log.run(user.user_id, user.name, grant.actor ?? null, `${user.name}: воронки: + ${name}`, via);
      assigned++;
    }
  }
  const ids = pipelineDealIds(db, pipelineId, scope);
  // маршрут проверил предел до очереди; за время ожидания сделок могло прибавиться
  if (ids.length > COPY_MAX) throw new CopyDataError(copyLimitText(ids.length));
  const result = copyDeals(db, ids, firstStage, grant, options);
  return { pipelineId: created, stageId: firstStage, copied: result.copied, stages: stages.length, assigned };
}
